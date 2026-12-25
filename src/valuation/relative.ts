/**
 * Relative valuation screening and peer-multiple computation.
 *
 * Cleanly separates:
 *  - Pure Math (`relativeInputs`, `computeRelative`)
 *  - Presentation (`presentRelative`, `runRelative`) with structured TableSlot ID
 */

import type { ValuationMethod } from "../shared/constants.js";
import type {
  FinancialRow,
  FinancialSnapshot,
  MarketPrices,
  PeersSnapshot,
  ProfileSnapshot,
  TableBlock,
} from "../shared/contracts.js";
import {
  APPLICABLE,
  classifyMethod,
  consecutiveQuarters,
  daysBetween,
  extractStatements,
  fmt,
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

  const method = classifyMethod(profile, annual);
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
