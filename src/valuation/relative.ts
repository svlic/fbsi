/**
 * Relative valuation screening and peer-multiple computation.
 *
 * Cleanly separates:
 *  - Pure Math (`relativeInputs`, `computeRelative`)
 *  - Presentation (`presentRelative`, `runRelative`) with structured TableSlot ID
 */

import type { ValuationMethod } from "../shared/constants.js";
import {
  type ConsensusEstimate,
  type ConsensusSnapshot,
  type FinancialRow,
  type FinancialSnapshot,
  type ForwardMultipleAssumptions,
  ForwardMultipleAssumptionsSchema,
  type MarketPrices,
  type PeersSnapshot,
  type ProfileSnapshot,
  type TableBlock,
} from "../shared/contracts.js";
import {
  APPLICABLE,
  consecutiveQuarters,
  daysBetween,
  diff,
  extractStatements,
  fmt,
  framework,
  type IsoDate,
  METHOD_NAMES,
  parseIsoDate,
  pct,
  ratio,
  toNumber,
} from "./format.js";

// ---------------------------------------------------------------------------
// Pure Math Types
// ---------------------------------------------------------------------------

export interface RelativeInputEntry {
  sample: Record<string, number>;
  base: number;
  net_debt: number;
  label: string;
  shares: number;
  as_of: string;
}

export interface RelativeComputation {
  key: RelativeMethodKey;
  entry: RelativeInputEntry;
  multiple: number;
  enterpriseValue: number;
  equityValue: number;
  perShareValue: number;
}

export interface RelativeRunOutcome {
  asOf: string;
  fairValue: number;
  peerMultiple: number;
}

export type RelativeMethodKey = "pe" | "ev_ebitda" | "ev_sales" | "pb";

export type ForwardMethodKey = "forward_pe" | "forward_ev_sales";

export interface ForwardInputEntry {
  peerSample: Record<string, number>;
  peerBasis: "forward" | "trailing";
  anomalousPeers?: Record<string, string>;
  consensusEstimates: ConsensusEstimate[];
  consensusTargetPrice: number | null;
  net_debt: number;
  minority_interest: number;
  shares: number;
  as_of: string;
  currency: string;
}

export interface ForwardScenarioPoint {
  label: string;
  metric: number;
  multiple: number;
  value: number | null;
  upside: number | null;
}

export interface HurdleEntryPoint {
  hurdle: number;
  maxBuyPrice: number;
  vsPrice: number | null;
}

export interface ForwardMultipleComputation {
  key: ForwardMethodKey;
  entry: ForwardInputEntry;
  assumptions: ForwardMultipleAssumptions;
  effectiveShares: number;
  peerMedian: number | null;
  cleanPeerMedian: number | null;
  smallPeerSample: boolean;
  discountYears: number;
  discountRate: number;
  discountFactor: number;
  enterpriseValue: number | null;
  equityValue: number;
  perShareValue: number;
  impliedMultiple: number | null;
  scenarios: ForwardScenarioPoint[];
  metricAxis: Array<{ label: string; value: number }>;
  multipleAxis: number[];
  sensitivityGrid: (number | null)[][];
  hurdleEntries: HurdleEntryPoint[];
}

export interface ForwardMultipleRunOutcome {
  asOf: string;
  fairValue: number;
  targetMultiple: number;
  peerMultiple: number | null;
  forwardMetric: number;
  metricYear: number;
}

