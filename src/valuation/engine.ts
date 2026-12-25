/**
 * Valuation engine orchestrator: financial statements -> historical tables,
 * TTM DCF, relative multiples, or product-cycle DCF, with structured metrics
 * and numeric recomputation equivalence.
 */

import type { ValuationMethod } from "../shared/constants.js";
import {
  type ConsensusSnapshot,
  CycleModelSchema,
  type CycleOutput,
  FilingSchema,
  type FinancialRow,
  type FinancialSnapshot,
  type MarketPrices,
  type PeersSnapshot,
  type ProfileSnapshot,
  type TableBlock,
  type ValuationMetrics,
  type ValuationOutput,
} from "../shared/contracts.js";
import {
  anchor,
  buildActualsTable,
  type CycleAnchor,
  type DiscountRates,
  disclosed,
  runCycle,
} from "./cycle.js";
import { runDcf, ttmBase } from "./dcf.js";
import {
  classifyMethod,
  consecutiveQuarters,
  daysBetween,
  dcfIssue,
  diff,
  eligibleQuarters,
  extractStatements,
  fmt,
  type IsoDate,
  type NormalizedFinancialRow,
  parseIsoDate,
  pct,
  ratio,
  toNumber,
} from "./format.js";
import {
  type ForwardMethodKey,
  forwardRelativeInputs,
  relativeInputs,
  runForwardMultiple,
  runRelative,
} from "./relative.js";

// ---------------------------------------------------------------------------
// Historical & Market-Multiple Table Presenters
// ---------------------------------------------------------------------------

function buildTrailingPeTable(
  quarters: readonly FinancialRow[] | undefined,
  quote: IsoDate,
  price: number,
  currency: string,
): TableBlock | null {
  if (!Array.isArray(quarters)) return null;
  const recent = quarters
    .filter((q) => q && typeof q === "object" && typeof q.year === "string" && q.year <= quote.iso)
    .slice(-12);

  const rows: string[][] = [["四季截至", "摊薄 EPS 合计", `固定收盘价（${currency}）`, "市盈率"]];
  for (let end = 4; end <= recent.length; end++) {
    const window = recent.slice(end - 4, end);
    if (window.some((q) => toNumber(q.eps) === null) || !consecutiveQuarters(window)) {
      continue;
    }
    let eps = 0;
    for (const q of window) eps += q.eps as number;
    rows.push([window[window.length - 1]!.year, fmt(eps), fmt(price), fmt(ratio(price, eps))]);
  }

  if (rows.length <= 1 || recent.length === 0) return null;
  const latestYear = recent[recent.length - 1]!.year;
  const latestDate = parseIsoDate(latestYear);
  if (
    rows[rows.length - 1]![0] === latestYear &&
    latestDate &&
    daysBetween(quote, latestDate) <= 135
  ) {
    return {
      slot: "trailing_pe",
      title: "滚动盈利对市盈率的影响",
      rows,
      note:
        `均按 ${quote.iso} 收盘价计算，只比较盈利更新的影响，不代表历史成交倍数。` +
        `共纳入可用连续四季滚动窗口 ${rows.length - 1} 期（受数据源历史季报覆盖期限制）；单季摊薄 EPS 加总可能与年报不同。`,
    };
  }
  return null;
}

