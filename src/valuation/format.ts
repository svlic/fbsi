/**
 * Shared valuation formatting, strict ISO date utilities, statement normalization,
 * and valuation framework classification.
 */

import { APPLICABLE, BOUNDS, METHOD_NAMES } from "../shared/constants.js";
import type {
  FinancialRow,
  FinancialSnapshot,
  FrameworkCategory,
  ProfileSnapshot,
} from "../shared/contracts.js";

export type { FrameworkCategory };
export { APPLICABLE, BOUNDS, METHOD_NAMES };

/** Strict UTC calendar date representation (immune to local timezone shifts). */
export interface IsoDate {
  readonly iso: string;
  readonly epochDays: number;
}

/** Normalized financial row with guaranteed finite-number or null fields. */
export interface NormalizedFinancialRow {
  year: string;
  revenue: number | null;
  net_income: number | null;
  ebit: number | null;
  da: number | null;
  capex: number | null;
  ocf: number | null;
  cash: number | null;
  debt: number | null;
  shares: number | null;
  delta_nwc: number | null;
  common_equity?: number | null;
  minority_interest?: number | null;
  operating_income?: number | null;
  gross_profit?: number | null;
  eps?: number | null;
  source?: string;
  is_ttm?: boolean;
}

const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Return finite numeric values only; reject booleans, strings, NaN, and ±Infinity. */
export function toNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Exact IEEE-754 half-to-even (banker's) rounding to `decimals` digits,
 * using exact IEEE-754 decimal expansion for half-to-even rounding.
 *
 * For a binary float, an exact decimal halfway tie at `decimals` places can ONLY
 * occur for dyadic rationals whose exact decimal length is `decimals + 1`
 * (odd multiples of `2^-(decimals + 1)`). All other floats have no tie and
 * V8's `toFixed(decimals)` provides the exact decimal digit expansion.
 */
function fixedHalfEvenAbs(absVal: number, decimals: number): string {
  const dyadicScale = 2 ** (decimals + 1);
  const scaledDyadic = absVal * dyadicScale;
  if (Number.isSafeInteger(scaledDyadic) && scaledDyadic % 2 === 1) {
    // Exact halfway tie in IEEE-754 (e.g. 0.125 at 2 decimals, 0.03125 at 4 decimals).
    const factor = 10 ** decimals;
    const scaledDec = Math.round(absVal * factor - 0.5); // exact floor of absVal * 10^d
    const evenInt = scaledDec % 2 === 0 ? scaledDec : scaledDec + 1;
    if (decimals === 0) return String(evenInt);
    const digits = String(evenInt).padStart(decimals + 1, "0");
    return `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
  }
  return absVal.toFixed(decimals);
}

/** Round a finite number using banker's rounding (half-to-even) to `decimals` places. */
export function roundHalfEven(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) return value;
  const neg = value < 0 || Object.is(value, -0);
  const rounded = Number(fixedHalfEvenAbs(Math.abs(value), decimals));
  return neg && rounded !== 0 ? -rounded : rounded;
}

function addThousandsCommas(fixed: string): string {
  const dot = fixed.indexOf(".");
  const intPart = dot === -1 ? fixed : fixed.slice(0, dot);
  const fracPart = dot === -1 ? "" : fixed.slice(dot);
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return grouped + fracPart;
}

/** Format a finite number with thousands separators and 2 decimal places, or `"—"`. */
export function fmt(x: number | null | undefined): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const neg = x < 0 || Object.is(x, -0);
  const body = addThousandsCommas(fixedHalfEvenAbs(Math.abs(x), 2));
  return neg ? `-${body}` : body;
}

/**
 * Format a ratio as a percentage (two decimal places by default, or `decimals=1`).
 * Shifts the exact decimal expansion of `x` without multiplying by 100 in binary floating point.
 */
export function pct(x: number | null | undefined, decimals = 2): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const neg = x < 0 || Object.is(x, -0);
  const fixed = fixedHalfEvenAbs(Math.abs(x), decimals + 2);
  const dot = fixed.indexOf(".");
  const intPart = dot === -1 ? fixed : fixed.slice(0, dot);
  const fracPart = dot === -1 ? "" : fixed.slice(dot + 1);
  const shiftedIntRaw = intPart + fracPart.slice(0, 2);
  const shiftedInt = shiftedIntRaw.replace(/^0+(?=\d)/, "") || "0";
  const shiftedFrac = fracPart.slice(2);
  const body = shiftedFrac.length > 0 ? `${shiftedInt}.${shiftedFrac}%` : `${shiftedInt}%`;
  return neg ? `-${body}` : body;
}

/** Format a finite number with an explicit sign and two decimal places. */
export function fmtSigned(x: number, decimals = 2): string {
  const neg = x < 0 || Object.is(x, -0);
  const body = fixedHalfEvenAbs(Math.abs(x), decimals);
  return neg ? `-${body}` : `+${body}`;
}

/** Format a number with up to 6 significant digits and no trailing zeros. */
export function fmtGeneral(x: number): string {
  if (!Number.isFinite(x)) return "—";
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  return Number(x.toPrecision(6)).toString();
}

/** Safe positive-denominator division returning null for missing/non-positive denominators. */
export function ratio(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a === null || a === undefined || b === null || b === undefined || b <= 0) return null;
  return toNumber(a / b);
}

/** Safe subtraction returning null if either operand is missing. */
export function diff(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  return a - b;
}

/** Relative and absolute floating-point closeness check. */
export function isClose(a: number, b: number, relTol = 1e-7, absTol = 0): boolean {
  if (a === b) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= Math.max(relTol * Math.max(Math.abs(a), Math.abs(b)), absTol);
}

/** Parse the first 10 characters as a strict ISO `YYYY-MM-DD` calendar date. */
export function parseIsoDate(value: unknown): IsoDate | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object" && "iso" in value && "epochDays" in value) {
    return value as IsoDate;
  }
  const s = String(value).slice(0, 10);
  const match = ISO_DATE_RE.exec(s);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return { iso: s, epochDays: Math.floor(ms / MS_PER_DAY) };
}

/** Exact integer day difference `later - earlier`. */
export function daysBetween(later: IsoDate, earlier: IsoDate): number {
  return later.epochDays - earlier.epochDays;
}

/** Filter quarterly rows with valid ISO dates and (if `quote` provided) on or before `quote`. */
export function eligibleQuarters(
  quarters: readonly FinancialRow[] | null | undefined,
  quote?: IsoDate | string | null,
): FinancialRow[] {
  if (!Array.isArray(quarters)) return [];
  const quoteIso = quote ? (typeof quote === "string" ? quote : quote.iso) : null;
  const result: FinancialRow[] = [];
  for (const q of quarters) {
    if (!q || typeof q !== "object") continue;
    if (!parseIsoDate(q.year)) continue;
    if (quoteIso && q.year > quoteIso) continue;
    result.push(q);
  }
  return result;
}

/** Verify quarters are consecutive (75..107 days apart) and, if `quote` is given, within 135 days. */
export function consecutiveQuarters(
  window: readonly FinancialRow[],
  quote?: IsoDate | null,
): boolean {
  if (window.length === 0) return false;
  const dates: IsoDate[] = [];
  for (const q of window) {
    const d = parseIsoDate(q.year);
    if (!d) return false;
    dates.push(d);
  }
  const lastDate = dates[dates.length - 1]!;
  if (quote && daysBetween(quote, lastDate) > 135) {
    return false;
  }
  for (let i = 1; i < dates.length; i++) {
    const gap = daysBetween(dates[i]!, dates[i - 1]!);
    if (gap < 75 || gap > 107) return false;
  }
  return true;
}

/** Return a Chinese diagnostic string if `row` cannot anchor a 5-year FCFF DCF, else null. */
export function dcfIssue(row: Record<string, unknown>): string | null {
  const required = ["revenue", "ebit", "da", "capex", "shares", "cash", "debt"] as const;
  const missing = required.filter((k) => toNumber(row[k]) === null);
  if (missing.length > 0) {
    return `最新财年缺少 ${missing.join(", ")}，不做 DCF。`;
  }
  const revenue = row.revenue as number;
  const shares = row.shares as number;
  const cash = row.cash as number;
  const debt = row.debt as number;
  if (revenue <= 0 || shares <= 0 || Math.min(cash, debt) < 0) {
    return "收入、股数须为正且现金和债务不能为负，不做 DCF。";
  }
  if (row.delta_nwc !== null && row.delta_nwc !== undefined && toNumber(row.delta_nwc) === null) {
    return "最新财年 ΔNWC 数值无效，不做 DCF。";
  }
  return null;
}

/** Extract reported currency and raw annual statement rows, preserving empty gaps. */
export function extractStatements(
  financials: Partial<FinancialSnapshot> | Record<string, unknown> | null | undefined,
): [string | null, Record<string, unknown>[]] {
  if (!financials || typeof financials !== "object") {
    return [null, []];
  }
  const rawCurrency = (financials as Record<string, unknown>).currency;
  const currency =
    typeof rawCurrency === "string" && rawCurrency.trim().length > 0 ? rawCurrency : null;
  const rawRows = (financials as Record<string, unknown>).rows;
  if (!Array.isArray(rawRows)) {
    return [currency, []];
  }
  // Keep gaps: a missing latest statement must not promote an older year.
  const rows = rawRows.map((row) =>
    row && typeof row === "object" && !Array.isArray(row) ? (row as Record<string, unknown>) : {},
  );
  return [currency, rows];
}

const PROPERTY_TOKENS = ["reit", "信托"] as const;
const FINANCIAL_TOKENS = ["bank", "insurance", "credit services", "银行", "保险", "证券"] as const;

export interface QuarterlyTtmSnapshot {
  /** Newest eligible quarter strictly newer than the latest annual report (if any). */
  latestQuarter: FinancialRow | null;
  /** Newest complete 4-quarter TTM aggregate ending strictly after the latest annual report. */
  ttm: FinancialRow | null;
  /** Newest eligible post-annual quarter with valid cash balance (>= 0). */
  latestCashQuarter: FinancialRow | null;
  /** Newest eligible post-annual quarter with valid common_equity and positive shares. */
  latestEquityQuarter: FinancialRow | null;
}

const TTM_FLOW_FIELDS = [
  "revenue",
  "gross_profit",
  "operating_income",
  "ebit",
  "net_income",
  "da",
  "capex",
  "ocf",
  "delta_nwc",
] as const;

const TTM_BS_FIELDS = [
  "cash",
  "debt",
  "shares",
  "common_equity",
  "minority_interest",
  "total_assets",
  "receivables",
  "inventory",
  "payables",
] as const;

/**
 * Extract the latest post-annual quarterly snapshot and newest complete 4-quarter TTM aggregate.
 *
 * Each flow metric is summed independently across the 4 consecutive quarters when all 4 quarters
 * carry finite values for that metric, paired with closing-quarter balance-sheet items.
 */
export function latestQuarterlyTtm(
  financials: Partial<FinancialSnapshot> | Record<string, unknown> | null | undefined,
  quote?: IsoDate | string | null,
): QuarterlyTtmSnapshot {
  const empty: QuarterlyTtmSnapshot = {
    latestQuarter: null,
    ttm: null,
    latestCashQuarter: null,
    latestEquityQuarter: null,
  };
  if (!financials || typeof financials !== "object") return empty;
  const [, rows] = extractStatements(financials);
  const annualYear =
    rows.length > 0 && typeof rows[rows.length - 1]?.year === "string"
      ? (rows[rows.length - 1]!.year as string)
      : null;
  if (!annualYear) return empty;

  const rawQuarters = Array.isArray((financials as Record<string, unknown>).quarters)
    ? ((financials as Record<string, unknown>).quarters as FinancialRow[])
    : [];
  const quoteDate = parseIsoDate(quote);
  const eligible = eligibleQuarters(rawQuarters, quoteDate).sort((a, b) =>
    a.year < b.year ? -1 : a.year > b.year ? 1 : 0,
  );
  const postAnnual = eligible.filter((q) => q.year > annualYear);
  if (postAnnual.length === 0) return empty;

  const latestQuarter = postAnnual[postAnnual.length - 1]!;
  let latestCashQuarter: FinancialRow | null = null;
  let latestEquityQuarter: FinancialRow | null = null;
  for (let i = postAnnual.length - 1; i >= 0; i--) {
    const q = postAnnual[i]!;
    if (!latestCashQuarter) {
      const cash = toNumber(q.cash);
      if (cash !== null && cash >= 0) {
        latestCashQuarter = q;
      }
    }
    if (!latestEquityQuarter) {
      const eq = toNumber(q.common_equity);
      const shares = toNumber(q.shares);
      if (eq !== null && shares !== null && shares > 0) {
        latestEquityQuarter = q;
      }
    }
    if (latestCashQuarter && latestEquityQuarter) break;
  }

  let ttm: FinancialRow | null = null;
  for (let endIdx = eligible.length; endIdx >= 4; endIdx--) {
    const win = eligible.slice(endIdx - 4, endIdx);
    const closing = win[3]!;
    if (closing.year <= annualYear) break;
    if (!consecutiveQuarters(win, quoteDate)) continue;

    const closingShares = toNumber(closing.shares);
    if (closingShares === null || closingShares <= 0) continue;

    const summed: Record<string, unknown> = { year: closing.year, is_ttm: true };
    let hasCoreFlow = false;
    for (const field of TTM_FLOW_FIELDS) {
      let sum = 0;
      let complete = true;
      for (const q of win) {
        const val = toNumber(q[field]);
        if (val === null) {
          complete = false;
          break;
        }
        sum += val;
      }
      if (complete) {
        const checked = toNumber(sum);
        if (checked !== null) {
          summed[field] = checked;
          if (field === "revenue" || field === "net_income" || field === "ebit") {
            hasCoreFlow = true;
          }
        }
      }
    }
    if (!hasCoreFlow) continue;

    for (const bsField of TTM_BS_FIELDS) {
      const val = toNumber(closing[bsField]);
      if (val !== null) {
        summed[bsField] = val;
      }
    }
    ttm = summed as FinancialRow;
    break;
  }

  return { latestQuarter, ttm, latestCashQuarter, latestEquityQuarter };
}

/** Classify a company into its valuation framework based on industry and EBIT/fields. */
export function classifyMethod(
  profile: Partial<ProfileSnapshot> | Record<string, unknown> | null | undefined,
  row: Record<string, unknown>,
): FrameworkCategory {
  const rawIndustry =
    profile && typeof profile === "object"
      ? (profile as Record<string, unknown>).industry
      : undefined;
  if (rawIndustry !== null && rawIndustry !== undefined && typeof rawIndustry !== "string") {
    return "incomplete";
  }
  const industry = (rawIndustry ?? "").toLowerCase();
  if (PROPERTY_TOKENS.some((token) => industry.includes(token))) {
    return "property";
  }
  if (FINANCIAL_TOKENS.some((token) => industry.includes(token))) {
    return "financial";
  }
  const ebit = toNumber(row.ebit);
  if (ebit !== null && ebit <= 0) {
    return "turnaround";
  }
  return dcfIssue(row) ? "incomplete" : "dcf";
}

/**
 * Determine the valuation framework category for a company profile and financial snapshot.
 *
 * Prioritizes a complete post-annual 4-quarter TTM aggregate when available so companies
 * that have recently turned profitable (or deteriorated) are not locked into stale annual status.
 */
export function framework(
  profile: Partial<ProfileSnapshot> | Record<string, unknown>,
  financials: Partial<FinancialSnapshot> | Record<string, unknown>,
  quote?: IsoDate | string | null,
): FrameworkCategory {
  const [currency, rows] = extractStatements(financials);
  if (!currency || rows.length === 0 || !parseIsoDate(rows[rows.length - 1]!.year)) {
    return "incomplete";
  }
  const annualCat = classifyMethod(profile, rows[rows.length - 1]!);
  if (annualCat === "property" || annualCat === "financial") {
    return annualCat;
  }
  const { ttm } = latestQuarterlyTtm(financials, quote);
  if (ttm && dcfIssue(ttm as Record<string, unknown>) === null) {
    const ttmEbit = toNumber(ttm.ebit);
    const ttmDa = toNumber(ttm.da);
    if (ttmEbit !== null && ttmEbit > 0) {
      return "dcf";
    }
    if (ttmEbit !== null && ttmEbit <= 0) {
      const ttmEbitda = ttmDa !== null ? ttmEbit + ttmDa : null;
      if (annualCat !== "dcf" || ttmEbitda === null || ttmEbitda <= 0) {
        return "turnaround";
      }
    }
  }
  return annualCat;
}