// ---------------------------------------------------------------------------
// Pure Math Engine
// ---------------------------------------------------------------------------

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Screen inputs before method selection, without computing implied prices. */
export function relativeInputs(
  profile: Partial<ProfileSnapshot> | Record<string, unknown>,
  financials: Partial<FinancialSnapshot> | Record<string, unknown>,
  prices: Partial<MarketPrices> | Record<string, unknown>,
  peers: Partial<PeersSnapshot> | Record<string, unknown>,
): Record<string, RelativeInputEntry> {
  const [currency, rows] = extractStatements(financials);
  const quote = parseIsoDate(
    prices && typeof prices === "object" ? (prices as Record<string, unknown>).date : null,
  );
  const multiples =
    peers && typeof peers === "object"
      ? ((peers as Record<string, unknown>).multiples as
          | Record<string, Record<string, unknown>>
          | undefined)
      : undefined;

  if (
    rows.length === 0 ||
    !currency ||
    !quote ||
    !multiples ||
    typeof multiples !== "object" ||
    Object.keys(multiples).length === 0
  ) {
    return {};
  }

  const annual = rows[rows.length - 1]!;
  const end = parseIsoDate(annual.year);
  if (!end || end.epochDays > quote.epochDays) {
    return {};
  }

  const rawQuarters = Array.isArray((financials as Record<string, unknown>).quarters)
    ? ((financials as Record<string, unknown>).quarters as Record<string, unknown>[])
    : [];
  const filteredQuarters = rawQuarters
    .filter((q) => q && typeof q === "object" && typeof q.year === "string" && q.year <= quote.iso)
    .slice(-4);

  let window: Record<string, unknown>[] = [annual];
  let usingAnnual = true;
  if (
    filteredQuarters.length > 0 &&
    typeof annual.year === "string" &&
    (filteredQuarters[filteredQuarters.length - 1]!.year as string) > annual.year
  ) {
    window = filteredQuarters;
    usingAnnual = false;
  }

  const latest = window[window.length - 1]!;
  const dates: (IsoDate | null)[] = window.map((q) => parseIsoDate(q.year));
  const shares = toNumber(latest.shares);
  if (
    dates.some((d) => d === null) ||
    daysBetween(quote, dates[dates.length - 1]!) > 135 ||
    shares === null ||
    shares <= 0
  ) {
    return {};
  }

  const complete =
    usingAnnual ||
    (window.length === 4 && consecutiveQuarters(window as unknown as FinancialRow[]));

  const trailing = (...fields: string[]): number | null => {
    if (!complete) return null;
    let sum = 0;
    for (const q of window) {
      for (const k of fields) {
        const val = toNumber(q[k]);
        if (val === null) return null;
        sum += val;
      }
    }
    return toNumber(sum);
  };

  const cash = toNumber(latest.cash);
  const debt = toNumber(latest.debt);
  const netDebt = cash !== null && debt !== null && Math.min(cash, debt) >= 0 ? debt - cash : null;

  const bases: Record<RelativeMethodKey, [number | null, number | null, string]> = {
    pe: [trailing("net_income"), 0, "净利润"],
    ev_ebitda: [trailing("ebit", "da"), netDebt, "EBITDA"],
    ev_sales: [trailing("revenue"), netDebt, "收入"],
    pb: [toNumber(latest.common_equity), 0, "普通股权益"],
  };

  const method = framework(profile, financials, quote);
  const applicableKeys: readonly RelativeMethodKey[] =
    method in APPLICABLE
      ? (APPLICABLE[method as keyof typeof APPLICABLE] as readonly RelativeMethodKey[])
      : (["pe", "ev_ebitda", "ev_sales"] as const);

  const available: Record<string, RelativeInputEntry> = {};
  for (const key of applicableKeys) {
    const sample: Record<string, number> = {};
    for (const [code, m] of Object.entries(multiples)) {
      if (!m || typeof m !== "object") continue;
      const day = parseIsoDate(m.date);
      if (!day) continue;
      const deltaDays = daysBetween(quote, day);
      if (deltaDays < 0 || deltaDays > 7) continue;
      const val = toNumber(m[key]);
      if (val !== null && val > 0) {
        sample[code] = val;
      }
    }
    const [base, debtVal, label] = bases[key];
    if (Object.keys(sample).length >= 2 && base !== null && base > 0 && debtVal !== null) {
      available[key] = {
        sample,
        base,
        net_debt: debtVal,
        label,
        shares,
        as_of: latest.year as string,
      };
    }
  }

  return available;
}

/** Pure numeric relative-valuation calculation for a selected peer multiple. */
export function computeRelative(
  key: string,
  inputs: Record<string, RelativeInputEntry>,
): { ok: true; computation: RelativeComputation } | { ok: false; warning: string } {
  const entry = inputs[key];
  if (!entry) {
    return { ok: false, warning: "所选方法缺少同期财报或两家有效同业，不给出估值。" };
  }
  const multiple = median(Object.values(entry.sample));
  const enterpriseValue = multiple * entry.base;
  const equityValue = enterpriseValue - entry.net_debt;
  const perShareValue = ratio(equityValue, entry.shares);
  if (perShareValue === null || perShareValue <= 0) {
    return { ok: false, warning: "所选倍数推算的股权价值无效或非正，不给出每股估值。" };
  }
  return {
    ok: true,
    computation: {
      key: key as RelativeMethodKey,
      entry,
      multiple,
      enterpriseValue,
      equityValue,
      perShareValue,
    },
  };
}

// ---------------------------------------------------------------------------
// Presentation Layer
// ---------------------------------------------------------------------------