function buildHistoryTables(
  rows: readonly NormalizedFinancialRow[],
  currency: string,
): TableBlock[] {
  const profits: string[][] = [
    ["财年末", "收入", "同比", "EBIT", "营业利润率", "净利润", "同比", "净利率"],
  ];
  const flows: string[][] = [
    ["财年末", "经营现金流", "经营现金流/净利", "资本开支", "自由现金流", "折旧摊销", "ΔNWC"],
  ];
  const balance: string[][] = [["财年末", "现金", "债务", "净负债", "股数（百万）"]];

  let prev: NormalizedFinancialRow | null = null;
  for (const row of rows) {
    const year = row.year;
    const rev = row.revenue;
    const ni = row.net_income;
    const end = parseIsoDate(year);
    const prior = prev ? parseIsoDate(prev.year) : null;
    if (!(end && prior && daysBetween(end, prior) >= 350 && daysBetween(end, prior) <= 380)) {
      prev = null;
    }

    profits.push([
      year,
      fmt(rev),
      pct(diff(ratio(rev, prev?.revenue), 1)),
      fmt(row.ebit),
      pct(ratio(row.ebit, rev)),
      fmt(ni),
      pct(diff(ratio(ni, prev?.net_income), 1)),
      pct(ratio(ni, rev)),
    ]);
    flows.push([
      year,
      fmt(row.ocf),
      pct(ratio(row.ocf, ni)),
      fmt(row.capex),
      fmt(diff(row.ocf, row.capex)),
      fmt(row.da),
      fmt(row.delta_nwc),
    ]);
    balance.push([
      year,
      fmt(row.cash),
      fmt(row.debt),
      fmt(diff(row.debt, row.cash)),
      fmt(row.shares),
    ]);
    prev = row;
  }

  return [
    { slot: "history_profit", title: `历史盈利能力（百万 ${currency}）`, rows: profits },
    { slot: "history_cashflow", title: `现金流质量（百万 ${currency}）`, rows: flows },
    { slot: "history_balance", title: `负债与股本（百万 ${currency}）`, rows: balance },
  ];
}

function buildLatestQuarterLine(
  quarters: readonly FinancialRow[] | undefined,
  quote: IsoDate | null,
  currency: string,
): string | null {
  const eligible = eligibleQuarters(quarters, quote);
  if (eligible.length === 0) return null;
  const latest = eligible[eligible.length - 1]!;
  const rev = toNumber(latest.revenue);
  const ni = toNumber(latest.net_income);
  const eps = toNumber(latest.eps);
  if (rev === null && ni === null && eps === null) return null;

  const parts: string[] = [];
  if (rev !== null) parts.push(`收入 ${fmt(rev)}`);
  if (ni !== null) parts.push(`净利润 ${fmt(ni)}`);
  let metric = parts.join("，");
  if (metric) metric += `（百万 ${currency}）`;
  if (eps !== null) {
    metric += `${metric ? "，" : ""}摊薄 EPS ${fmt(eps)} ${currency}`;
  }
  return `最新单季（截至 ${latest.year}）：${metric}。`;
}

// ---------------------------------------------------------------------------
// Main Valuation Orchestrator
// ---------------------------------------------------------------------------

