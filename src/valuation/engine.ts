/**
 * Valuation engine orchestrator: financial statements -> historical tables,
 * TTM DCF, relative multiples, or product-cycle DCF, with structured metrics
 * and numeric recomputation equivalence.
 */

import type { ValuationMethod } from "../shared/constants.js";
import {
  type ConsensusEstimate,
  type ConsensusSnapshot,
  CycleModelSchema,
  type CycleOutput,
  DCFInputsSchema,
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
import { runDcf, solveForImpliedGrowth, ttmBase } from "./dcf.js";
import {
  consecutiveQuarters,
  daysBetween,
  dcfIssue,
  diff,
  eligibleQuarters,
  extractStatements,
  fmt,
  framework,
  type IsoDate,
  latestQuarterlyTtm,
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
  operatingIncomes?: readonly (number | null)[],
): TableBlock[] {
  const useOpInc =
    Array.isArray(operatingIncomes) &&
    operatingIncomes.length === rows.length &&
    operatingIncomes.every((v) => v !== null);
  const profits: string[][] = [
    [
      "财年末",
      "收入",
      "同比",
      useOpInc ? "营业利润（GAAP）" : "EBIT",
      useOpInc ? "GAAP 营业利润率" : "营业利润率",
      "净利润",
      "同比",
      "净利率",
    ],
  ];
  const flows: string[][] = [
    ["财年末", "经营现金流", "经营现金流/净利", "资本开支", "自由现金流", "折旧摊销", "ΔNWC"],
  ];
  const balance: string[][] = [["财年末", "现金", "债务", "净负债", "股数（百万）"]];

  let prev: NormalizedFinancialRow | null = null;
  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx]!;
    const year = row.year;
    const rev = row.revenue;
    const ni = row.net_income;
    const opProfit = useOpInc ? operatingIncomes![idx]! : row.ebit;
    const end = parseIsoDate(year);
    const prior = prev ? parseIsoDate(prev.year) : null;
    if (!(end && prior && daysBetween(end, prior) >= 350 && daysBetween(end, prior) <= 380)) {
      prev = null;
    }

    profits.push([
      year,
      fmt(rev),
      pct(diff(ratio(rev, prev?.revenue), 1)),
      fmt(opProfit),
      pct(ratio(opProfit, rev)),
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

function buildForwardCrossCheckTable(
  row: NormalizedFinancialRow,
  quarters: readonly FinancialRow[],
  quote: IsoDate | null,
  price: number,
  currency: string,
  consensus: Partial<ConsensusSnapshot> | Record<string, unknown> | null | undefined,
  fwdTargetMultiple: number,
  fwdMetricYear: number,
  fwdMethod: ForwardMethodKey,
): TableBlock | null {
  const [ttm] = ttmBase(row, quarters, quote, { allowHighCapex: true, allowNegativeEbit: true });
  const base = ttm ?? row;
  const baseLabel = ttm ? `滚动四季（截至 ${ttm.year} TTM）` : `最新财年（${row.year}）`;

  const shares = toNumber(base.shares);
  if (shares === null || shares <= 0) return null;
  const mktCap = price * shares;
  const cash = toNumber(base.cash);
  const debt = toNumber(base.debt);
  const minority = toNumber(base.minority_interest) ?? 0;
  const netDebt = cash !== null && debt !== null ? debt - cash : null;
  const ev = netDebt !== null ? mktCap + netDebt + minority : null;

  const checkRows: string[][] = [["交叉验证维度", "测算值", "口径与说明"]];

  checkRows.push([
    `现价估算市值（百万 ${currency}）`,
    fmt(mktCap),
    `${baseLabel}股数 ${fmt(shares)} 百万股 × 现价 ${fmt(price)} ${currency}`,
  ]);

  const rev = toNumber(base.revenue);
  const ebit = toNumber(base.ebit);
  const da = toNumber(base.da);
  if (ev !== null && ebit !== null && da !== null && ebit + da > 0) {
    checkRows.push([
      "EV / EBITDA",
      `${fmt(ev / (ebit + da))} 倍`,
      `${baseLabel} EBITDA ${fmt(ebit + da)} 百万 ${currency}`,
    ]);
  }
  if (ev !== null && rev !== null && rev > 0) {
    checkRows.push([
      "EV / 销售额",
      `${fmt(ev / rev)} 倍`,
      `${baseLabel} 收入 ${fmt(rev)} 百万 ${currency}`,
    ]);
  }

  const ocf = toNumber(base.ocf);
  const capex = toNumber(base.capex);
  if (ocf !== null && capex !== null) {
    const fcf = ocf - capex;
    checkRows.push([
      "自由现金流收益率（FCF Yield）",
      pct(fcf / mktCap),
      `${baseLabel} FCF ${fmt(fcf)} 百万 ${currency} ÷ 估算市值`,
    ]);
  }

  // PEG cross-check using multi-year consensus estimates when 2+ years with positive EPS exist
  const rawEstimates =
    consensus &&
    typeof consensus === "object" &&
    Array.isArray((consensus as Record<string, unknown>).estimates)
      ? ((consensus as Record<string, unknown>).estimates as ConsensusEstimate[])
      : [];
  const sameCcyEps = rawEstimates
    .filter((e) => e && e.currency === currency && typeof e.eps === "number" && e.eps > 0)
    .sort((a, b) => a.year - b.year);
  if (fwdMethod === "forward_pe" && sameCcyEps.length >= 2) {
    const e0 = sameCcyEps[0]!;
    const e1 = sameCcyEps[sameCcyEps.length - 1]!;
    const span = e1.year - e0.year;
    if (span >= 1 && e1.eps! > e0.eps!) {
      const cagr = (e1.eps! / e0.eps!) ** (1 / span) - 1;
      if (cagr > 0.01) {
        const peg = fwdTargetMultiple / (cagr * 100);
        checkRows.push([
          `目标倍数隐含 PEG（FY${fwdMetricYear}）`,
          fmt(peg),
          `目标 ${fmt(fwdTargetMultiple)} 倍 ÷ 共识 FY${e0.year}–FY${e1.year} EPS 复合增速 ${pct(cagr)}`,
        ]);
      }
    }
  }

  // Independent Reverse-DCF sanity check (benchmark WACC=10%, g=3%, tax=15%)
  if (
    rev !== null &&
    rev > 0 &&
    ebit !== null &&
    da !== null &&
    capex !== null &&
    netDebt !== null &&
    ebit + da > 0
  ) {
    const parsedDcf = DCFInputsSchema.safeParse({
      revenue_base: rev,
      ebitda_margin: (ebit + da) / rev,
      da_pct_revenue: da / rev,
      capex_pct_revenue: capex / rev,
      nwc_pct_revenue: Math.min(0.5, Math.max(-0.2, (toNumber(base.delta_nwc) ?? 0) / rev)),
      tax_rate: 0.15,
      net_debt: netDebt,
      ...(minority > 0 ? { minority_interest: minority } : {}),
      shares_outstanding: shares,
    });
    if (parsedDcf.success) {
      const revDcf = solveForImpliedGrowth(parsedDcf.data, price, 0.1, 0.03);
      if (revDcf) {
        checkRows.push([
          "反向 DCF 隐含 5 年收入年增（参考）",
          pct(revDcf[0]),
          `按 ${baseLabel} 利润率/资本强度，WACC 10%、g 3%、税率 15% 反推现价所需增速`,
        ]);
      }
    }
  }

  if (checkRows.length <= 2) return null;
  return {
    slot: "forward_crosscheck",
    title: "多维度交叉验证（EV/EBITDA、FCF收益率、PEG与反向DCF参考）",
    rows: checkRows,
    narrative: true,
    note: "交叉验证用于检验远期目标倍数是否脱离现金流与隐含增长现实，不替代主估值方法。",
  };
}

function appendAccountingAndCapitalNotes(
  statements: readonly Record<string, unknown>[],
  quarters: readonly FinancialRow[],
  ttm: FinancialRow | null,
  currency: string,
  notes: string[],
): void {
  // 1. Reconcile GAAP Operating Income vs vendor EBIT whenever both exist and diverge materially
  const latestQ =
    quarters.length > 0 ? (quarters[quarters.length - 1] as Record<string, unknown>) : null;
  const latestA = statements.length > 0 ? statements[statements.length - 1]! : null;
  const checkDivergence = (label: string, r: Record<string, unknown> | null): string | null => {
    if (!r) return null;
    const op = toNumber(r.operating_income);
    const eb = toNumber(r.ebit);
    if (op === null || eb === null) return null;
    const gap = op - eb;
    if (Math.abs(gap) <= 0.02 * Math.max(Math.abs(op), Math.abs(eb), 1)) return null;
    return `${label}（${String(r.year ?? "")}）GAAP 营业利润 ${fmt(op)} 与数据商 EBIT ${fmt(eb)} 百万 ${currency} 相差 ${fmt(gap)}（数据商 EBIT 含非经营损益/公允价值变动等，经营趋势须以 GAAP 营业利润为准）`;
  };
  const divParts = [
    checkDivergence("最新单季", latestQ),
    checkDivergence("最新年报", latestA),
  ].filter((x): x is string => Boolean(x));
  if (divParts.length > 0) {
    notes.push(`利润口径差异：${divParts.join("；")}。`);
  }

  // 2. Capital return reference (ROE / DuPont 3-factor / pre-tax ROIC / working capital days)
  // Prefer complete post-annual TTM flows paired with latest quarterly balance sheet over stale annuals.
  const ttmObj = ttm ? (ttm as Record<string, unknown>) : null;
  const hasTtmCapital =
    ttmObj !== null &&
    (toNumber(ttmObj.operating_income) !== null || toNumber(ttmObj.ebit) !== null) &&
    toNumber(ttmObj.net_income) !== null &&
    (toNumber(ttmObj.common_equity) ?? 0) > 0;
  const capSource = hasTtmCapital ? ttmObj : latestA;
  const capLabel = hasTtmCapital
    ? `滚动四季（截至 ${String(ttmObj!.year ?? "")} TTM）`
    : `最新财年（${String(latestA?.year ?? "")}）`;

  if (capSource) {
    const op =
      toNumber(capSource.operating_income) ?? (hasTtmCapital ? toNumber(capSource.ebit) : null);
    const ni = toNumber(capSource.net_income);
    const rev = toNumber(capSource.revenue);
    const eq = toNumber(capSource.common_equity);
    const assets = toNumber(capSource.total_assets);
    const debt = toNumber(capSource.debt);
    const cash = toNumber(capSource.cash);
    if (op !== null && ni !== null && eq !== null && eq > 0) {
      const roe = ni / eq;
      const parts = [`${capLabel}期末 ROE ${pct(roe)}`];
      if (assets !== null && assets > 0 && rev !== null && rev > 0) {
        const netMargin = ni / rev;
        const assetTurnover = rev / assets;
        const equityMultiplier = assets / eq;
        parts.push(
          `杜邦拆解（期末总资产 ${fmt(assets)} 百万 ${currency}）：净利率 ${pct(netMargin)} × 总资产周转率 ${fmt(assetTurnover)} 次 × 权益乘数 ${fmt(equityMultiplier)} 倍`,
        );
      }
      if (debt !== null && cash !== null) {
        const investedCapital = eq + debt - cash;
        if (investedCapital > 0) {
          parts.push(`近似税前 ROIC（GAAP营业利润÷投入资本）${pct(op / investedCapital)}`);
        }
      }
      notes.push(
        `资本回报参考：${parts.join("，")}（基于期末资产负债表静态口径，须结合增量资本回报与资本成本对照）。`,
      );
    }
  }

  const hasTtmWc =
    ttmObj !== null &&
    (toNumber(ttmObj.revenue) ?? 0) > 0 &&
    (toNumber(ttmObj.receivables) !== null || toNumber(ttmObj.payables) !== null);
  const wcSource = hasTtmWc ? ttmObj : latestA;
  const wcLabel = hasTtmWc
    ? `滚动四季（截至 ${String(ttmObj!.year ?? "")} TTM）`
    : `最新财年（${String(latestA?.year ?? "")}）`;

  if (wcSource) {
    const rev = toNumber(wcSource.revenue);
    const rec = toNumber(wcSource.receivables);
    const inv = toNumber(wcSource.inventory);
    const pay = toNumber(wcSource.payables);
    const gp = toNumber(wcSource.gross_profit);
    const cogs = rev !== null && gp !== null && rev > gp ? rev - gp : null;
    const wcParts: string[] = [];
    if (rec !== null && rec >= 0 && rev !== null && rev > 0) {
      wcParts.push(`DSO ${((rec / rev) * 365).toFixed(1)} 天`);
    }
    if (inv !== null && inv >= 0 && cogs !== null && cogs > 0) {
      wcParts.push(`DIO ${((inv / cogs) * 365).toFixed(1)} 天`);
    }
    if (pay !== null && pay >= 0 && cogs !== null && cogs > 0) {
      wcParts.push(`DPO ${((pay / cogs) * 365).toFixed(1)} 天`);
    }
    if (wcParts.length > 0 && (rec !== null || pay !== null)) {
      notes.push(
        `营运资本基准：${wcLabel}期末静态周转：${wcParts.join("，")}（用于校验预测期营运资本联动假设）。`,
      );
    }
  }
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

  const operatingIncomes = statements.map((r) => toNumber(r.operating_income));
  const tables = buildHistoryTables(rows, currency, operatingIncomes);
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
  const advisories: string[] = [];
  let cycleOutput: CycleOutput | undefined;
  let dcfLatestQ: FinancialRow | undefined;
  let asOf = row.year;
  const metrics: ValuationMetrics = {};

  const qSnapshot = latestQuarterlyTtm(financials, quote);
  const ttmSnapshot = qSnapshot.ttm;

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
      const latestFilingDate = parseIsoDate(qSnapshot.latestQuarter?.year) ?? end;
      if (daysBetween(quote, latestFilingDate) > 550) {
        warnings.push("最新财报期末距行情日超过 550 天，估值基数可能过时。");
      }
      const trailing = buildTrailingPeTable(quarters, quote, price, currency);
      if (trailing) tables.push(trailing);

      const ttmShares = ttmSnapshot ? toNumber(ttmSnapshot.shares) : null;
      const ttmRev = ttmSnapshot ? toNumber(ttmSnapshot.revenue) : null;
      const ttmNi = ttmSnapshot ? toNumber(ttmSnapshot.net_income) : null;
      if (
        ttmSnapshot &&
        ttmShares !== null &&
        ttmShares > 0 &&
        ttmRev !== null &&
        (row.net_income === null || ttmNi !== null)
      ) {
        const cap = price * ttmShares;
        tables.push({
          slot: "current_multiples",
          title: `现价倍数（滚动四季 TTM，截至 ${ttmSnapshot.year}）`,
          rows: [
            ["行情日", `股价（${currency}）`, `估算市值（百万 ${currency}）`, "市盈率", "市销率"],
            [quote.iso, fmt(price), fmt(cap), fmt(ratio(cap, ttmNi)), fmt(ratio(cap, ttmRev))],
          ],
          note: `按截至 ${ttmSnapshot.year} 的滚动四季（TTM）净利润与收入、期末普通股 ${fmt(ttmShares)} 百万股计算（对照最近年报 ${row.year} 收入 ${fmt(row.revenue)} 百万 ${currency}）。`,
        });
        notes.push(
          `【市值口径】估算市值=行情日股价×最新季报期末普通股股数（${ttmSnapshot.year}）；市盈率与市销率优先按滚动四季（TTM）净利和收入计算。`,
        );
      } else if (row.shares !== null && row.shares > 0) {
        const cap = price * row.shares;
        const eligibleQ = eligibleQuarters(quarters, quote);
        const newestQWithShares = [...eligibleQ]
          .reverse()
          .find(
            (q) => toNumber(q.shares) !== null && (q.shares as number) > 0 && q.year > row.year,
          );
        const qShareNote =
          newestQWithShares && Math.abs((newestQWithShares.shares as number) - row.shares) > 0.5
            ? `最新季报（${newestQWithShares.year}）期末普通股 ${fmt(newestQWithShares.shares)} 百万股，对应估算市值 ${fmt(price * (newestQWithShares.shares as number))} 百万 ${currency}；上表按年报期末股数 ${fmt(row.shares)} 百万股计算。`
            : undefined;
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
          ...(qShareNote ? { note: qShareNote } : {}),
        });
        notes.push(
          "【市值口径】估算市值=行情日股价×财报股数，未调整其后股本变动；市盈率与市销率分别除以全年净利和收入。",
        );
      }
    }

    appendAccountingAndCapitalNotes(
      statements,
      eligibleQuarters(quarters, quote),
      ttmSnapshot,
      currency,
      notes,
    );

    const rawLatest = statements[statements.length - 1]!;
    const method = framework(profile, financials, quote);
    metrics.framework = method;

    if (
      method === "property" &&
      (selected === undefined || selected === null || selected === "none")
    ) {
      warnings.push("该行业的融资或折旧口径不宜套用一般企业 FCFF，未做 DCF。");
    } else if (method === "financial") {
      notes.push("【行业口径】金融业务的融资口径不宜套用一般企业 FCFF，未做 DCF。");
      const eqQ = qSnapshot.latestEquityQuarter;
      const equity = eqQ ? toNumber(eqQ.common_equity) : toNumber(rawLatest.common_equity);
      const pbShares = eqQ ? toNumber(eqQ.shares) : row.shares;
      const pbAsOf = eqQ ? eqQ.year : row.year;
      const book = ratio(equity, pbShares);
      if (book === null || book <= 0) {
        warnings.push("普通股权益或股数缺失或非正，未计算市净率。");
      } else {
        if (eqQ) asOf = pbAsOf;
        metrics.book_per_share = book;
        let pbLine = eqQ
          ? `最新季报（${pbAsOf}）每股普通股净资产 ${fmt(book)} ${currency}。`
          : `期末每股普通股净资产 ${fmt(book)} ${currency}。`;
        if (price !== null && price > 0) {
          const pb = price / book;
          metrics.pb_ratio = pb;
          pbLine += `现价对应市净率 ${fmt(pb)} 倍。`;
        }
        summary.push(pbLine);
        notes.push(
          `【净资产口径】${eqQ ? `最新季报（${pbAsOf}）` : "期末"}普通股权益 ${fmt(equity)} 百万 ${currency}÷同期普通股股数=每股普通股净资产，不含期后资本变动。`,
        );
      }
    } else if (method === "turnaround") {
      const ttmEbit = ttmSnapshot ? toNumber(ttmSnapshot.ebit) : null;
      notes.push(
        ttmSnapshot && ttmEbit !== null && ttmEbit <= 0
          ? `【行业口径】滚动四季（截至 ${ttmSnapshot.year} TTM）EBIT 非正，固定利润率无法模拟扭亏，未做 DCF。`
          : "【行业口径】基年 EBIT 非正，固定利润率无法模拟扭亏，未做 DCF。",
      );
      const latestQ = qSnapshot.latestQuarter;
      const latestQOp = latestQ ? toNumber(latestQ.operating_income) : null;
      const latestQEbit = latestQ ? toNumber(latestQ.ebit) : null;
      if (
        latestQ &&
        ((latestQOp !== null && latestQOp > 0) || (latestQEbit !== null && latestQEbit > 0))
      ) {
        notes.push(
          `【盈利拐点提示】最新单季（${latestQ.year}）已实现经营盈利（${
            latestQOp !== null ? `GAAP 营业利润 ${fmt(latestQOp)}` : `EBIT ${fmt(latestQEbit)}`
          } 百万 ${currency}），滚动口径受前期亏损拖累仍为负，分析与估值须重点锚定最新单季趋势与远期预期。`,
        );
      }

      const ttmBurn = ttmSnapshot
        ? diff(toNumber(ttmSnapshot.capex), toNumber(ttmSnapshot.ocf))
        : null;
      const useTtmBurn = ttmBurn !== null;
      const burn = useTtmBurn ? ttmBurn : diff(row.capex, row.ocf);
      const cashQ = qSnapshot.latestCashQuarter;
      const cashVal = cashQ ? toNumber(cashQ.cash) : row.cash;
      const cashDate = cashQ ? cashQ.year : row.year;
      if (useTtmBurn && ttmSnapshot!.year > asOf) asOf = ttmSnapshot!.year;
      if (cashQ && cashDate > asOf) asOf = cashDate;

      if (burn === null || cashVal === null || cashVal < 0) {
        warnings.push("经营现金流、资本开支或现金数据不足，未估算现金覆盖期。");
      } else if (burn <= 0) {
        summary.push(
          useTtmBurn
            ? `滚动四季（截至 ${ttmSnapshot!.year} TTM）自由现金流非负，无法据此推算现金耗尽时间。`
            : "基年自由现金流非负，无法据此推算现金耗尽时间。",
        );
      } else {
        const months = (cashVal * 12) / burn;
        metrics.cash_runway_months = months;
        if (useTtmBurn || cashQ) {
          const burnLabel = useTtmBurn
            ? `滚动四季（截至 ${ttmSnapshot!.year} TTM）`
            : `最近年报（${row.year}）`;
          summary.push(
            `${burnLabel}现金净消耗 ${fmt(burn)} 百万 ${currency}，截至 ${cashDate} 期末现金（${fmt(cashVal)} 百万 ${currency}）按此速度可覆盖 ${fmt(months)} 个月。`,
          );
          notes.push(
            `【现金消耗口径】优先采用滚动四季（TTM）资本开支−经营现金流与最新季报期末现金（${cashDate}）测算静态覆盖月数；不考虑后续融资、到期还债和支出变化，不代表实际资金耗尽日期。`,
          );
        } else {
          summary.push(
            `基年现金净消耗 ${fmt(burn)} 百万 ${currency}，期末现金按此速度可覆盖 ${fmt(months)} 个月。`,
          );
          notes.push(
            "【现金消耗口径】现金净消耗=年度资本开支−经营现金流。静态覆盖月数不考虑后续融资、到期还债和支出变化，不代表实际资金耗尽日期。",
          );
        }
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
        advisories,
      );
      if (fwd) {
        asOf = fwd.asOf;
        metrics.fair_value = fwd.fairValue;
        metrics.target_multiple = fwd.targetMultiple;
        metrics.peer_multiple = fwd.peerMultiple;
        metrics.forward_metric = fwd.forwardMetric;
        metrics.metric_year = fwd.metricYear;
        if (price !== null && price > 0) {
          const crossCheck = buildForwardCrossCheckTable(
            row,
            quarters,
            quote,
            price,
            currency,
            consensus,
            fwd.targetMultiple,
            fwd.metricYear,
            selected as ForwardMethodKey,
          );
          if (crossCheck) {
            tables.push(crossCheck);
          }
        }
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
  if (advisories.length > 0) {
    result.advisories = advisories;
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