/** Present a computed relative valuation into summary and a structured TableBlock. */
export function presentRelative(
  comp: RelativeComputation,
  price: number | null,
  currency: string,
  tables: TableBlock[],
  summary: string[],
): RelativeRunOutcome {
  const { key, entry, multiple, enterpriseValue, equityValue, perShareValue } = comp;
  const name = METHOD_NAMES[key as ValuationMethod];
  let line = `按同业${name}中位数 ${fmt(multiple)} 倍，每股估值 ${fmt(perShareValue)} ${currency}。`;
  if (price !== null && price > 0) {
    line += `相对现价差幅 ${pct(perShareValue / price - 1)}。`;
  }
  summary.push(line);

  const rows: string[][] = [["项目", `数值（百万 ${currency}，另注除外）`]];
  for (const [code, x] of Object.entries(entry.sample)) {
    rows.push([`${code} · ${name}`, `${fmt(x)} 倍`]);
  }
  rows.push(["同业中位数", `${fmt(multiple)} 倍`], [entry.label, fmt(entry.base)]);
  if (key.startsWith("ev_")) {
    rows.push(["企业价值", fmt(enterpriseValue)], ["减：净负债", fmt(entry.net_debt)]);
  }
  rows.push(
    ["股权价值", fmt(equityValue)],
    ["股数（百万股）", fmt(entry.shares)],
    [`每股估值（${currency}）`, fmt(perShareValue)],
  );

  const period = key === "pb" ? "期末" : "过去十二个月";
  tables.push({
    slot: "relative_valuation",
    title: `同业${name}估值`,
    rows,
    note: `本公司基数为截至 ${entry.as_of} 的${period}${entry.label}，按期末股数折算。倍数取自 Yahoo Finance 的公司整体数据，非机构目标倍数。`,
  });

  return {
    asOf: entry.as_of,
    fairValue: perShareValue,
    peerMultiple: multiple,
  };
}

/** Run peer-multiple valuation and populate tables, summary, and warnings. */
export function runRelative(
  key: string,
  inputs: Record<string, RelativeInputEntry>,
  price: number | null,
  currency: string,
  tables: TableBlock[],
  summary: string[],
  warnings: string[],
): RelativeRunOutcome | null {
  const result = computeRelative(key, inputs);
  if (!result.ok) {
    warnings.push(result.warning);
    return null;
  }
  return presentRelative(result.computation, price, currency, tables, summary);
}

// ---------------------------------------------------------------------------
// Forward Relative Valuation Engine (`forward_pe`, `forward_ev_sales`)
// ---------------------------------------------------------------------------

function extractLatestBalanceSheet(
  rows: readonly Record<string, unknown>[],
  rawQuarters: readonly Record<string, unknown>[],
  quote: IsoDate | null,
): {
  as_of: string;
  cash: number | null;
  debt: number | null;
  minority_interest: number;
  shares: number | null;
} | null {
  if (rows.length === 0) return null;
  const annual = rows[rows.length - 1]!;
  const annualYear = typeof annual.year === "string" ? annual.year : null;
  if (!annualYear) return null;

  const eligibleQ = rawQuarters
    .filter(
      (q) =>
        q &&
        typeof q === "object" &&
        typeof q.year === "string" &&
        q.year > annualYear &&
        (!quote || q.year <= quote.iso),
    )
    .sort((a, b) => ((a.year as string) < (b.year as string) ? -1 : 1));

  // Prefer the newest quarter that has complete shares, cash, and debt.
  for (let i = eligibleQ.length - 1; i >= 0; i--) {
    const q = eligibleQ[i]!;
    const cash = toNumber(q.cash);
    const debt = toNumber(q.debt);
    const shares = toNumber(q.shares);
    if (
      cash !== null &&
      debt !== null &&
      shares !== null &&
      shares > 0 &&
      Math.min(cash, debt) >= 0
    ) {
      const minority = toNumber(q.minority_interest);
      return {
        as_of: q.year as string,
        cash,
        debt,
        minority_interest: minority !== null && minority > 0 ? minority : 0,
        shares,
      };
    }
  }

  const cash = toNumber(annual.cash);
  const debt = toNumber(annual.debt);
  const shares = toNumber(annual.shares);
  const minority = toNumber(annual.minority_interest);
  return {
    as_of: annualYear,
    cash,
    debt,
    minority_interest: minority !== null && minority > 0 ? minority : 0,
    shares,
  };
}

/**
 * Screen availability of broker/industry-aligned forward multiple methods
 * (`forward_pe`, `forward_ev_sales`) using consensus estimates, latest balance sheet,
 * and peer forward/trailing multiples.
 */