/** Run the complete valuation pipeline for a company and return structured tables, notes, and numeric metrics. */
export function calculate(
  profile: Partial<ProfileSnapshot> | Record<string, unknown>,
  financials: Partial<FinancialSnapshot> | Record<string, unknown>,
  prices: Partial<MarketPrices> | Record<string, unknown> | null | undefined,
  assumptions: Record<string, unknown> | null | undefined,
  consensus?: Partial<ConsensusSnapshot> | Record<string, unknown> | null,
  peers?: Partial<PeersSnapshot> | Record<string, unknown> | null,
  selected?: ValuationMethod | string | null,
): ValuationOutput {
  const [reportedCurrency, statements] = extractStatements(financials);
  const currency = reportedCurrency ?? "币种未知";

  const rows: NormalizedFinancialRow[] = statements.map((r) => {
    const minority = toNumber(r.minority_interest);
    return {
      year: String(r.year || "—"),
      revenue: toNumber(r.revenue),
      net_income: toNumber(r.net_income),
      ebit: toNumber(r.ebit),
      da: toNumber(r.da),
      capex: toNumber(r.capex),
      ocf: toNumber(r.ocf),
      cash: toNumber(r.cash),
      debt: toNumber(r.debt),
      shares: toNumber(r.shares),
      delta_nwc: toNumber(r.delta_nwc),
      ...(minority !== null && minority > 0 ? { minority_interest: minority } : {}),
    };
  });

  if (rows.length === 0) {
    return {
      summary: "无年度财报。",
      tables: [],
      notes: "不插补财务数据。",
      warning: "缺少历史财报，无法估值。",
      metrics: { framework: "incomplete" },
    };
  }

  const tables = buildHistoryTables(rows, currency);
  const row = rows[rows.length - 1]!;
  const safePrices: Record<string, unknown> =
    prices && typeof prices === "object" && !Array.isArray(prices)
      ? (prices as Record<string, unknown>)
      : {};
  let price = toNumber(safePrices.price);
  const end = parseIsoDate(row.year);
  const quote = parseIsoDate(safePrices.date);

  const quarters: FinancialRow[] = Array.isArray((financials as Record<string, unknown>)?.quarters)
    ? ((financials as Record<string, unknown>).quarters as FinancialRow[])
    : [];

  let summary: string[] = [];
  const qLine = buildLatestQuarterLine(quarters, quote, currency);
  if (qLine) summary.push(qLine);
  summary.push(
    `最近年报（${row.year} 财年末）：收入 ${fmt(row.revenue)}，净利润 ${fmt(row.net_income)}（百万 ${currency}）。`,
  );

  const notes: string[] = [
    "【财务口径】历史自由现金流=经营现金流−资本开支；净负债=债务−现金。— 表示缺失或不适用，非正基数不计算比率。",
  ];
  if (selected === undefined || selected === null) {
    notes.push("【同业口径】仅计算本公司倍数，不含同业比较。");
  }

  const warnings: string[] = [];
  let cycleOutput: CycleOutput | undefined;
  let dcfLatestQ: FinancialRow | undefined;
  let asOf = row.year;
  const metrics: ValuationMetrics = {};

  if (!reportedCurrency || !end) {
    metrics.framework = "incomplete";
    warnings.push("财报币种或期末日期不明，不能可靠估值。");
  } else {
    if (
      currency !== safePrices.currency ||
      price === null ||
      price <= 0 ||
      !quote ||
      quote.epochDays < end.epochDays
    ) {
      price = null;
      warnings.push("行情缺失、日期无效或币种不一致，未比较现价或反推增长。");
    } else {
      summary.push(`${quote.iso} 收盘价 ${fmt(price)} ${currency}。`);
      if (daysBetween(quote, end) > 550) {
        warnings.push("最新财报期末距行情日超过 550 天，估值基数可能过时。");
      }
      const trailing = buildTrailingPeTable(quarters, quote, price, currency);
      if (trailing) tables.push(trailing);

      if (row.shares !== null && row.shares > 0) {
        const cap = price * row.shares;
        tables.push({
          slot: "current_multiples",
          title: "现价倍数（最新财年，非滚动口径）",
          rows: [
            ["行情日", `股价（${currency}）`, `估算市值（百万 ${currency}）`, "市盈率", "市销率"],
            [
              quote.iso,
              fmt(price),
              fmt(cap),
              fmt(ratio(cap, row.net_income)),
              fmt(ratio(cap, row.revenue)),
            ],
          ],
        });
        notes.push(
          "【市值口径】估算市值=行情日股价×财报股数，未调整其后股本变动；市盈率与市销率分别除以全年净利和收入。",
        );
      }
    }

    const rawLatest = statements[statements.length - 1]!;
    const method = classifyMethod(profile, rawLatest);
    metrics.framework = method;

    if (
      method === "property" &&
      (selected === undefined || selected === null || selected === "none")
    ) {
      warnings.push("该行业的融资或折旧口径不宜套用一般企业 FCFF，未做 DCF。");
    } else if (method === "financial") {
      notes.push("【行业口径】金融业务的融资口径不宜套用一般企业 FCFF，未做 DCF。");
      const equity = toNumber(rawLatest.common_equity);
      const book = ratio(equity, row.shares);
      if (book === null || book <= 0) {
        warnings.push("普通股权益或股数缺失或非正，未计算市净率。");
      } else {
        metrics.book_per_share = book;
        let pbLine = `期末每股普通股净资产 ${fmt(book)} ${currency}。`;
        if (price !== null && price > 0) {
          const pb = price / book;
          metrics.pb_ratio = pb;
          pbLine += `现价对应市净率 ${fmt(pb)} 倍。`;
        }
        summary.push(pbLine);
        notes.push(
          `【净资产口径】期末普通股权益 ${fmt(equity)} 百万 ${currency}÷同期普通股股数=每股普通股净资产，不含期后资本变动。`,
        );
      }
    } else if (method === "turnaround") {
      notes.push("【行业口径】基年 EBIT 非正，固定利润率无法模拟扭亏，未做 DCF。");
      const burn = diff(row.capex, row.ocf);
      if (burn === null || row.cash === null || row.cash < 0) {
        warnings.push("经营现金流、资本开支或现金数据不足，未估算现金覆盖期。");
      } else if (burn <= 0) {
        summary.push("基年自由现金流非负，无法据此推算现金耗尽时间。");
      } else {
        const months = (row.cash * 12) / burn;
        metrics.cash_runway_months = months;
        summary.push(
          `基年现金净消耗 ${fmt(burn)} 百万 ${currency}，期末现金按此速度可覆盖 ${fmt(months)} 个月。`,
        );
        notes.push(
          "【现金消耗口径】现金净消耗=年度资本开支−经营现金流。静态覆盖月数不考虑后续融资、到期还债和支出变化，不代表实际资金耗尽日期。",
        );
      }
    }

    if (selected === "none") {
      metrics.method = "none";
      summary.push("缺少适用且可复核的估值依据，暂不给出每股估值。");
    } else if (selected === "forward_pe" || selected === "forward_ev_sales") {
      metrics.method = selected;
      const fwd = runForwardMultiple(
        selected as ForwardMethodKey,
        forwardRelativeInputs(profile, financials, safePrices, consensus ?? {}, peers ?? {}),
        assumptions,
        price,
        currency,
        tables,
        summary,
        notes,
        warnings,
      );
      if (fwd) {
        asOf = fwd.asOf;
        metrics.fair_value = fwd.fairValue;
        metrics.target_multiple = fwd.targetMultiple;
        metrics.peer_multiple = fwd.peerMultiple;
        metrics.forward_metric = fwd.forwardMetric;
        metrics.metric_year = fwd.metricYear;
      }
    } else if (
      selected !== undefined &&
      selected !== null &&
      selected !== "dcf" &&
      selected !== "cycle"
    ) {
      metrics.method = selected as ValuationMethod;
      const rel = runRelative(
        selected,
        relativeInputs(profile, financials, safePrices, peers ?? {}),
        price,
        currency,
        tables,
        summary,
        warnings,
      );
      if (rel) {
        asOf = rel.asOf;
        metrics.fair_value = rel.fairValue;
        metrics.peer_multiple = rel.peerMultiple;
      }
    } else if (method === "incomplete") {
      warnings.push(dcfIssue(rawLatest) ?? "行业信息无效，无法选择估值方法。");
    } else if (method !== "dcf") {
      // Older financial, property, and turnaround reports have no DCF model.
    } else if (!assumptions || typeof assumptions !== "object" || Array.isArray(assumptions)) {
      warnings.push("缺少折现模型假设，未做 DCF。");
    } else if (selected && (selected === "cycle") !== "cycle" in assumptions) {
      warnings.push("所选方法与折现参数不一致，暂停估值。");
    } else if ("cycle" in assumptions) {
      metrics.method = "cycle";
      summary = ["周期模型依据不足，不给出估值或仓位上限。"];
      let cycleSucceeded = false;

      if (assumptions.cycle !== null && assumptions.cycle !== undefined) {
        let issue = "周期参数或股本路径无效。";
        try {
          const waccVal = toNumber(assumptions.wacc);
          const tgVal = toNumber(assumptions.terminal_growth);
          const taxVal = toNumber(assumptions.tax_rate);
          if (waccVal === null || tgVal === null || taxVal === null) {
            throw new Error(issue);
          }
          const rates: DiscountRates = {
            wacc: waccVal,
            terminal_growth: tgVal,
            tax_rate: taxVal,
          };
          const c = CycleModelSchema.parse(assumptions.cycle);
          let actual: CycleAnchor | null = null;
          let mergedQuarters: FinancialRow[] = [];

          if (c.outlook) {
            mergedQuarters = disclosed(quarters, c.filings);
            actual = anchor(row, mergedQuarters, quote ? quote.iso : null);
            if (
              actual === null &&
              (mergedQuarters.some((q) => q.year > row.year) ||
                (quote !== null && daysBetween(quote, end) > 135))
            ) {
              issue = "季报不完整，无法可靠分离已实现现金流，暂停给出估值。";
              throw new Error(issue);
            }
          }

          const outcome = runCycle(row, currency, price, rates, consensus, c, actual);
          if (actual) {
            const rowsUsed = mergedQuarters.filter(
              (q) => q.year > row.year && q.year <= actual!.year,
            );
            outcome.output.actuals = buildActualsTable(rowsUsed, currency);
            outcome.output.latest_quarter = rowsUsed[rowsUsed.length - 1];
            asOf = actual.year;
          }

          cycleOutput = outcome.output;
          summary = [outcome.summary];
          notes.push(outcome.notes);
          metrics.fair_value = outcome.fairValue;
          if (outcome.target6m !== null) metrics.target_6m = outcome.target6m;
          if (outcome.target12m !== null) metrics.target_12m = outcome.target12m;
          if (outcome.buyLimit !== null) metrics.buy_limit = outcome.buyLimit;

          if (!cycleOutput.as_of && cycleOutput.scenarios.slice(1).some((r) => r[4] === "—")) {
            warnings.push("部分情景稳态现金流非正，无法量化完整下行风险，不据此定仓。");
          }
          cycleSucceeded = true;
        } catch {
          cycleOutput = undefined;
          warnings.push(issue);
        }
      }

      if (!cycleSucceeded) {
        warnings.push("缺少可复核的分产品路径，未以固定增速模型替代。");
      }
    } else {
      metrics.method = "dcf";
      let qRows = quarters;
      const rawFilings = assumptions.filings;
      if (Array.isArray(rawFilings) && rawFilings.length > 0) {
        try {
          const parsedFilings = rawFilings.map((x) => FilingSchema.parse(x));
          qRows = disclosed(qRows, parsedFilings).sort((a, b) =>
            a.year < b.year ? -1 : a.year > b.year ? 1 : 0,
          );
          if (qRows.length > 0 && qRows[qRows.length - 1]!.source) {
            dcfLatestQ = qRows[qRows.length - 1];
          }
        } catch {
          warnings.push("补充季报字段未通过一致性校验，沿用原始数据源季报。");
        }
      }

      const hasCapexNorm = toNumber(assumptions.target_capex_pct) !== null;
      const hasMarginNorm = toNumber(assumptions.target_ebitda_margin) !== null;
      const [ttmRow, ttmNote] = ttmBase(row, qRows, quote, {
        allowHighCapex: hasCapexNorm,
        allowNegativeEbit: hasMarginNorm,
      });
      if (ttmNote) {
        notes.push(`【估值基期】${ttmNote}`);
      }

      const dcfOutcome = runDcf(
        tables,
        summary,
        notes,
        warnings,
        ttmRow ?? row,
        currency,
        price,
        assumptions,
        ttmRow ? row : null,
      );
      if (dcfOutcome) {
        asOf = dcfOutcome.asOf;
        metrics.fair_value = dcfOutcome.fairValue;
        metrics.implied_growth = dcfOutcome.impliedGrowth;
        metrics.is_ttm = dcfOutcome.isTtm;
      }
    }
  }

  const result: ValuationOutput = {
    summary: summary.join("\n"),
    as_of: asOf,
    tables,
    notes: notes.join("\n"),
    metrics,
  };
  if (cycleOutput !== undefined) {
    result.cycle = cycleOutput;
  }
  if (dcfLatestQ !== undefined) {
    result.latest_quarter = dcfLatestQ;
  }
  if (warnings.length > 0) {
    result.warning = warnings.join("");
  }
  return result;
}

