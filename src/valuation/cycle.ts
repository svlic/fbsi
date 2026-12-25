/**
 * Product-cycle DCF models, cash-flow projection, and scenario tables.
 *
 * Cleanly separates:
 *  - Pure Math (`disclosed`, `anchor`, `project`, `holdingValue`, `impliedAsp`)
 *  - Modern `outlook` Presenter (`presentModernOutlookCycle`, `buildActualsTable`)
 *  - Legacy non-`outlook` Presenter (`presentLegacyCycle`)
 */

import {
  type ChartSpec,
  type ConsensusSnapshot,
  type CycleModel,
  type CycleOutput,
  type Filing,
  FilingSchema,
  type FinancialRow,
  type NormalYear,
  type Stress,
  type TableBlock,
} from "../shared/contracts.js";
import {
  BOUNDS,
  daysBetween,
  diff,
  fmt,
  fmtGeneral,
  fmtSigned,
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

export interface DiscountRates {
  wacc: number;
  terminal_growth: number;
  tax_rate: number;
}

export interface CycleAnchor {
  revenue: number;
  ebit: number;
  da: number;
  capex: number;
  delta_nwc: number;
  gross_profit: number | null;
  cash: number;
  debt: number;
  shares: number;
  year: string;
  elapsed: number;
}

export interface CycleYearProjection {
  year: number;
  segments: number[];
  revenue: number;
  gross: number;
  margin: number;
  profit: number;
  eps: number;
  da: number;
  capex: number;
  delta: number;
  fcff: number;
  buy: number;
  shares: number;
  ebitda: number;
  period: number;
  left: number;
  left_ebit: number;
  pv: number;
}

export interface CycleProjection {
  years: CycleYearProjection[];
  steady: number;
  reinvest: number;
  pv: number;
  terminal: number;
  cash: number;
  fair: number | null;
  normalized_sales: number;
  shares: number;
}

export interface CycleRunOutcome {
  output: CycleOutput;
  summary: string;
  notes: string;
  fairValue: number | null;
  target6m: number | null;
  target12m: number | null;
  buyLimit: number | null;
}

function isStress(scenario: NormalYear | Stress | null | undefined): scenario is Stress {
  return scenario !== null && scenario !== undefined && "volume_change" in scenario;
}

function meanOf(values: readonly number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

// ---------------------------------------------------------------------------
// Pure Math Engine
// ---------------------------------------------------------------------------

/** Merge analyst-supplied 10-Q filings into base quarterly rows after verifying period & revenue match. */
export function disclosed(
  quarters: readonly FinancialRow[],
  filings: readonly Filing[],
): FinancialRow[] {
  const rows = new Map<string, FinancialRow>();
  for (const q of quarters) {
    rows.set(q.year, q);
  }
  for (const rawFiling of filings) {
    const filing = FilingSchema.parse(rawFiling);
    const q = rows.get(filing.year);
    const qRev = q ? toNumber(q.revenue) : null;
    if (
      !q ||
      q.source ||
      qRev === null ||
      Math.abs(filing.revenue - qRev) > Math.max(1, qRev * 0.001)
    ) {
      throw new Error("季报补充须匹配数据源的期末和单季收入，且不得重复");
    }
    const merged: Record<string, unknown> = {
      ...filing,
      gross_profit: filing.gross_profit ?? null,
    };
    for (const [k, v] of Object.entries(q)) {
      if (v !== null && v !== undefined) {
        merged[k] = v;
      }
    }
    rows.set(filing.year, merged as unknown as FinancialRow);
  }
  return [...rows.values()];
}

/**
 * Anchor intra-year disclosed quarters to advance the valuation bridge atomically:
 * cumulative YTD flows, ending shares, and ending cash/debt.
 */
export function anchor(
  row: FinancialRow | NormalizedFinancialRow,
  quarters: readonly FinancialRow[],
  quote: string | null | undefined,
): CycleAnchor | null {
  const start = parseIsoDate(row.year);
  if (!start) return null;
  const quoteDate = parseIsoDate(quote);
  const quoteIso = quoteDate ? quoteDate.iso : quote || null;

  const recent = quarters.filter((q) => q.year > row.year && (!quoteIso || q.year <= quoteIso));
  if (recent.length === 0 || recent.length > 3) {
    return null;
  }

  const flows = ["revenue", "ebit", "da", "capex", "delta_nwc"] as const;
  for (let idx = 0; idx < recent.length; idx++) {
    const q = recent[idx]!;
    const qDate = parseIsoDate(q.year);
    if (!qDate || Math.abs(daysBetween(qDate, start) - 91 * (idx + 1)) > 16) {
      return null;
    }
    for (const k of flows) {
      if (toNumber(q[k]) === null) return null;
    }
  }

  const latest = recent[recent.length - 1]!;
  const latestDate = parseIsoDate(latest.year);
  if (quoteDate && latestDate && daysBetween(quoteDate, latestDate) > 135) {
    return null;
  }

  const shares = toNumber(latest.shares);
  const cash = toNumber(latest.cash);
  const debt = toNumber(latest.debt);
  if (shares === null || shares <= 0 || cash === null || cash < 0 || debt === null || debt < 0) {
    return null;
  }

  let revenue = 0;
  let ebit = 0;
  let da = 0;
  let capex = 0;
  let deltaNwc = 0;
  let allGross = true;
  let grossProfit = 0;

  for (const q of recent) {
    revenue += q.revenue as number;
    ebit += q.ebit as number;
    da += q.da as number;
    capex += q.capex as number;
    deltaNwc += q.delta_nwc as number;
    const gp = toNumber(q.gross_profit);
    if (gp === null) {
      allGross = false;
    } else {
      grossProfit += gp;
    }
  }

  return {
    revenue,
    ebit,
    da,
    capex,
    delta_nwc: deltaNwc,
    gross_profit: allGross ? grossProfit : null,
    cash,
    debt,
    shares,
    year: latest.year,
    elapsed: recent.length / 4,
  };
}

/**
 * Project 5-year product-cycle cash flows and terminal value.
 * Reprices the floating share against the unshocked contract path once per year.
 */
export function project(
  row: FinancialRow | NormalizedFinancialRow,
  rates: DiscountRates,
  cycle: CycleModel,
  price: number | null,
  shock = 0,
  capexScale = 1,
  opts?: { actual?: CycleAnchor | null; scenario?: NormalYear | Stress | null },
): CycleProjection {
  const { wacc: w, terminal_growth: g, tax_rate: tax } = rates;
  const actual = opts?.actual ?? null;
  const scenario = opts?.scenario ?? null;
  const balanceShares = (actual ? actual.shares : row.shares) as number;
  const balanceCash = (actual ? actual.cash : row.cash) as number;
  const balanceDebt = (actual ? actual.debt : row.debt) as number;
  let shares = balanceShares;
  const elapsed = actual ? actual.elapsed : 0;
  const stress = isStress(scenario) ? scenario : null;

  const expansion: number[] = [];
  let previous = row.revenue as number;
  const sales = cycle.products.map((p) => previous * p.share);
  const costs = sales.map((s) => s * cycle.cash_cost);
  const baseDa = row.da as number;
  const baseYear = Number.parseInt(row.year.slice(0, 4), 10);
  const years: CycleYearProjection[] = [];

  for (let t = 0; t < 5; t++) {
    const segments: number[] = [];
    const remaining = t === 0 ? 1 - elapsed : 1;
    const volume = stress ? 1 + stress.volume_change[t]! * remaining : 1;
    const cost = stress ? 1 + stress.cost_change[t]! * remaining : 1;
    const scale = capexScale * (stress ? 1 + stress.capex_change[t]! * remaining : 1);
    expansion.push(cycle.expansion[t]! * scale);

    for (let i = 0; i < cycle.products.length; i++) {
      const p = cycle.products[i]!;
      const units = 1 + p.volume[t]!;
      const locked = p.locked[t]!;
      const floating = sales[i]! * units * (1 - locked) * (1 + p.asp[t]!);
      sales[i] = sales[i]! * units * locked + floating;
      segments.push((sales[i]! + floating * shock * remaining) * volume);
      costs[i] = costs[i]! * units * (1 + p.cost[t]!);
    }

    let revenue = 0;
    for (const seg of segments) revenue += seg;

    let addedExp = 0;
    for (let k = 0; k < expansion.length; k++) {
      if (k + cycle.lag <= t && t < k + cycle.lag + cycle.life) {
        addedExp += expansion[k]!;
      }
    }
    const da = baseDa + addedExp / cycle.life;

    let totalCosts = 0;
    for (const cVal of costs) totalCosts += cVal;
    const gross = revenue - totalCosts * volume * cost - da;
    const ebit = gross - cycle.opex[t]!;
    const profit = ebit - Math.max(0, ebit) * tax;
    const capex = (cycle.maintenance[t]! + cycle.expansion[t]!) * scale;
    const delta = (revenue - previous) * cycle.nwc;
    let fcff = profit + da - capex - delta;
    const period = t + 1 - elapsed;
    let left = revenue;
    let leftEbit = ebit;

    if (t === 0 && actual) {
      left -= actual.revenue;
      leftEbit -= actual.ebit;
      if (left <= 0 || leftEbit > left || da < actual.da || capex < actual.capex) {
        throw new Error("首年预测与已披露累计经营数据矛盾");
      }
      fcff -=
        actual.ebit - Math.max(0, actual.ebit) * tax + actual.da - actual.capex - actual.delta_nwc;
    }

    if (t === 0 && !stress && cycle.guidance) {
      const guide = cycle.guidance;
      const realized = actual ? actual.gross_profit : 0;
      if (
        realized === null ||
        gross - realized > left ||
        (elapsed < 0.75 &&
          (left <= guide.revenue ||
            gross - realized - guide.revenue * guide.gross_margin > left - guide.revenue))
      ) {
        throw new Error("请核对已披露毛利和下季指引，全年预测要求余季收入为正且毛利率不高于100%");
      }
    }

    const hasPrice = price !== null && price > 0;
    const buy = hasPrice ? Math.min(cycle.buyback[t]!, Math.max(0, fcff), shares * price) : 0;
    const eps = profit / shares;
    shares -= hasPrice ? buy / price : 0;
    if (shares <= 0) {
      throw new Error("回购耗尽股本");
    }

    years.push({
      year: baseYear + t + 1,
      segments,
      revenue,
      gross: gross / revenue,
      margin: ebit / revenue,
      profit,
      eps,
      da,
      capex,
      delta,
      fcff,
      buy,
      shares,
      ebitda: ebit + da,
      period,
      left,
      left_ebit: leftEbit,
      pv: fcff / (1 + w) ** period,
    });
    previous = revenue;
  }

  let normalizedSales: number;
  let reinvest: number;
  let steady: number;

  if (cycle.outlook) {
    const normal = scenario ?? cycle.outlook.base;
    if (normal.roic <= g) {
      throw new Error("新增投资回报率必须高于永续增速");
    }
    normalizedSales = years[years.length - 1]!.revenue;
    const nopat = normalizedSales * normal.margin * (1 - tax);
    reinvest = (nopat * g) / normal.roic;
    steady = nopat - reinvest;
  } else {
    const lastThree = years.slice(-3);
    normalizedSales = meanOf(lastThree.map((y) => y.revenue));
    const terminalDa = cycle.terminal_da!;
    const terminalMaint = cycle.terminal_maintenance!;
    const capTurnover = cycle.capital_turnover!;
    const ebit = meanOf(lastThree.map((y) => y.ebitda)) - terminalDa;
    reinvest = terminalMaint * capexScale + normalizedSales * g * (1 / capTurnover + cycle.nwc);
    steady = ebit - Math.max(0, ebit) * tax + terminalDa - reinvest;
  }

  const terminal = (steady * (1 + g)) / (w - g) / (1 + w) ** (5 - elapsed);
  const cash = balanceCash - balanceDebt - cycle.reserve;
  let pv = 0;
  for (const y of years) pv += y.pv;

  // FCFF already belongs to capital providers. Don't also shrink the DCF denominator.
  const fair = steady > 0 ? Math.max(0, (pv + terminal + cash) / balanceShares) : null;
  if (
    !Number.isFinite(steady) ||
    !Number.isFinite(terminal) ||
    !Number.isFinite(pv) ||
    !Number.isFinite(cash) ||
    !Number.isFinite(fair ?? 0)
  ) {
    throw new Error("周期模型数值溢出");
  }

  return {
    years,
    steady,
    reinvest,
    pv,
    terminal,
    cash,
    fair,
    normalized_sales: normalizedSales,
    shares: balanceShares,
  };
}

/**
 * Roll forward holding value to `horizon` years:
 * collected FCFF stays in cash (0% yield), residual operating assets compound at WACC,
 * and cumulative per-share dividends are deducted.
 */
export function holdingValue(
  projection: CycleProjection,
  wacc: number,
  dividend: number,
  horizon: number,
): number {
  let operating = (projection.pv + projection.terminal) * (1 + wacc) ** horizon;
  for (const year of projection.years) {
    if (year.period < horizon) {
      operating -= year.fcff * ((1 + wacc) ** (horizon - year.period) - 1);
    }
  }
  return Math.max(0, (operating + projection.cash) / projection.shares - dividend * horizon);
}

/** Find a uniform floating-price shock within `[-downside, upside]` matching `price`. */
export function impliedAsp(
  row: FinancialRow | NormalizedFinancialRow,
  rates: DiscountRates,
  cycle: CycleModel,
  price: number,
): number | null {
  if (cycle.products.every((p) => p.locked.every((lock) => lock === 1))) {
    return null;
  }
  let lo = -cycle.downside;
  let hi = cycle.upside;
  for (let i = 0; i < 48; i++) {
    const shock = (lo + hi) / 2;
    const fair = project(row, rates, cycle, price, shock).fair;
    if (fair !== null && Math.abs(fair - price) <= price * 1e-8) {
      return shock;
    }
    if (fair === null || fair < price) {
      lo = shock;
    } else {
      hi = shock;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Shared Presentation Helpers
// ---------------------------------------------------------------------------

/** Build the disclosed actuals quarter table with explicit `cycle_actuals` slot. */
export function buildActualsTable(quarters: readonly FinancialRow[], currency: string): TableBlock {
  const fields = ["revenue", "ebit", "da", "capex", "delta_nwc", "cash", "debt", "shares"] as const;
  const rows: string[][] = [
    ["季末", "收入", "EBIT", "折旧", "资本开支", "ΔNWC", "现金", "债务", "股数"],
  ];
  for (const q of quarters) {
    rows.push([
      `${q.year}[financials]${q.source ?? ""}`,
      ...fields.map((k) => fmt(toNumber(q[k]))),
    ]);
  }
  return {
    slot: "cycle_actuals",
    title: `已实现单季数据（百万 ${currency}，股数为百万股）`,
    rows,
    note: "季报仅补充数据源缺失项。单季 EBIT 按模型税率扣税，加折旧、减资本开支与营运资金增加，从全年 FCFF 扣除。",
  };
}

function buildConsensusGaps(
  years: readonly CycleYearProjection[],
  currency: string,
  consensus: Partial<ConsensusSnapshot> | Record<string, unknown> | null | undefined,
): string[][] {
  const gaps: string[][] = [["财年", "指标", "市场预期", "自主预测", "自主减市场", "市场口径"]];
  const estimates =
    consensus && typeof consensus === "object" && Array.isArray(consensus.estimates)
      ? consensus.estimates
      : [];
  for (const est of estimates) {
    if (!est || typeof est !== "object") continue;
    for (const y of years) {
      if (est.year !== y.year || est.currency !== currency) continue;
      for (const [k, label] of [
        ["eps", "EPS近似"],
        ["revenue", "收入（百万）"],
      ] as const) {
        const x = toNumber((est as Record<string, unknown>)[k]);
        if (x !== null) {
          gaps.push([
            `FY${y.year}`,
            label,
            fmt(x),
            fmt(y[k]),
            fmt(y[k] - x),
            String((est as Record<string, unknown>).basis ?? ""),
          ]);
        }
      }
    }
  }
  return gaps;
}

// ---------------------------------------------------------------------------
// Modern `outlook` Cycle Presenter
// ---------------------------------------------------------------------------

function presentModernOutlookCycle(
  cycle: CycleModel,
  rates: DiscountRates,
  cases: readonly [CycleProjection, CycleProjection, CycleProjection],
  price: number | null,
  currency: string,
  balance: {
    year: string;
    cash: number;
    debt: number;
    da: number;
    capex: number;
    delta_nwc: number;
  },
  actual: CycleAnchor | null,
  forecastRows: string[][],
  productsRows: string[][],
  gaps: string[][],
): CycleRunOutcome {
  const o = cycle.outlook!;
  const { wacc: w, terminal_growth: g } = rates;
  const base = cases[1];
  const shares = base.shares;
  const values = [cases[0].fair, cases[1].fair, cases[2].fair] as const;
  if (
    values[0] === null ||
    values[1] === null ||
    values[2] === null ||
    !(values[0] < values[1] && values[1] < values[2])
  ) {
    throw new Error("情景价值未按风险排序");
  }

  const names = ["下行", "基准", "上行"] as const;
  const normals: readonly [NormalYear, NormalYear, NormalYear] = [o.bear, o.base, o.bull];
  const horizons: string[][] = [["情景", "当前价值", "6 个月目标", "12 个月目标", "一年价格空间"]];
  const drivers: string[][] = [
    [
      "情景",
      "正常年营业利润率",
      "新增投资回报率",
      "再投资率",
      "首个永续年 FCFF（亿）",
      "现值较收盘",
    ],
  ];
  const paths: string[][] = [
    ["情景 / 财年", "收入", "营业利润率", "折旧", "资本开支", "营运资金增加", "FCFF"],
  ];

  const halfTargets: number[] = [];
  const targets: number[] = [];
  for (let i = 0; i < 3; i++) {
    const name = names[i]!;
    const c = cases[i]!;
    const normal = normals[i]!;
    const half = holdingValue(c, w, o.dividend, 0.5);
    const yearTarget = holdingValue(c, w, o.dividend, 1);
    halfTargets.push(half);
    targets.push(yearTarget);

    horizons.push([
      name,
      fmt(c.fair),
      fmt(half),
      fmt(yearTarget),
      pct(diff(ratio(yearTarget, price), 1)),
    ]);
    drivers.push([
      name,
      pct(normal.margin),
      pct(normal.roic),
      pct(g / normal.roic),
      fmt((c.steady * (1 + g)) / 100),
      pct(diff(ratio(c.fair, price), 1)),
    ]);

    for (const y of c.years) {
      const partial = y.period < 1;
      const label = `${name} FY${y.year}${partial ? "余季" : ""}`;
      const daFlow = y.da - (partial ? balance.da : 0);
      const capexFlow = y.capex - (partial ? balance.capex : 0);
      const deltaFlow = y.delta - (partial ? balance.delta_nwc : 0);
      paths.push([
        label,
        fmt(y.left / 100),
        pct(y.left_ebit / y.left),
        fmt(daFlow / 100),
        fmt(capexFlow / 100),
        fmt(deltaFlow / 100),
        fmt(y.fcff / 100),
      ]);
    }
  }

  const margin = o.base.margin;
  const end = base.years[base.years.length - 1]!.period;
  const cap = (fair: number, target: number) =>
    Math.min(fair * (1 - o.discount), target / (1 + o.hurdle));

  const limit = cap(values[1], targets[1]!);
  const margins = [margin - 0.1, margin - 0.05, margin, margin + 0.05, margin + 0.1].filter(
    (m) => m > 0 && m < 1,
  );

  const grid: string[][] = [["资本成本 / 利润率", ...margins.map((m) => pct(m))]];
  for (const rate of [w - 0.01, w, w + 0.01]) {
    let explicit = 0;
    for (const y of base.years) {
      explicit += y.fcff / (1 + rate) ** y.period;
    }
    const terminal = (base.steady * (1 + g)) / (rate - g) / (1 + rate) ** end;
    grid.push([
      pct(rate),
      ...margins.map((m) =>
        fmt(Math.max(0, (explicit + (terminal * m) / margin + base.cash) / shares)),
      ),
    ]);
  }

  const limits: string[][] = [["正常年营业利润率", "当前价值", "12 个月目标", "买入上限"]];
  for (const m of margins) {
    const variant: CycleProjection = { ...base, terminal: (base.terminal * m) / margin };
    const fair = holdingValue(variant, w, o.dividend, 0);
    const target = holdingValue(variant, w, o.dividend, 1);
    limits.push([pct(m), fmt(fair), fmt(target), fmt(cap(fair, target))]);
  }

  const bridge: string[][] = [
    ["项目", `金额（亿 ${currency}，另注除外）`],
    ["分期现金流现值", fmt(base.pv / 100)],
    ["终值现值", fmt(base.terminal / 100)],
    ["终值占股权价值", pct(base.terminal / (values[1] * shares))],
    ["现金", fmt(balance.cash / 100)],
    ["减：债务", fmt(balance.debt / 100)],
    ["减：未计入债务的预留款", fmt(cycle.reserve / 100)],
    ["可加回净现金", fmt(base.cash / 100)],
    ["股数（亿股）", fmt(shares / 100)],
    [`每股现值（${currency}）`, fmt(values[1])],
  ];

  let summary = `基准现值 ${fmt(values[1])} ${currency}，一年目标 ${fmt(targets[1])} ${currency}。`;
  if (price !== null && price > 0) {
    summary +=
      price > limit && limit > 0
        ? `收盘 ${fmt(price)} ${currency}，较买入上限 ${fmt(limit)} ${currency} 高 ${pct(price / limit - 1)}。`
        : `收盘 ${fmt(price)} ${currency}，买入上限 ${fmt(limit)} ${currency}。`;
    if (values[0] >= price) {
      summary += "下行情景仍高于或等于收盘价，未覆盖亏损风险，不能据此定仓。";
    } else {
      const loss = 1 - values[0] / price;
      summary += `下行情景较收盘 ${pct(-loss)}。`;
      bridge.push(["每承担组合净值 1% 风险的仓位上限（未计跳空）", pct(Math.min(1, 0.01 / loss))]);
    }
    const required = (price * shares - base.cash - base.pv) * (w - g) * (1 + w) ** end;
    if (required > 0) {
      const implied = (required / (base.steady * (1 + g))) * margin;
      bridge.push(
        ["现价要求的首个永续年 FCFF", fmt(required / 100)],
        ["现价隐含正常年营业利润率", pct(implied)],
      );
      summary += `现价要求正常年营业利润率 ${pct(implied)}，基准为 ${pct(margin)}。`;
    } else {
      summary += "分期现金流现值和净现金已覆盖市值。";
    }
  }

  const timing = base.years.map((y) => fmtGeneral(y.period)).join("、");
  const pathNote = `以 ${balance.year} 为估值起点，距各期末 ${timing} 年。税率 ${pct(rates.tax_rate)}，资本成本 ${pct(w)}，永续增速 ${pct(g)}。`;
  const unit = `百万 ${currency}`;

  const tables: TableBlock[] = [
    {
      slot: "cycle_forecast",
      title: `全年盈利预测（${unit}，每股除外）`,
      rows: forecastRows,
      note: "首年包含已披露季度。折现仅使用估值起点后的现金流。",
    },
    {
      slot: "cycle_paths",
      title: `分情景折现现金流（亿 ${currency}）`,
      rows: paths,
      note: pathNote,
    },
    {
      slot: "cycle_drivers",
      title: "正常年再投资与估值",
      rows: drivers,
      note: "首个永续年 FCFF＝末年收入×(1＋永续增速)×正常年营业利润率×(1−税率)×(1−永续增速/新增投资回报率)。",
    },
    {
      slot: "cycle_bridge",
      title: "企业价值到每股现值",
      rows: bridge,
      note: `资产负债与股数截至 ${balance.year}。终值对每股现值贡献 ${fmt(base.terminal / shares)} ${currency}。`,
    },
    {
      slot: "cycle_sensitivity",
      title: `正常年利润率与资本成本敏感性（${currency}／股）`,
      rows: grid,
      heatmap: true,
    },
    {
      slot: "cycle_limits",
      title: `买入上限随盈利假设变化（${currency}／股）`,
      rows: limits,
      note: `取现值折让 ${pct(o.discount)} 和一年目标按 ${pct(o.hurdle)} 回报门槛折回两者中较低者。均为研究假设，未计交易成本。`,
    },
  ];

  // Append stress scenario assumptions to product inputs table
  const fullProducts = [...productsRows];
  for (const [label, stress, shock] of [
    ["下行", o.bear, -cycle.downside],
    ["上行", o.bull, cycle.upside],
  ] as const) {
    for (const [key, path] of [
      ["浮动售价", [shock, shock, shock, shock, shock]],
      ["销量", stress.volume_change],
      ["单位成本", stress.cost_change],
      ["资本开支", stress.capex_change],
    ] as const) {
      fullProducts.push([`${label}相对基准·${key}`, ...path.map((v) => pct(v))]);
    }
  }

  const first = base.years[0]!;
  let guidanceTable: TableBlock | undefined;
  if (cycle.guidance) {
    const guide = cycle.guidance;
    const gross = first.gross * first.revenue - (actual ? (actual.gross_profit ?? 0) : 0);
    const remaining = first.left - guide.revenue;
    const gRows: string[][] = [
      ["期间", "收入", "毛利率"],
      [`下一季指引中点${guide.source}`, fmt(guide.revenue), pct(guide.gross_margin)],
    ];
    let afterNote: string;
    if (first.period > 0.25) {
      const requiredMargin = (gross - guide.revenue * guide.gross_margin) / remaining;
      gRows.push(["指引后余季合计", fmt(remaining), pct(requiredMargin)]);
      afterNote = `若指引兑现，余季毛利率需比指引中点变化 ${fmtSigned((requiredMargin - guide.gross_margin) * 100)} 个百分点。`;
    } else {
      gRows.push(["模型所需末季", fmt(first.left), pct(gross / first.left)]);
      afterNote = "末季指引与模型预测分别列示，未重复计入。";
    }
    guidanceTable = {
      slot: "cycle_guidance",
      title: `全年预测的兑现条件（${unit}）`,
      rows: gRows,
      after: afterNote,
    };
  }

  const da = first.da - (actual ? actual.da : 0);
  const capex = first.capex - (actual ? actual.capex : 0);
  const delta = first.delta - (actual ? actual.delta_nwc : 0);
  const profit = first.fcff - da + capex + delta;

  const bridgeChart: ChartSpec = {
    title: `首年${actual ? "余季" : ""}经营利润至现金流（亿 ${currency}）`,
    kind: "waterfall",
    labels: ["税后经营利润", "折旧", "资本开支", "营运资金", "FCFF"],
    values: [profit, da, -capex, -delta, first.fcff].map((x) => roundHalfEven(x / 100, 2)),
  };

  const charts: ChartSpec[] = [
    {
      title: `估值日起各期现金流（亿 ${currency}）`,
      labels: base.years.map((y) => `FY${y.year}${y.period < 1 ? "余季" : ""}`),
      values: base.years.map((y) => roundHalfEven(y.fcff / 100, 2)),
      name: "FCFF",
      series: [
        {
          name: "折现现值",
          values: base.years.map((y) => roundHalfEven(y.pv / 100, 2)),
        },
      ],
    },
  ];

  const output: CycleOutput = {
    as_of: balance.year,
    scenarios: horizons,
    limit: roundHalfEven(limit, 2),
    note: `每股 ${currency}，从 ${balance.year} 起算。经营资产按资本成本滚动，已收现金不计息，扣除每股年股息 ${fmt(o.dividend)}。目标为假设不变时的持有价值。`,
    tables,
    gaps,
    ...(guidanceTable ? { guidance: guidanceTable } : {}),
    inputs: {
      slot: "cycle_inputs",
      title: `产品与再投资假设（${unit}）`,
      rows: fullProducts,
    },
    bridge_chart: bridgeChart,
    charts,
  };

  const notes =
    `【周期假设依据】${cycle.basis}\n` +
    `【周期模型口径】产品按基年收入分配现金成本，扩产滞后 ${cycle.lag} 年转固，按 ${cycle.life} 年直线折旧。` +
    "经营 EPS 未计非经营损益，按期初股数近似。情景量价和成本偏移首年按剩余季度比例缩放。";

  return {
    output,
    summary,
    notes,
    fairValue: values[1],
    target6m: halfTargets[1]!,
    target12m: targets[1]!,
    buyLimit: roundHalfEven(limit, 2),
  };
}

// ---------------------------------------------------------------------------
// Legacy Non-`outlook` Cycle Presenter (isolated compatibility layer)
// ---------------------------------------------------------------------------

function presentLegacyCycle(
  row: FinancialRow | NormalizedFinancialRow,
  cycle: CycleModel,
  rates: DiscountRates,
  shocks: readonly [string, number][],
  cases: readonly [CycleProjection, CycleProjection, CycleProjection],
  price: number | null,
  currency: string,
  forecastRows: string[][],
  productsRows: string[][],
  gaps: string[][],
): CycleRunOutcome {
  const unit = `百万 ${currency}`;
  const base = cases[1];
  const years = base.years;
  const labels = years.map((y) => `FY${y.year}E`);
  const values = [cases[0].fair, cases[1].fair, cases[2].fair] as const;

  const scenarios: string[][] = [
    ["情景", "浮动ASP冲击", "首年EPS", "稳态FCFF（百万）", `每股价值（${currency}）`, "较现价"],
  ];
  const heat: string[][] = [["ASP / 资本开支", "−20%", "基准", "+20%"]];
  const protection: string[][] = [["浮动ASP / 单位现金成本", "−10%", "基准", "+10%"]];

  for (let i = 0; i < 3; i++) {
    const [name, shock] = shocks[i]!;
    const c = cases[i]!;
    const fair = values[i]!;
    scenarios.push([
      name,
      pct(shock),
      fmt(c.years[0]!.eps),
      fmt(c.steady),
      fmt(fair),
      pct(diff(ratio(fair, price), 1)),
    ]);
    heat.push([
      pct(shock),
      fmt(project(row, rates, cycle, price, shock, 0.8).fair),
      fmt(fair),
      fmt(project(row, rates, cycle, price, shock, 1.2).fair),
    ]);
    const first = c.years[0]!;
    const costRatio = 1 - first.gross - first.da / first.revenue;
    protection.push([
      pct(shock),
      ...([-0.1, 0, 0.1] as const).map((delta) => pct(first.gross - costRatio * delta)),
    ]);
  }

  const { wacc: w, terminal_growth: g, tax_rate: tax } = rates;
  const rowShares = row.shares as number;
  const terminalDa = cycle.terminal_da!;
  const terminalMaint = cycle.terminal_maintenance!;
  const capTurnover = cycle.capital_turnover!;

  const bridge: string[][] = [
    ["中性估值桥", unit],
    ["五年现值", fmt(base.pv)],
    ["稳态再投资（含营运资金）", fmt(base.reinvest)],
    ["终值现值", base.fair !== null ? fmt(base.terminal) : "—"],
    [
      "终值占企业价值",
      base.fair !== null ? pct(ratio(base.terminal, base.pv + base.terminal)) : "—",
    ],
    ["可归属净现金", fmt(base.cash)],
    ["基年股数（百万）", fmt(rowShares)],
    [`中性每股价值（${currency}）`, fmt(base.fair)],
  ];

  let summary =
    base.fair !== null
      ? `周期 DCF 中性每股 ${fmt(values[1])} ${currency}。`
      : "中性稳态现金流非正，不给出中性估值。";

  if (price !== null && price > 0) {
    summary += `收盘 ${fmt(price)} ${currency}。`;
    if (base.fair !== null) {
      summary += `中性空间 ${scenarios[2]![scenarios[2]!.length - 1]!}。`;
    }
    if (values[0] !== null) {
      summary += `悲观空间 ${scenarios[1]![scenarios[1]!.length - 1]!}。`;
    }
    if (values[0] !== null && values[1] !== null && values[2] !== null && values[0] < price) {
      summary += `按悲观损失估算，每承担组合净值1%的风险，仓位上限为 ${pct(Math.min(1, 0.01 / (1 - values[0] / price)))}，不含跳空等尾部风险。`;
    }

    const required = ((price * rowShares - base.cash - base.pv) * (1 + w) ** 5 * (w - g)) / (1 + g);
    const profit = required + base.reinvest - terminalDa;
    bridge.push(
      ["现价要求的稳态FCFF", fmt(required)],
      ["对应经营EPS（基年股数）", fmt(profit / rowShares)],
      ["现价隐含浮动ASP冲击（情景内）", pct(impliedAsp(row, rates, cycle, price))],
    );
    if (required > 0) {
      summary += `固定前五年路径，现价要求稳态 FCFF ${fmt(required)} ${unit}。`;
    } else {
      summary += "前五年现金流现值与净现金已覆盖市值，无需正终值。";
    }
    const opexLast3Mean = (cycle.opex[2]! + cycle.opex[3]! + cycle.opex[4]!) / 3;
    for (const scale of [0.8, 1, 1.2] as const) {
      const needed = profit + (scale - 1) * terminalMaint;
      const gross = (needed > 0 ? needed / (1 - tax) : needed) + opexLast3Mean;
      bridge.push([
        `稳态维护投入×${fmtGeneral(scale)}所需毛利率`,
        pct(gross / base.normalized_sales),
      ]);
    }
  }

  const first = years[0]!;
  const charts: ChartSpec[] = [
    {
      title: `中性盈利与现金流（${unit}）`,
      labels,
      name: "经营净利近似",
      values: years.map((y) => roundHalfEven(y.profit, 2)),
      series: [{ name: "FCFF", values: years.map((y) => roundHalfEven(y.fcff, 2)) }],
    },
    {
      title: `首年经营净利至FCFF（${unit}）`,
      kind: "waterfall",
      labels: ["经营净利", "折旧", "维持投入", "扩产", "营运资金", "FCFF"],
      values: [
        first.profit,
        first.da,
        -cycle.maintenance[0]!,
        -cycle.expansion[0]!,
        -first.delta,
        first.fcff,
      ].map((x) => roundHalfEven(x, 2)),
    },
  ];
  if (values[0] !== null && values[1] !== null && values[2] !== null) {
    const nonNullValues = [values[0], values[1], values[2]];
    charts.push({
      title: `情景每股价值（${currency}）`,
      labels: scenarios.slice(1).map((r) => r[0]!),
      values: nonNullValues.map((x) => roundHalfEven(x, 2)),
    });
  }

  const notes =
    `【周期假设依据】${cycle.basis}\n` +
    `【周期模型口径】按完整年度末折现，WACC ${pct(w)}、永续增长 ${pct(g)}、税率 ${pct(tax)}。基年现金生产成本率 ${pct(cycle.cash_cost)} 按销售占比分摊，产品销量和单位成本逐年复合；锁价部分沿用上年中性价，情景冲击相对各年中性浮动价，不重复累乘。热图同步缩放维持、扩产及对应新增折旧。\n` +
    `基年折旧由维护延续，扩产滞后 ${cycle.lag} 年转固、直线折旧 ${cycle.life} 年，折旧全部计入生产成本。忽略非经营损益，亏损不抵税，净利近似税后经营利润。FCFF=净利近似+折旧−资本开支−收入增量×${pct(cycle.nwc)}。年末按现价回购，不超过正FCFF及预算，缺价不回购；EPS按年初股数，DCF按基年股数，净现金扣除受限款 ${fmt(cycle.reserve)} ${unit}。\n` +
    `稳态取末三年平均收入和EBITDA，另扣折旧 ${fmt(terminalDa)}；再投资=维护 ${fmt(terminalMaint)}+收入×永续增长×(1/固定资产周转率${fmtGeneral(capTurnover)}+营运资金率)。终值=稳态FCFF×(1+g)/(WACC−g)，稳态非正不报价，股权价值最低为零。`;

  const output: CycleOutput = {
    scenarios,
    charts,
    gaps,
    tables: [
      {
        slot: "cycle_forecast",
        title: `年度盈利与现金流（${unit}，EPS除外）`,
        rows: forecastRows,
      },
      {
        slot: "cycle_heatmap",
        title: `浮动售价与资本开支对每股价值的影响（${currency}）`,
        rows: heat,
        heatmap: true,
      },
      {
        slot: "cycle_legacy_bridge",
        title: "估值与现价反推",
        rows: bridge,
      },
      {
        slot: "cycle_protection",
        title: "合同保护边界：首年锁价比例不变时的毛利率",
        rows: protection,
        heatmap: true,
      },
      {
        slot: "cycle_inputs",
        title: `产品与再投资路径（${unit}）`,
        rows: productsRows,
      },
    ],
  };

  return {
    output,
    summary,
    notes,
    fairValue: base.fair,
    target6m: null,
    target12m: null,
    buyLimit: null,
  };
}

// ---------------------------------------------------------------------------
// Cycle Orchestrator
// ---------------------------------------------------------------------------

/** Run full product-cycle valuation (both modern `outlook` and legacy checkpoints). */
export function runCycle(
  row: FinancialRow | NormalizedFinancialRow,
  currency: string,
  price: number | null,
  rates: DiscountRates,
  consensus: Partial<ConsensusSnapshot> | Record<string, unknown> | null | undefined,
  cycle: CycleModel,
  actual: CycleAnchor | null,
): CycleRunOutcome {
  const balanceCash = (actual ? actual.cash : row.cash) as number;
  const da = row.da as number;
  if (
    da < 0 ||
    cycle.reserve > balanceCash ||
    rates.wacc < BOUNDS.wacc[0] ||
    rates.wacc > BOUNDS.wacc[1] ||
    rates.terminal_growth < BOUNDS.terminal_growth[0] ||
    rates.terminal_growth > BOUNDS.terminal_growth[1] ||
    rates.tax_rate < BOUNDS.tax_rate[0] ||
    rates.tax_rate > BOUNDS.tax_rate[1]
  ) {
    throw new Error("折旧或参数异常");
  }

  const shocks: readonly [string, number][] = [
    ["悲观", -cycle.downside],
    ["中性", 0],
    ["乐观", cycle.upside],
  ];
  const variants: readonly [
    NormalYear | Stress | null,
    NormalYear | Stress | null,
    NormalYear | Stress | null,
  ] = cycle.outlook
    ? [cycle.outlook.bear, cycle.outlook.base, cycle.outlook.bull]
    : [null, null, null];

  const cases: [CycleProjection, CycleProjection, CycleProjection] = [
    project(row, rates, cycle, price, shocks[0]![1], 1, { actual, scenario: variants[0] }),
    project(row, rates, cycle, price, shocks[1]![1], 1, { actual, scenario: variants[1] }),
    project(row, rates, cycle, price, shocks[2]![1], 1, { actual, scenario: variants[2] }),
  ];

  const base = cases[1];
  const years = base.years;
  const labels = years.map((y) => `FY${y.year}E`);

  const products: string[][] = [["产品 / 基年占比", ...labels]];
  for (let i = 0; i < cycle.products.length; i++) {
    const p = cycle.products[i]!;
    products.push([`${p.name} · ${pct(p.share)}`, ...years.map((y) => fmt(y.segments[i]))]);
    for (const [label, path] of [
      ["销量同比", p.volume],
      ["浮动ASP同比", p.asp],
      ["锁价比例", p.locked],
      ["单位现金成本同比", p.cost],
    ] as const) {
      products.push([label, ...path.map((v) => pct(v))]);
    }
  }
  for (const [label, path] of [
    ["现金期间费用", cycle.opex],
    ["维持性投入", cycle.maintenance],
    ["扩产投入", cycle.expansion],
    ["回购上限", cycle.buyback],
  ] as const) {
    products.push([label, ...path.map((v) => fmt(v))]);
  }

  const forecastRows: string[][] = [["中性情景", ...labels]];
  const forecastSpec: readonly (readonly [string, keyof CycleYearProjection])[] = [
    ["收入", "revenue"],
    ["毛利率", "gross"],
    ["营业利润率", "margin"],
    ["净利近似", "profit"],
    ["EPS近似", "eps"],
    ["折旧", "da"],
    ["资本开支", "capex"],
    ["ΔNWC", "delta"],
    ...(cycle.outlook
      ? ([] as const)
      : ([
          ["FCFF", "fcff"],
          ["FCFF现值", "pv"],
        ] as const)),
    ["净回购", "buy"],
    ["期末股数（百万）", "shares"],
  ];
  for (const [label, key] of forecastSpec) {
    const formatter = key === "gross" || key === "margin" ? pct : fmt;
    forecastRows.push([label, ...years.map((y) => formatter(y[key] as number))]);
  }

  const gaps = buildConsensusGaps(years, currency, consensus);

  if (cycle.outlook) {
    const bal = actual
      ? {
          year: actual.year,
          cash: actual.cash,
          debt: actual.debt,
          da: actual.da,
          capex: actual.capex,
          delta_nwc: actual.delta_nwc,
        }
      : {
          year: row.year,
          cash: row.cash as number,
          debt: row.debt as number,
          da: row.da as number,
          capex: row.capex as number,
          delta_nwc: (row.delta_nwc ?? 0) as number,
        };
    return presentModernOutlookCycle(
      cycle,
      rates,
      cases,
      price,
      currency,
      bal,
      actual,
      forecastRows,
      products,
      gaps,
    );
  }

  return presentLegacyCycle(
    row,
    cycle,
    rates,
    shocks,
    cases,
    price,
    currency,
    forecastRows,
    products,
    gaps,
  );
}