export function forwardRelativeInputs(
  profile: Partial<ProfileSnapshot> | Record<string, unknown>,
  financials: Partial<FinancialSnapshot> | Record<string, unknown>,
  prices: Partial<MarketPrices> | Record<string, unknown> | null | undefined,
  consensus: Partial<ConsensusSnapshot> | Record<string, unknown> | null | undefined,
  peers: Partial<PeersSnapshot> | Record<string, unknown> | null | undefined,
): Partial<Record<ForwardMethodKey, ForwardInputEntry>> {
  const [currency, rows] = extractStatements(financials);
  if (!currency || rows.length === 0) return {};

  const safePrices =
    prices && typeof prices === "object" && !Array.isArray(prices)
      ? (prices as Record<string, unknown>)
      : {};
  const quote = parseIsoDate(safePrices.date);
  if (safePrices.currency && safePrices.currency !== currency) {
    return {};
  }

  const annual = rows[rows.length - 1]!;
  const frameworkCat = framework(profile, financials, quote);
  if (frameworkCat === "incomplete") return {};

  const rawQuarters = Array.isArray((financials as Record<string, unknown>).quarters)
    ? ((financials as Record<string, unknown>).quarters as Record<string, unknown>[])
    : [];
  const bs = extractLatestBalanceSheet(rows, rawQuarters, quote);
  if (!bs || bs.shares === null || bs.shares <= 0) return {};

  const safeConsensus =
    consensus && typeof consensus === "object" && !Array.isArray(consensus)
      ? (consensus as Record<string, unknown>)
      : {};
  const rawEstimates = Array.isArray(safeConsensus.estimates)
    ? (safeConsensus.estimates as ConsensusEstimate[])
    : [];
  const sameCurrencyEstimates = rawEstimates.filter(
    (e) => e && typeof e === "object" && e.currency === currency,
  );
  const consensusCurrency =
    typeof safeConsensus.报价币种 === "string" ? safeConsensus.报价币种 : currency;
  const consensusTarget =
    consensusCurrency === currency ? toNumber(safeConsensus.平均目标价) : null;

  const hasForwardEps =
    sameCurrencyEstimates.some((e) => toNumber(e.eps) !== null && (e.eps as number) > 0) ||
    (consensusCurrency === currency &&
      ((toNumber(safeConsensus["远期 EPS"]) ?? 0) > 0 ||
        (toNumber(safeConsensus["本财年预期 EPS"]) ?? 0) > 0));
  const hasForwardRev =
    sameCurrencyEstimates.some((e) => toNumber(e.revenue) !== null && (e.revenue as number) > 0) ||
    (toNumber(annual.revenue) ?? 0) > 0;

  const multiples =
    peers && typeof peers === "object" && !Array.isArray(peers)
      ? ((peers as Record<string, unknown>).multiples as
          | Record<string, Record<string, unknown>>
          | undefined)
      : undefined;

  const collectPeerMultiples = (
    primaryField: "forward_pe" | "forward_ev_sales",
    fallbackField: "pe" | "ev_sales",
  ): {
    sample: Record<string, number>;
    basis: "forward" | "trailing";
    anomalous: Record<string, string>;
  } => {
    const primary: Record<string, number> = {};
    const fallback: Record<string, number> = {};
    const anomalous: Record<string, string> = {};
    if (multiples && typeof multiples === "object") {
      for (const [code, m] of Object.entries(multiples)) {
        if (!m || typeof m !== "object") continue;
        if (quote) {
          const day = parseIsoDate(m.date);
          if (day) {
            const deltaDays = daysBetween(quote, day);
            if (deltaDays < -2 || deltaDays > 14) continue;
          }
        }
        const pv = toNumber(m[primaryField]);
        if (pv !== null && pv > 0) {
          primary[code] = pv;
          if (
            primaryField === "forward_pe" &&
            typeof m.anomaly_note === "string" &&
            m.anomaly_note
          ) {
            anomalous[code] = m.anomaly_note;
          }
        }
        const fv = toNumber(m[fallbackField]);
        if (fv !== null && fv > 0) fallback[code] = fv;
      }
    }
    if (Object.keys(primary).length > 0) {
      return { sample: primary, basis: "forward", anomalous };
    }
    return { sample: fallback, basis: "trailing", anomalous: {} };
  };

  const out: Partial<Record<ForwardMethodKey, ForwardInputEntry>> = {};
  const netDebt =
    bs.cash !== null && bs.debt !== null && Math.min(bs.cash, bs.debt) >= 0
      ? bs.debt - bs.cash
      : null;

  // Forward P/E: applicable when forward consensus EPS is positive (non-REIT).
  if (frameworkCat !== "property" && hasForwardEps) {
    const peerPe = collectPeerMultiples("forward_pe", "pe");
    out.forward_pe = {
      peerSample: peerPe.sample,
      peerBasis: peerPe.basis,
      ...(Object.keys(peerPe.anomalous).length > 0 ? { anomalousPeers: peerPe.anomalous } : {}),
      consensusEstimates: sameCurrencyEstimates,
      consensusTargetPrice: consensusTarget,
      net_debt: netDebt ?? 0,
      minority_interest: bs.minority_interest,
      shares: bs.shares,
      as_of: bs.as_of,
      currency,
    };
  }

  // Forward EV/Sales: applicable for non-financial/non-property companies with complete net debt.
  if (
    frameworkCat !== "financial" &&
    frameworkCat !== "property" &&
    hasForwardRev &&
    netDebt !== null
  ) {
    const peerEvSales = collectPeerMultiples("forward_ev_sales", "ev_sales");
    out.forward_ev_sales = {
      peerSample: peerEvSales.sample,
      peerBasis: peerEvSales.basis,
      consensusEstimates: sameCurrencyEstimates,
      consensusTargetPrice: consensusTarget,
      net_debt: netDebt,
      minority_interest: bs.minority_interest,
      shares: bs.shares,
      as_of: bs.as_of,
      currency,
    };
  }

  return out;
}