// ---------------------------------------------------------------------------
// Numeric Recomputation Verification (no brittle Chinese string equality)
// ---------------------------------------------------------------------------

function numClose(
  a: number | null | undefined,
  b: number | null | undefined,
  tol: number,
): boolean {
  if (a === undefined || a === null) return b === undefined || b === null;
  if (b === undefined || b === null) return false;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
}

const NUMERIC_CELL_RE = /^([+-]?\d[\d,]*(?:\.\d+)?)(%| 倍)?$/;

function parseNumericCell(cell: string): { value: number; suffix: string } | null {
  const m = NUMERIC_CELL_RE.exec(cell.trim());
  if (!m) return null;
  const num = Number(m[1]!.replace(/,/g, ""));
  if (!Number.isFinite(num)) return null;
  return { value: num, suffix: m[2] ?? "" };
}

function tableNumbersEqual(a: TableBlock, b: TableBlock, cellTol: number): boolean {
  if (a.slot && b.slot && a.slot !== b.slot) return false;
  if (a.rows.length !== b.rows.length) return false;
  for (let r = 0; r < a.rows.length; r++) {
    const rowA = a.rows[r]!;
    const rowB = b.rows[r]!;
    if (rowA.length !== rowB.length) return false;
    for (let c = 0; c < rowA.length; c++) {
      const cellA = rowA[c]!;
      const cellB = rowB[c]!;
      if (cellA === cellB) continue;
      const numA = parseNumericCell(cellA);
      const numB = parseNumericCell(cellB);
      if (numA && numB && numA.suffix === numB.suffix) {
        if (Math.abs(numA.value - numB.value) > cellTol) return false;
      } else {
        // Dates or missing dashes must still match if one is numeric and the other is not
        if (numA || numB || cellA === "—" || cellB === "—") return false;
      }
    }
  }
  return true;
}

