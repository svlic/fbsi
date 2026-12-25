/**
 * Five-year FCFF DCF model with TTM quarterly base and optional normalization path.
 *
 * Cleanly separates:
 *  - Pure Math (`calculateDcf`, `scenarioPrice`, `solveForImpliedGrowth`, `ttmBase`, `computeDcfModel`)
 *  - Presentation (`presentDcf`, `runDcf`) with structured TableSlot IDs
 */

import {
  type DCFInputs,
  DCFInputsSchema,
  type FinancialRow,
  type TableBlock,
} from "../shared/contracts.js";
import {
  BOUNDS,
  consecutiveQuarters,
  diff,
  eligibleQuarters,
  fmt,
  fmtSigned,
  type IsoDate,
  isClose,
  type NormalizedFinancialRow,
  parseIsoDate,
  pct,
  ratio,
  roundHalfEven,
  toNumber,
} from "./format.js";

// ---------------------------------------------------------------------------
// Pure Math Types
// ---------------------------------------------------------------------------

export interface DCFResult {
  projected_revenue: number[];
  projected_ebitda: number[];
  projected_fcf: number[];
  pv_fcf_total: number;
  terminal_fcf: number;
  terminal_value: number;
  pv_terminal: number;
  enterprise_value: number;
  equity_value: number;
  implied_price: number;
}

export interface DcfScenarioPoint {
  label: string;
  rate: number;
  value: number | null;
  upside: number | null;
}

export interface DcfComputation {
  inputs: DCFInputs;
  base: DCFResult;
  growth: number;
  wacc: number;
  terminalGrowth: number;
  taxRate: number;
  targetMargin: number | null;
  targetCapex: number | null;
  targetDa: number | null;
  targetNwc: number | null;
  minorityInterest: number;
  reverse: [number, number] | null;
  scenarios: DcfScenarioPoint[];
  waccRates: number[];
  terminalRates: number[];
  sensitivityGrid: (number | null)[][];
  highCapexWarning: boolean;
}

export interface DcfRunOutcome {
  asOf: string;
  fairValue: number;
  impliedGrowth: number | null;
  isTtm: boolean;
}

// ---------------------------------------------------------------------------
// Pure Math Engine
// ---------------------------------------------------------------------------

/** Run the 5-year FCFF DCF model with optional linear margin/CapEx/D&A/NWC glide to Year 5. */
export function calculateDcf(
  inputs: DCFInputs,
  growth: number,
  wacc: number,
  g: number,
): DCFResult {
  const parsed = DCFInputsSchema.parse(inputs);
  if (!Number.isFinite(parsed.shares_outstanding) || parsed.shares_outstanding <= 0) {
    throw new Error("Invalid share count");
  }
  if (!Number.isFinite(wacc) || wacc <= -1) {
    throw new Error("Invalid discount rate");
  }

  const revenue: number[] = [];
  const ebitda: number[] = [];
  const fcfs: number[] = [];
  let sales = parsed.revenue_base;
  const endMargin =
    parsed.target_ebitda_margin !== null && parsed.target_ebitda_margin !== undefined
      ? parsed.target_ebitda_margin
      : parsed.ebitda_margin;
  const endCapex =
    parsed.target_capex_pct !== null && parsed.target_capex_pct !== undefined
      ? parsed.target_capex_pct
      : parsed.capex_pct_revenue;
  const endDa =
    parsed.target_da_pct !== null && parsed.target_da_pct !== undefined
      ? parsed.target_da_pct
      : parsed.da_pct_revenue;
  const endNwc =
    parsed.target_nwc_pct !== null && parsed.target_nwc_pct !== undefined
      ? parsed.target_nwc_pct
      : parsed.nwc_pct_revenue;

  for (let yearIdx = 1; yearIdx <= 5; yearIdx++) {
    const weight = yearIdx / 5;
    const margin = parsed.ebitda_margin + (endMargin - parsed.ebitda_margin) * weight;
    const capexPct = parsed.capex_pct_revenue + (endCapex - parsed.capex_pct_revenue) * weight;
    const daPct = parsed.da_pct_revenue + (endDa - parsed.da_pct_revenue) * weight;
    const nwcPct = parsed.nwc_pct_revenue + (endNwc - parsed.nwc_pct_revenue) * weight;
    sales *= 1 + growth;
    revenue.push(sales);
    const ebitdaVal = sales * margin;
    ebitda.push(ebitdaVal);
    const da = sales * daPct;
    fcfs.push((ebitdaVal - da) * (1 - parsed.tax_rate) + da - sales * capexPct - sales * nwcPct);
  }

  let pv = 0;
  for (let i = 0; i < fcfs.length; i++) {
    pv += fcfs[i]! / (1 + wacc) ** (i + 1);
  }

  // Steady state: exclude acquisition amortization and assume no ΔNWC.
  const steadyDa = sales * Math.min(endDa, endCapex);
  const terminalFcf =
    (ebitda[ebitda.length - 1]! - steadyDa) * (1 - parsed.tax_rate) + steadyDa - steadyDa * (1 + g);
  if (terminalFcf <= 0 || wacc - g < 0.015) {
    throw new Error("Invalid Gordon perpetuity");
  }

  const terminalValue = (terminalFcf * (1 + g)) / (wacc - g);
  const pvTerminal = terminalValue / (1 + wacc) ** fcfs.length;
  const enterprise = pv + pvTerminal;
  const minority = parsed.minority_interest ?? 0;
  const equity = enterprise - parsed.net_debt - minority;
  const impliedPrice = equity / parsed.shares_outstanding;
  if (!Number.isFinite(impliedPrice)) {
    throw new Error("Non-finite implied price");
  }

  // Reverse DCF needs signed prices at the bracket endpoints.
  return {
    projected_revenue: revenue,
    projected_ebitda: ebitda,
    projected_fcf: fcfs,
    pv_fcf_total: pv,
    terminal_fcf: terminalFcf,
    terminal_value: terminalValue,
    pv_terminal: pvTerminal,
    enterprise_value: enterprise,
    equity_value: equity,
    implied_price: impliedPrice,
  };
}