/** Pure numeric forward-multiple valuation with optional discounting and bear/base/bull scenarios. */
export function computeForwardMultiple(
  key: ForwardMethodKey,
  inputs: Partial<Record<ForwardMethodKey, ForwardInputEntry>>,
  rawAssumptions: Record<string, unknown> | null | undefined,
  price: number | null,
): { ok: true; computation: ForwardMultipleComputation } | { ok: false; warning: string } {
  const entry = inputs[key];
  if (!entry) {
    return {
      ok: false,
      warning: `所选${METHOD_NAMES[key]}缺少同期一致预期或资产负债基数，不给出估值。`,
    };
  }
  const parsedRes = ForwardMultipleAssumptionsSchema.safeParse(rawAssumptions);
  if (!parsedRes.success) {
    return { ok: false, warning: `${METHOD_NAMES[key]}估值假设缺失或无效，不给出估值。` };
  }
  const assumptions = parsedRes.data;
  const effectiveShares = assumptions.diluted_shares ?? entry.shares;
  const discountYears = assumptions.discount_years ?? 0;
  const discountRate = assumptions.discount_rate ?? 0.1;
  const discountFactor = discountYears > 0 ? (1 + discountRate) ** discountYears : 1;

  const evalPoint = (
    metric: number,
    multiple: number,
  ): { ev: number | null; equity: number; perShare: number | null } => {
    if (key === "forward_pe") {
      const perShare = (metric * multiple) / discountFactor;
      const equity = perShare * effectiveShares;
      return {
        ev: null,
        equity,
        perShare: Number.isFinite(perShare) && perShare > 0 ? perShare : null,
      };
    }
    const ev = metric * multiple;
    const equity = ev - entry.net_debt - entry.minority_interest;
    const perShare = ratio(equity, effectiveShares);
    const discounted = perShare !== null ? perShare / discountFactor : null;
    return {
      ev,
      equity,
      perShare:
        discounted !== null && Number.isFinite(discounted) && discounted > 0 ? discounted : null,
    };
  };

  const baseEval = evalPoint(assumptions.forward_metric, assumptions.multiple);
  if (baseEval.perShare === null || baseEval.perShare <= 0) {
    return { ok: false, warning: `${METHOD_NAMES[key]}推算的股权价值无效或非正，不给出每股估值。` };
  }

  const anomalousMap = entry.anomalousPeers ?? {};
  const peerVals = Object.values(entry.peerSample);
  const cleanPeerVals = Object.entries(entry.peerSample)
    .filter(([code]) => !(code in anomalousMap))
    .map(([, val]) => val);
  const peerMedian = peerVals.length > 0 ? median(peerVals) : null;
  const cleanPeerMedian = cleanPeerVals.length > 0 ? median(cleanPeerVals) : null;
  const smallPeerSample =
    cleanPeerVals.length > 0
      ? cleanPeerVals.length < 3
      : peerVals.length > 0 && peerVals.length < 3;

  let impliedMultiple: number | null = null;
  if (price !== null && price > 0) {
    if (key === "forward_pe") {
      impliedMultiple = ratio(price * discountFactor, assumptions.forward_metric);
    } else {
      const impliedEv =
        price * effectiveShares * discountFactor + entry.net_debt + entry.minority_interest;
      impliedMultiple = ratio(impliedEv, assumptions.forward_metric);
    }
  }

  const scenarioDefs: readonly [string, number, number][] = [
    ["悲观", assumptions.bear_metric ?? assumptions.forward_metric, assumptions.bear_multiple],
    ["基准", assumptions.forward_metric, assumptions.multiple],
    ["乐观", assumptions.bull_metric ?? assumptions.forward_metric, assumptions.bull_multiple],
  ];
  const scenarios: ForwardScenarioPoint[] = scenarioDefs.map(([label, metric, multiple]) => {
    const res = evalPoint(metric, multiple);
    return {
      label,
      metric,
      multiple,
      value: res.perShare,
      upside: diff(ratio(res.perShare, price), 1),
    };
  });

  // Build 2D sensitivity axes: metric (bear / base / bull, or ±15% when unspecified) × multiple (5 points).
  const bearM =
    assumptions.bear_metric != null && assumptions.bear_metric < assumptions.forward_metric
      ? assumptions.bear_metric
      : assumptions.forward_metric * 0.85;
  const bullM =
    assumptions.bull_metric != null && assumptions.bull_metric > assumptions.forward_metric
      ? assumptions.bull_metric
      : assumptions.forward_metric * 1.15;
  const metricAxis: Array<{ label: string; value: number }> = [
    {
      label:
        assumptions.bear_metric != null && assumptions.bear_metric < assumptions.forward_metric
          ? `${fmt(bearM)}（悲观）`
          : `${fmt(bearM)}（−15%）`,
      value: bearM,
    },
    { label: `${fmt(assumptions.forward_metric)}（基准）`, value: assumptions.forward_metric },
    {
      label:
        assumptions.bull_metric != null && assumptions.bull_metric > assumptions.forward_metric
          ? `${fmt(bullM)}（乐观）`
          : `${fmt(bullM)}（+15%）`,
      value: bullM,
    },
  ];

  const round1 = (n: number) => Math.round(n * 10) / 10;
  const rawMultiples = [
    assumptions.bear_multiple,
    round1((assumptions.bear_multiple + assumptions.multiple) / 2),
    assumptions.multiple,
    round1((assumptions.multiple + assumptions.bull_multiple) / 2),
    assumptions.bull_multiple,
  ];
  const multipleAxis: number[] = [];
  for (const m of rawMultiples) {
    if (!multipleAxis.some((existing) => Math.abs(existing - m) < 1e-6)) {
      multipleAxis.push(m);
    }
  }
  multipleAxis.sort((a, b) => a - b);

  const sensitivityGrid = metricAxis.map((m) =>
    multipleAxis.map((mult) => evalPoint(m.value, mult).perShare),
  );

  const hurdleEntries: HurdleEntryPoint[] = [0.15, 0.2].map((hurdle) => {
    const maxBuyPrice = baseEval.perShare! / (1 + hurdle);
    return {
      hurdle,
      maxBuyPrice,
      vsPrice: diff(ratio(maxBuyPrice, price), 1),
    };
  });

  return {
    ok: true,
    computation: {
      key,
      entry,
      assumptions,
      effectiveShares,
      peerMedian,
      cleanPeerMedian,
      smallPeerSample,
      discountYears,
      discountRate,
      discountFactor,
      enterpriseValue: baseEval.ev,
      equityValue: baseEval.equity,
      perShareValue: baseEval.perShare,
      impliedMultiple,
      scenarios,
      metricAxis,
      multipleAxis,
      sensitivityGrid,
      hurdleEntries,
    },
  };
}