/**
 * Compare two `ValuationOutput` objects numerically with tolerance instead of
 * brittle Chinese prose string comparison.
 */
export function valuationNumbersEqual(a: ValuationOutput, b: ValuationOutput, tol = 1e-4): boolean {
  if ((a.as_of ?? null) !== (b.as_of ?? null)) return false;
  if (Boolean(a.cycle) !== Boolean(b.cycle)) return false;
  if (Boolean(a.warning) !== Boolean(b.warning)) return false;

  // Compare structured numeric metrics when both outputs provide them.
  if (a.metrics && b.metrics) {
    if ((a.metrics.method ?? null) !== (b.metrics.method ?? null)) return false;
    if ((a.metrics.framework ?? null) !== (b.metrics.framework ?? null)) return false;
    if ((a.metrics.is_ttm ?? false) !== (b.metrics.is_ttm ?? false)) return false;
    const metricKeys = [
      "fair_value",
      "implied_growth",
      "target_6m",
      "target_12m",
      "buy_limit",
      "peer_multiple",
      "target_multiple",
      "forward_metric",
      "metric_year",
      "book_per_share",
      "pb_ratio",
      "cash_runway_months",
    ] as const;
    for (const k of metricKeys) {
      if (!numClose(a.metrics[k], b.metrics[k], tol)) return false;
    }
  }

  // Compare top-level tables numerically (formatted cells have 2 decimal places -> 0.015 tol).
  const cellTol = Math.max(tol, 0.015);
  if (a.tables.length !== b.tables.length) return false;
  for (let i = 0; i < a.tables.length; i++) {
    if (!tableNumbersEqual(a.tables[i]!, b.tables[i]!, cellTol)) return false;
  }

  // Compare cycle block numerically when present.
  if (a.cycle && b.cycle) {
    if ((a.cycle.as_of ?? null) !== (b.cycle.as_of ?? null)) return false;
    if (!numClose(a.cycle.limit, b.cycle.limit, cellTol)) return false;
    if (a.cycle.tables.length !== b.cycle.tables.length) return false;
    for (let i = 0; i < a.cycle.tables.length; i++) {
      if (!tableNumbersEqual(a.cycle.tables[i]!, b.cycle.tables[i]!, cellTol)) return false;
    }
    if (
      !tableNumbersEqual(
        { title: "scenarios", rows: a.cycle.scenarios },
        { title: "scenarios", rows: b.cycle.scenarios },
        cellTol,
      )
    ) {
      return false;
    }
  }

  return true;
}