/** Return positive-equity implied share price for a DCF scenario, or null if invalid/non-positive. */
export function scenarioPrice(
  inputs: DCFInputs,
  growth: number,
  wacc: number,
  g: number,
): number | null {
  try {
    const result = calculateDcf(inputs, growth, wacc, g);
    return result.equity_value > 0 ? result.implied_price : null;
  } catch {
    return null;
  }
}

/** Reverse DCF: bisect 5-year revenue growth in [-50%, 100%] to match `target` share price. */
export function solveForImpliedGrowth(
  inputs: DCFInputs,
  target: number,
  wacc: number,
  g: number,
): [number, number] | null {
  let lo = -0.5;
  let hi = 1.0;
  let mid = 0;
  let computed = Number.NaN;
  try {
    const loPrice = calculateDcf(inputs, lo, wacc, g).implied_price;
    const hiPrice = calculateDcf(inputs, hi, wacc, g).implied_price;
    if (!(loPrice <= target && target <= hiPrice)) {
      return null;
    }
    while (hi - lo >= 1e-10) {
      mid = (lo + hi) / 2;
      computed = calculateDcf(inputs, mid, wacc, g).implied_price;
      if (computed < target) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
  } catch {
    return null;
  }
  return isClose(computed, target, 1e-7) ? [mid, computed] : null;
}

/**
 * Select the newest complete 4-quarter TTM base newer than the annual filing.
 *
 * When `allowHighCapex` is true (normalizing CapEx target provided), permits TTM
 * capex/revenue up to 200% so heavy-investment companies stay anchored to the
 * latest quarterly disclosures rather than falling back to stale annuals.
 */
export function ttmBase(
  annualRow: FinancialRow | NormalizedFinancialRow,
  quarters: readonly FinancialRow[] | null | undefined,
  quote: IsoDate | string | null | undefined,
  opts?: { allowHighCapex?: boolean; allowNegativeEbit?: boolean },
): [FinancialRow | null, string | null] {
  const quoteDate = parseIsoDate(quote);
  const eligible = eligibleQuarters(quarters, quoteDate);
  const postAnnual = eligible.filter((q) => q.year > annualRow.year);
  if (postAnnual.length === 0) {
    return [null, null];
  }

  const flows = ["revenue", "ebit", "da", "capex"] as const;
  const maxCapex = opts?.allowHighCapex ? 2.0 : 1.0;
  const allowNegativeEbit = Boolean(opts?.allowNegativeEbit);
  let ratioNote: string | null = null;
  let ebitNote: string | null = null;

  for (let endIdx = eligible.length; endIdx >= 4; endIdx--) {
    const window = eligible.slice(endIdx - 4, endIdx);
    const latest = window[window.length - 1]!;
    if (latest.year <= annualRow.year) {
      break;
    }
    if (!consecutiveQuarters(window, quoteDate)) {
      continue;
    }

    const flowSums: Record<(typeof flows)[number], number> = {
      revenue: 0,
      ebit: 0,
      da: 0,
      capex: 0,
    };
    let ok = true;
    for (const k of flows) {
      let sum = 0;
      for (const q of window) {
        const val = toNumber(q[k]);
        if (val === null) {
          ok = false;
          break;
        }
        sum += val;
      }
      if (!ok) break;
      const checked = toNumber(sum);
      if (checked === null) {
        ok = false;
        break;
      }
      flowSums[k] = checked;
    }
    if (!ok || flowSums.revenue <= 0) {
      continue;
    }
    if (flowSums.ebit <= 0) {
      if (!allowNegativeEbit || flowSums.ebit + flowSums.da <= 0) {
        ebitNote ??=
          `滚动四季（截至 ${latest.year}）EBIT 非正（${fmt(flowSums.ebit)}），` +
          `不宜直接作为固定利润率 DCF 的盈利基期，暂以最近完整年报（${annualRow.year}）为基期；` +
          "若处于转型/重投入期，建议配置目标利润率正常化参数或改用远期估值倍数。";
        continue;
      }
    }

    const cash = toNumber(latest.cash);
    const debt = toNumber(latest.debt);
    const shares = toNumber(latest.shares);
    if (
      cash === null ||
      debt === null ||
      shares === null ||
      shares <= 0 ||
      Math.min(cash, debt) < 0
    ) {
      continue;
    }

    const sumOptional = (field: "net_income" | "ocf" | "delta_nwc"): number | null => {
      let total = 0;
      for (const q of window) {
        const val = toNumber(q[field]);
        if (val === null) return null;
        total += val;
      }
      return toNumber(total);
    };

    const rev = flowSums.revenue;
    const ebitdaMargin = (flowSums.ebit + flowSums.da) / rev;
    const daPct = flowSums.da / rev;
    const capexPct = flowSums.capex / rev;
    let nwcSum = sumOptional("delta_nwc");
    const nwcPct = (nwcSum ?? 0) / rev;
    const notesParts: string[] = [];

    if (!(nwcPct >= -0.2 && nwcPct <= 0.5)) {
      const annRev = toNumber(annualRow.revenue) ?? 0;
      const annNwc = toNumber(annualRow.delta_nwc) ?? 0;
      let fallbackPct = annRev > 0 ? annNwc / annRev : 0.0;
      if (!(fallbackPct >= -0.2 && fallbackPct <= 0.5)) {
        fallbackPct = 0.0;
      }
      notesParts.push(
        `滚动四季（截至 ${latest.year}）营运资本变动占收入达 ${pct(nwcPct, 1)}，` +
          `为避免将一次性预收或应付波动机械外推，DCF 营运资本占比按年报口径（${pct(fallbackPct, 1)}）平滑处理。`,
      );
      nwcSum = roundHalfEven(fallbackPct * rev, 2);
    }

    if (
      !(
        ebitdaMargin >= 0 &&
        ebitdaMargin <= 1 &&
        daPct >= 0 &&
        daPct <= 0.5 &&
        capexPct >= 0 &&
        capexPct <= maxCapex
      )
    ) {
      ratioNote =
        `滚动四季（截至 ${latest.year}）资本开支/收入达 ${pct(capexPct, 1)}，超出固定比率模型边界，` +
        `暂以最近完整年报（${annualRow.year}）为基期；建议配置资本开支正常化目标参数。`;
      continue;
    }

    const newestPostAnnual = postAnnual[postAnnual.length - 1]!;
    if (latest.year < newestPostAnnual.year) {
      notesParts.push(
        `最新单季（${newestPostAnnual.year}）现金流或资产负债字段尚未完整补齐，` +
          `估值基期采用最新完整连续四季滚动数据（截至 ${latest.year} TTM），并结合年报（${annualRow.year}）对照。`,
      );
    }

    const minority = toNumber(latest.minority_interest);
    const ttmRow: FinancialRow = {
      year: latest.year,
      revenue: flowSums.revenue,
      ebit: flowSums.ebit,
      da: flowSums.da,
      capex: flowSums.capex,
      net_income: sumOptional("net_income"),
      ocf: sumOptional("ocf"),
      delta_nwc: nwcSum,
      cash,
      debt,
      shares,
      is_ttm: true,
    };
    if (minority !== null && minority > 0) {
      ttmRow.minority_interest = minority;
    }

    return [ttmRow, notesParts.length > 0 ? notesParts.join("") : null];
  }

  if (ratioNote) {
    return [null, ratioNote];
  }
  if (ebitNote) {
    return [null, ebitNote];
  }
  const newest = postAnnual[postAnnual.length - 1]!.year;
  return [
    null,
    `年报后最新单季（截至 ${newest}）缺少完整连续四季现金流或资产负债字段，五年 DCF 暂以最近完整年报（${annualRow.year}）为基期，估值解读须结合最新单季变化。`,
  ];
}

/** Pure numeric DCF orchestration: validates inputs, runs base + reverse + scenarios + grid. */
export function computeDcfModel(
  row: FinancialRow | NormalizedFinancialRow,
  price: number | null,
  assumptions: Record<string, unknown>,
): { ok: true; computation: DcfComputation } | { ok: false; warning: string; preNotes?: string[] } {
  for (const key of ["growth", "wacc", "terminal_growth", "tax_rate"] as const) {
    const [lo, hi] = BOUNDS[key];
    const value = toNumber(assumptions[key]);
    if (value === null || value < lo || value > hi) {
      return { ok: false, warning: `${key} 缺失或超出 ${pct(lo)} 至 ${pct(hi)}，不做 DCF。` };
    }
  }

  const growth = assumptions.growth as number;
  const wacc = assumptions.wacc as number;
  const terminalGrowth = assumptions.terminal_growth as number;
  const taxRate = assumptions.tax_rate as number;

  const targetMargin = toNumber(assumptions.target_ebitda_margin);
  const targetCapex = toNumber(assumptions.target_capex_pct);
  const targetDa = toNumber(assumptions.target_da_pct);
  const targetNwc = toNumber(assumptions.target_nwc_pct);
  if (
    assumptions.target_ebitda_margin !== undefined &&
    assumptions.target_ebitda_margin !== null &&
    targetMargin === null
  ) {
    return { ok: false, warning: "target_ebitda_margin 数值无效，不做 DCF。" };
  }
  if (
    assumptions.target_capex_pct !== undefined &&
    assumptions.target_capex_pct !== null &&
    targetCapex === null
  ) {
    return { ok: false, warning: "target_capex_pct 数值无效，不做 DCF。" };
  }
  if (
    assumptions.target_da_pct !== undefined &&
    assumptions.target_da_pct !== null &&
    targetDa === null
  ) {
    return { ok: false, warning: "target_da_pct 数值无效，不做 DCF。" };
  }
  if (
    assumptions.target_nwc_pct !== undefined &&
    assumptions.target_nwc_pct !== null &&
    targetNwc === null
  ) {
    return { ok: false, warning: "target_nwc_pct 数值无效，不做 DCF。" };
  }

  const rev = row.revenue as number;
  const ebit = row.ebit as number;
  const da = row.da as number;
  const capex = row.capex as number;
  const debt = row.debt as number;
  const cash = row.cash as number;
  const shares = row.shares as number;
  const deltaNwc = row.delta_nwc ?? 0;
  const rawMinority = toNumber(row.minority_interest);
  const minorityInterest = rawMinority !== null && rawMinority > 0 ? rawMinority : 0;

  let inputs: DCFInputs;
  let base: DCFResult;
  try {
    inputs = DCFInputsSchema.parse({
      revenue_base: rev,
      ebitda_margin: (ebit + da) / rev,
      da_pct_revenue: da / rev,
      capex_pct_revenue: capex / rev,
      nwc_pct_revenue: deltaNwc / rev,
      net_debt: debt - cash,
      ...(minorityInterest > 0 ? { minority_interest: minorityInterest } : {}),
      shares_outstanding: shares,
      tax_rate: taxRate,
      target_ebitda_margin: targetMargin,
      target_capex_pct: targetCapex,
      ...(targetDa !== null ? { target_da_pct: targetDa } : {}),
      ...(targetNwc !== null ? { target_nwc_pct: targetNwc } : {}),
    });
    base = calculateDcf(inputs, growth, wacc, terminalGrowth);
    if (base.equity_value <= 0) {
      throw new Error("Non-positive equity");
    }
  } catch {
    return {
      ok: false,
      warning: "财务比率超出 V2 适用范围，或稳态现金流、股权价值非正，不采用 DCF。",
    };
  }

  const reverse =
    price !== null && price > 0 ? solveForImpliedGrowth(inputs, price, wacc, terminalGrowth) : null;

  const scenarioDefs: readonly [string, number][] = [
    ["悲观", growth - 0.05],
    ["基准", growth],
    ["乐观", growth + 0.05],
  ];
  const scenarios: DcfScenarioPoint[] = scenarioDefs.map(([label, rate]) => {
    const value = scenarioPrice(inputs, rate, wacc, terminalGrowth);
    return { label, rate, value, upside: diff(ratio(value, price), 1) };
  });

  const waccRates = [wacc - 0.01, wacc, wacc + 0.01];
  const terminalSet = new Set<number>([
    Math.max(0, terminalGrowth - 0.005),
    terminalGrowth,
    terminalGrowth + 0.005,
  ]);
  const terminalRates = [...terminalSet].sort((a, b) => a - b);
  const sensitivityGrid = waccRates.map((w) =>
    terminalRates.map((tg) => scenarioPrice(inputs, growth, w, tg)),
  );

  const highCapexWarning =
    targetCapex === null && inputs.capex_pct_revenue > Math.max(0.35, inputs.ebitda_margin);

  return {
    ok: true,
    computation: {
      inputs,
      base,
      growth,
      wacc,
      terminalGrowth,
      taxRate,
      targetMargin,
      targetCapex,
      targetDa,
      targetNwc,
      minorityInterest,
      reverse,
      scenarios,
      waccRates,
      terminalRates,
      sensitivityGrid,
      highCapexWarning,
    },
  };
}

// ---------------------------------------------------------------------------
// Presentation Layer (with explicit TableSlot IDs)
// ---------------------------------------------------------------------------

/** Present a computed DCF result into structured tables, summary lines, notes, and warnings. */
export function presentDcf(
  comp: DcfComputation,
  row: FinancialRow | NormalizedFinancialRow,
  currency: string,
  price: number | null,
  annualRow: FinancialRow | NormalizedFinancialRow | null,
  tables: TableBlock[],
  summary: string[],
  notes: string[],
  warnings: string[],
): DcfRunOutcome {
  const { inputs, base, growth, wacc, terminalGrowth: g, taxRate: tax } = comp;
  const fair = base.implied_price;

  let baseDesc: string;
  if (row.is_ttm) {
    baseDesc = `以截至 ${row.year} 的滚动四季（TTM）流量及期末资产负债/股数为估值基期`;
    if (annualRow?.revenue) {
      baseDesc += `（对照最近年报 ${annualRow.year} 收入 ${fmt(annualRow.revenue)} 百万 ${currency}）`;
    }
  } else {
    baseDesc = `以最新完整财年（${row.year}）作为年化基数，按未来完整年度末折现，不调整年内进度`;
  }

  const ratioDesc =
    `基期 EBITDA 率 ${pct(inputs.ebitda_margin)}` +
    (comp.targetMargin !== null ? `（5年线性过渡至 ${pct(comp.targetMargin)}）` : "") +
    `、折旧摊销率 ${pct(inputs.da_pct_revenue)}` +
    (comp.targetDa !== null ? `（5年线性过渡至 ${pct(comp.targetDa)}）` : "") +
    `、资本开支率 ${pct(inputs.capex_pct_revenue)}` +
    (comp.targetCapex !== null
      ? `（5年线性正常化至 ${pct(comp.targetCapex)}）`
      : "（预测期保持不变）") +
    `、ΔNWC/收入 ${pct(inputs.nwc_pct_revenue)}` +
    (comp.targetNwc !== null ? `（5年线性过渡至 ${pct(comp.targetNwc)}）` : "");

  const equityFormula =
    comp.minorityInterest > 0
      ? "每股价值=(五年 FCFF 现值+终值现值−净负债−少数股东权益)/股数。表内四舍五入，计算用原值。"
      : "每股价值=(五年 FCFF 现值+终值现值−净负债)/股数。表内四舍五入，计算用原值。";

  notes.push(
    `【模型公式】${baseDesc}。${ratioDesc}。\n` +
      "FCFF=EBIT×(1−税率)+折旧摊销−资本开支−ΔNWC；稳态按第五年收入计算，折旧率取原折旧率与末年资本开支率较低者，" +
      "EBIT=EBITDA−稳态折旧，资本开支=稳态折旧×(1+g)，ΔNWC 假设为零；终值=稳态 FCFF×(1+g)/(WACC−g)；" +
      equityFormula,
  );

  if (comp.highCapexWarning) {
    warnings.push(
      `基期资本开支率（${pct(inputs.capex_pct_revenue)}）处于异常扩张高位，固定比率外推会显著压低前五年自由现金流，估值结果需结合资本开支正常化路径审慎解读。`,
    );
  }

  const endDa = comp.targetDa ?? inputs.da_pct_revenue;
  const forecast: string[][] = [
    ["基期后", "收入", "EBITDA", "EBIT", "税后经营利润", "FCFF", "FCFF 现值"],
  ];
  for (let i = 0; i < base.projected_revenue.length; i++) {
    const t = i + 1;
    const sales = base.projected_revenue[i]!;
    const ebitdaVal = base.projected_ebitda[i]!;
    const fcf = base.projected_fcf[i]!;
    const daPct = inputs.da_pct_revenue + (endDa - inputs.da_pct_revenue) * (t / 5);
    const ebit = ebitdaVal - sales * daPct;
    const discounted = fcf / (1 + wacc) ** t;
    forecast.push([
      `第${t}年`,
      fmt(sales),
      fmt(ebitdaVal),
      fmt(ebit),
      fmt(ebit * (1 - tax)),
      fmt(fcf),
      fmt(discounted),
    ]);
  }
  tables.push({
    slot: "dcf_forecast",
    title: `自主预测（百万 ${currency}）`,
    rows: forecast,
  });

  const bridge: string[][] = [
    ["DCF 估值桥", `百万 ${currency}（另注除外）`],
    ["五年 FCFF 现值", fmt(base.pv_fcf_total)],
    ["稳态 FCFF", fmt(base.terminal_fcf)],
    ["终值", fmt(base.terminal_value)],
    ["终值现值", fmt(base.pv_terminal)],
    ["企业价值", fmt(base.enterprise_value)],
    ["减：净负债", fmt(inputs.net_debt)],
    ...(comp.minorityInterest > 0 ? [["减：少数股东权益", fmt(comp.minorityInterest)]] : []),
    ["股权价值", fmt(base.equity_value)],
    ["股数（百万）", fmt(row.shares)],
    [`每股价值（${currency}）`, fmt(fair)],
  ];
  tables.push({
    slot: "dcf_bridge",
    title: "基准估值",
    rows: bridge,
  });

  let dcfLine =
    `五年 DCF 基准每股价值 ${fmt(fair)} ${currency}` +
    `（基期 ${row.year}${row.is_ttm ? " TTM" : ""}，收入年增 ${pct(growth)}、WACC ${pct(wacc)}、永续增长 ${pct(g)}` +
    (comp.targetCapex !== null ? `、资本开支正常化至 ${pct(comp.targetCapex)}` : "") +
    "）。";

  let impliedGrowth: number | null = null;
  if (price !== null && price > 0) {
    dcfLine += `相对现价差幅 ${pct(fair / price - 1)}。`;
    notes.push(
      "【反向估值】反向 DCF 仅改变五年收入年增速，在 −50% 至 100% 内二分反求，并复核价格；不是市场一致预期。",
    );
    if (comp.reverse !== null) {
      const [implied, computed] = comp.reverse;
      impliedGrowth = implied;
      dcfLine += `现价隐含收入年增 ${pct(implied)}，基准减隐含为 ${fmtSigned((growth - implied) * 100)} 个百分点。`;
      bridge.push(["隐含收入年增", pct(implied)], [`反算股价（${currency}）`, fmt(computed)]);
    } else {
      warnings.push("现价超出反向 DCF 求解区间或未通过价格复核，无法确认隐含增长率。");
    }
  }
  summary.push(dcfLine);

  const scenariosTable: string[][] = [["情景", "收入年增", `每股价值（${currency}）`, "相对现价"]];
  for (const s of comp.scenarios) {
    scenariosTable.push([s.label, pct(s.rate), fmt(s.value), pct(s.upside)]);
  }
  tables.push({
    slot: "dcf_scenarios",
    title: "收入增速情景（其他假设不变）",
    rows: scenariosTable,
  });

  const sensitivityTable: string[][] = [
    ["WACC / 永续增长", ...comp.terminalRates.map((tg) => pct(tg))],
  ];
  for (let i = 0; i < comp.waccRates.length; i++) {
    sensitivityTable.push([
      pct(comp.waccRates[i]!),
      ...comp.sensitivityGrid[i]!.map((v) => fmt(v)),
    ]);
  }
  tables.push({
    slot: "dcf_sensitivity",
    title: `每股价值敏感性（${currency}）`,
    rows: sensitivityTable,
  });

  return {
    asOf: row.year,
    fairValue: fair,
    impliedGrowth,
    isTtm: Boolean(row.is_ttm),
  };
}

/** Run full 5-year DCF calculation and populate notes, warnings, summary, and tables. */
export function runDcf(
  tables: TableBlock[],
  summary: string[],
  notes: string[],
  warnings: string[],
  row: FinancialRow | NormalizedFinancialRow,
  currency: string,
  price: number | null,
  assumptions: Record<string, unknown>,
  annualRow: FinancialRow | NormalizedFinancialRow | null = null,
): DcfRunOutcome | null {
  // Bounds and optional target validation before recording core assumption notes.
  for (const key of ["growth", "wacc", "terminal_growth", "tax_rate"] as const) {
    const [lo, hi] = BOUNDS[key];
    const value = toNumber(assumptions[key]);
    if (value === null || value < lo || value > hi) {
      warnings.push(`${key} 缺失或超出 ${pct(lo)} 至 ${pct(hi)}，不做 DCF。`);
      return null;
    }
  }
  const growth = assumptions.growth as number;
  const wacc = assumptions.wacc as number;
  const g = assumptions.terminal_growth as number;
  const tax = assumptions.tax_rate as number;
  const targetMargin = toNumber(assumptions.target_ebitda_margin);
  const targetCapex = toNumber(assumptions.target_capex_pct);
  const targetDa = toNumber(assumptions.target_da_pct);
  const targetNwc = toNumber(assumptions.target_nwc_pct);
  if (
    assumptions.target_ebitda_margin !== undefined &&
    assumptions.target_ebitda_margin !== null &&
    targetMargin === null
  ) {
    warnings.push("target_ebitda_margin 数值无效，不做 DCF。");
    return null;
  }
  if (
    assumptions.target_capex_pct !== undefined &&
    assumptions.target_capex_pct !== null &&
    targetCapex === null
  ) {
    warnings.push("target_capex_pct 数值无效，不做 DCF。");
    return null;
  }
  if (
    assumptions.target_da_pct !== undefined &&
    assumptions.target_da_pct !== null &&
    targetDa === null
  ) {
    warnings.push("target_da_pct 数值无效，不做 DCF。");
    return null;
  }
  if (
    assumptions.target_nwc_pct !== undefined &&
    assumptions.target_nwc_pct !== null &&
    targetNwc === null
  ) {
    warnings.push("target_nwc_pct 数值无效，不做 DCF。");
    return null;
  }

  const assumeParts = [
    `未来五年收入年增 ${pct(growth)}`,
    `WACC ${pct(wacc)}`,
    `永续增长 g=${pct(g)}`,
    `税率 ${pct(tax)}`,
  ];
  if (targetMargin !== null) {
    assumeParts.push(`第 5 年目标 EBITDA 率 ${pct(targetMargin)}`);
  }
  if (targetCapex !== null) {
    assumeParts.push(`第 5 年正常化资本开支率 ${pct(targetCapex)}`);
  }
  if (targetDa !== null) {
    assumeParts.push(`第 5 年正常化折旧摊销率 ${pct(targetDa)}`);
  }
  if (targetNwc !== null) {
    assumeParts.push(`第 5 年正常化 ΔNWC/收入 ${pct(targetNwc)}`);
  }
  notes.push(`【核心假设】自主假设（非一致预期）：${assumeParts.join("，")}。`);

  if (row.delta_nwc === null || row.delta_nwc === undefined) {
    notes.push("【营运资本】缺少 ΔNWC，预测期假设营运资本增量为零，可能高估现金流。");
  }

  const computed = computeDcfModel(row, price, assumptions);
  if (!computed.ok) {
    warnings.push(computed.warning);
    return null;
  }

  return presentDcf(
    computed.computation,
    row,
    currency,
    price,
    annualRow,
    tables,
    summary,
    notes,
    warnings,
  );
}