/** Present a computed forward-multiple valuation into summary, notes, and structured tables. */
export function presentForwardMultiple(
  comp: ForwardMultipleComputation,
  price: number | null,
  currency: string,
  tables: TableBlock[],
  summary: string[],
  notes: string[],
  advisories?: string[],
): ForwardMultipleRunOutcome {
  const {
    key,
    entry,
    assumptions,
    effectiveShares,
    peerMedian,
    cleanPeerMedian,
    smallPeerSample,
    discountYears,
    discountRate,
    discountFactor,
    enterpriseValue,
    equityValue,
    perShareValue,
    impliedMultiple,
    scenarios,
    metricAxis,
    multipleAxis,
    sensitivityGrid,
  } = comp;

  const isPe = key === "forward_pe";
  const methodName = METHOD_NAMES[key];
  const metricLabel = isPe
    ? `FY${assumptions.metric_year} 预期 EPS（${currency}）`
    : `FY${assumptions.metric_year} 预期收入（百万 ${currency}）`;
  const multipleLabel = isPe ? "目标远期市盈率" : "目标远期 EV/销售额";
  const peerLabel = isPe
    ? entry.peerBasis === "forward"
      ? "远期市盈率"
      : "滚动市盈率（参考）"
    : entry.peerBasis === "forward"
      ? "远期 EV/销售额"
      : "滚动 EV/销售额（参考）";

  const bearVal = scenarios[0]!.value;
  const bullVal = scenarios[2]!.value;

  let line =
    `按 FY${assumptions.metric_year} ${methodName} ${fmt(assumptions.multiple)} 倍` +
    (discountYears > 0 ? `（按 ${pct(discountRate)} 折现 ${discountYears} 年）` : "") +
    `，基准每股估值 ${fmt(perShareValue)} ${currency}` +
    (bearVal !== null && bullVal !== null
      ? `（悲观 ${fmt(bearVal)} / 乐观 ${fmt(bullVal)} ${currency}）`
      : "") +
    "。";
  if (price !== null && price > 0) {
    line += `相对现价差幅 ${pct(perShareValue / price - 1)}。`;
    if (impliedMultiple !== null && impliedMultiple > 0) {
      line += `现价隐含 FY${assumptions.metric_year} ${methodName} ${fmt(impliedMultiple)} 倍。`;
    }
  }
  summary.push(line);

  const matchedConsensus = entry.consensusEstimates.find((e) => e.year === assumptions.metric_year);
  const consensusMetric = matchedConsensus
    ? isPe
      ? toNumber(matchedConsensus.eps)
      : toNumber(matchedConsensus.revenue)
    : null;

  const anomalousMap = entry.anomalousPeers ?? {};
  const anomalousCodes = Object.keys(anomalousMap);

  const bridgeRows: string[][] = [
    ["估值桥项目", isPe ? `数值（${currency}，另注除外）` : `数值（百万 ${currency}，另注除外）`],
  ];
  for (const [code, val] of Object.entries(entry.peerSample)) {
    const flagged = code in anomalousMap;
    bridgeRows.push([
      `同业 · ${code}（${peerLabel}${flagged ? "；口径存疑" : ""}）`,
      `${fmt(val)} 倍`,
    ]);
  }
  const referencePeerMedian =
    anomalousCodes.length > 0 && cleanPeerMedian !== null ? cleanPeerMedian : peerMedian;
  if (anomalousCodes.length > 0 && cleanPeerMedian !== null) {
    bridgeRows.push([
      `同业${peerLabel}中位数（剔除存疑样本）`,
      `${fmt(cleanPeerMedian)} 倍（目标倍数较剔除后中位数 ${pct(assumptions.multiple / cleanPeerMedian - 1)}${smallPeerSample ? "；有效样本不足3家仅供参考" : ""}）`,
    ]);
  }
  if (peerMedian !== null) {
    bridgeRows.push([
      `同业${peerLabel}中位数${anomalousCodes.length > 0 ? "（全样本含存疑）" : ""}`,
      `${fmt(peerMedian)} 倍（目标倍数较中位数 ${pct(assumptions.multiple / peerMedian - 1)}${smallPeerSample && anomalousCodes.length === 0 ? "；样本不足3家仅供参考" : ""}）`,
    ]);
  }
  if (consensusMetric !== null) {
    bridgeRows.push([
      `一致预期 FY${assumptions.metric_year} ${isPe ? "EPS" : "收入"}`,
      `${fmt(consensusMetric)}（${matchedConsensus!.basis}）`,
    ]);
  }
  bridgeRows.push([metricLabel, fmt(assumptions.forward_metric)]);
  bridgeRows.push([multipleLabel, `${fmt(assumptions.multiple)} 倍`]);

  if (!isPe && enterpriseValue !== null) {
    bridgeRows.push(["隐含企业价值", fmt(enterpriseValue)], ["减：净负债", fmt(entry.net_debt)]);
    if (entry.minority_interest > 0) {
      bridgeRows.push(["减：少数股东权益", fmt(entry.minority_interest)]);
    }
    bridgeRows.push(["隐含股权价值", fmt(equityValue)]);
    bridgeRows.push([
      assumptions.diluted_shares
        ? `预测稀释股数（百万股；期末 ${fmt(entry.shares)}）`
        : "最新股数（百万股）",
      fmt(effectiveShares),
    ]);
  } else if (assumptions.diluted_shares) {
    bridgeRows.push([
      `预测基准稀释股数（百万股；期末 ${fmt(entry.shares)}）`,
      fmt(effectiveShares),
    ]);
  }
  if (discountYears > 0) {
    bridgeRows.push([
      `折现因子（${discountYears} 年，折现率 ${pct(discountRate)}）`,
      fmt(discountFactor),
    ]);
  }
  bridgeRows.push([`基准每股估值（${currency}）`, fmt(perShareValue)]);
  if (price !== null && price > 0) {
    bridgeRows.push([`现价（${currency}）`, fmt(price)]);
    bridgeRows.push(["相对现价差幅", pct(perShareValue / price - 1)]);
    if (impliedMultiple !== null && impliedMultiple > 0) {
      bridgeRows.push([`现价隐含 FY${assumptions.metric_year} 倍数`, `${fmt(impliedMultiple)} 倍`]);
    }
  }
  if (entry.consensusTargetPrice !== null) {
    bridgeRows.push([`市场一致目标价（${currency}）`, fmt(entry.consensusTargetPrice)]);
  }

  tables.push({
    slot: "forward_valuation",
    title: `${methodName}估值桥（FY${assumptions.metric_year}）`,
    rows: bridgeRows,
    note: isPe
      ? `按目标远期 EPS×目标倍数${discountYears > 0 ? "并按折现率折回现值" : ""}计算；资产负债基期截至 ${entry.as_of}${assumptions.diluted_shares ? `，预测基准稀释股数 ${fmt(effectiveShares)} 百万股` : ""}。`
      : `企业价值=目标远期收入×目标 EV/销售额倍数，扣减截至 ${entry.as_of} 的净负债（现金含短期投资）${entry.minority_interest > 0 ? "与少数股东权益" : ""}后除以${assumptions.diluted_shares ? "预测稀释股数" : "期末股数"}${discountYears > 0 ? "并折回现值" : ""}。`,
  });

  const scenarioRows: string[][] = [
    [
      "情景",
      isPe
        ? `FY${assumptions.metric_year} EPS（${currency}）`
        : `FY${assumptions.metric_year} 收入（百万 ${currency}）`,
      "目标倍数",
      `每股估值（${currency}）`,
      "相对现价",
    ],
  ];
  for (const s of scenarios) {
    scenarioRows.push([
      s.label,
      fmt(s.metric),
      `${fmt(s.multiple)} 倍`,
      fmt(s.value),
      pct(s.upside),
    ]);
  }
  const bearUpside = scenarios[0]!.upside;
  const bullUpside = scenarios[2]!.upside;
  let riskRewardNote = "";
  if (price !== null && price > 0 && bearUpside !== null && bullUpside !== null) {
    riskRewardNote = `按现价 ${fmt(price)} ${currency} 衡量，乐观情景空间 ${pct(bullUpside)}、悲观情景空间 ${pct(bearUpside)}`;
    if (bullUpside > 0 && bearUpside < 0) {
      riskRewardNote += `（上行/下行赔率 ${fmt(bullUpside / Math.abs(bearUpside))} 倍）`;
    }
    riskRewardNote += "。";
  }
  tables.push({
    slot: "forward_scenarios",
    title: `${methodName}情景分析（FY${assumptions.metric_year}）`,
    rows: scenarioRows,
    note: `悲观/基准/乐观为情景区间（未赋主观概率）。${riskRewardNote}`,
  });

  const sensRows: string[][] = [
    [
      isPe
        ? `FY${assumptions.metric_year} EPS \\ 倍数`
        : `FY${assumptions.metric_year} 收入 \\ 倍数`,
      ...multipleAxis.map((m) => `${fmt(m)} 倍`),
    ],
  ];
  for (let i = 0; i < metricAxis.length; i++) {
    sensRows.push([metricAxis[i]!.label, ...sensitivityGrid[i]!.map((v) => fmt(v))]);
  }
  tables.push({
    slot: "forward_sensitivity",
    title: `${isPe ? "EPS" : "收入"} × 目标倍数每股估值矩阵（${currency}）`,
    rows: sensRows,
    heatmap: true,
    note: `展示盈利/收入兑现与估值倍数同步变化时的每股价值（${currency}），用于量化倍数回撤风险；基准为 ${fmt(assumptions.forward_metric)} × ${fmt(assumptions.multiple)} 倍 = ${fmt(perShareValue)} ${currency}。`,
  });

  if (anomalousCodes.length > 0) {
    const anomalyDetail = anomalousCodes.map((c) => `${c}（${anomalousMap[c]}）`).join("；");
    const anomalyMsg = `数据商同业远期倍数存在口径异常：${anomalyDetail}；不可直接用含异常样本的同业中位数定锚溢折价，须以联网核实口径或剔除后样本对照。`;
    notes.push(`同业口径审计：${anomalyMsg}`);
    advisories?.push(anomalyMsg);
  }

  if (smallPeerSample) {
    const validCount = Object.keys(entry.peerSample).length - anomalousCodes.length;
    const sampleMsg = `同业有效样本仅 ${Math.max(validCount, 0)} 家，中位数代表性有限，不可仅凭该中位数推断估值溢折价。`;
    notes.push(`同业样本提醒：${sampleMsg}`);
    advisories?.push(sampleMsg);
  }

  notes.push(
    `${methodName}口径：锚定 FY${assumptions.metric_year} ${isPe ? "预期 EPS" : "预期收入"} ${fmt(assumptions.forward_metric)} 与目标倍数 ${fmt(assumptions.multiple)} 倍（悲观 ${fmt(assumptions.bear_multiple)} 倍 / 乐观 ${fmt(assumptions.bull_multiple)} 倍）` +
      (discountYears > 0 ? `，按 ${pct(discountRate)} 折现 ${discountYears} 年` : "") +
      (assumptions.diluted_shares ? `，基准稀释股数 ${fmt(effectiveShares)} 百万股` : "") +
      `。${riskRewardNote}定价依据：${assumptions.basis}`,
  );

  return {
    asOf: entry.as_of,
    fairValue: perShareValue,
    targetMultiple: assumptions.multiple,
    peerMultiple: referencePeerMedian,
    forwardMetric: assumptions.forward_metric,
    metricYear: assumptions.metric_year,
  };
}

/** Run forward-multiple valuation and populate tables, summary, notes, warnings, and advisories. */
export function runForwardMultiple(
  key: ForwardMethodKey,
  inputs: Partial<Record<ForwardMethodKey, ForwardInputEntry>>,
  assumptions: Record<string, unknown> | null | undefined,
  price: number | null,
  currency: string,
  tables: TableBlock[],
  summary: string[],
  notes: string[],
  warnings: string[],
  advisories?: string[],
): ForwardMultipleRunOutcome | null {
  const result = computeForwardMultiple(key, inputs, assumptions, price);
  if (!result.ok) {
    warnings.push(result.warning);
    return null;
  }
  return presentForwardMultiple(
    result.computation,
    price,
    currency,
    tables,
    summary,
    notes,
    advisories,
  );
}
