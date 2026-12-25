/**
 * SEC EDGAR Companyfacts backfill for US USD tickers.
 *
 * SEC EDGAR Companyfacts extraction rules:
 * - Requires unique CIK match and annual revenue overlap within 7 days to guard
 *   against reused ticker symbols.
 * - Converts non-EPS dollar & share figures to millions; keeps EPS per share.
 * - Computes standalone Q2–Q4 cashflows/flows via YTD differencing (and FY - 9M = Q4),
 *   never differencing EPS.
 * - Normalizes CapEx to positive magnitude (`Math.abs`).
 */

import type { FinancialRow } from "../../shared/contracts.js";

export interface SecTransport {
  fetchJson(url: string, headers: Record<string, string>, timeoutMs: number): Promise<unknown>;
}

export function createFetchSecTransport(): SecTransport {
  return {
    async fetchJson(
      url: string,
      headers: Record<string, string>,
      timeoutMs: number,
    ): Promise<unknown> {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`SEC HTTP ${response.status} for ${url}`);
      }
      return response.json();
    },
  };
}

export interface SecNumericRow {
  year: string;
  revenue?: number;
  gross_profit?: number;
  inventory?: number;
  net_income?: number;
  capex?: number;
  ocf?: number;
  da?: number;
  cash?: number;
  eps?: number;
  shares?: number;
}

const SEC_TAGS: Readonly<Record<keyof Omit<SecNumericRow, "year">, readonly string[]>> = {
  revenue: ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "SalesRevenueNet"],
  gross_profit: ["GrossProfit"],
  inventory: ["InventoryNet"],
  net_income: ["NetIncomeLoss"],
  capex: ["PaymentsToAcquirePropertyPlantAndEquipment"],
  ocf: ["NetCashProvidedByUsedInOperatingActivities"],
  da: ["DepreciationDepletionAndAmortization"],
  cash: ["CashAndCashEquivalentsAtCarryingValue"],
  eps: ["EarningsPerShareDiluted"],
  shares: ["CommonStockSharesOutstanding"],
};

const BALANCE_FIELDS = new Set<string>(["inventory", "cash", "shares"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeFloat(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

export interface ParsedIsoDate {
  iso: string;
  year: number;
  utcMs: number;
}

/** Strictly parse a `YYYY-MM-DD` calendar date (rejects invalid dates like `2026-02-29`). */
export function parseIsoDate(value: unknown): ParsedIsoDate | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { iso: value, year, utcMs };
}

export function diffIsoDays(a: ParsedIsoDate, b: ParsedIsoDate): number {
  return Math.round((a.utcMs - b.utcMs) / 86_400_000);
}

function setFieldIfAbsent(
  map: Map<string, Record<string, number>>,
  key: string,
  field: string,
  value: number,
): void {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = {};
    map.set(key, bucket);
  }
  if (!(field in bucket)) {
    bucket[field] = value;
  }
}

interface RawSecFact {
  form: string;
  fp?: string;
  start?: string;
  end: string;
  filed: string;
  val: unknown;
}

export async function fetchSecStatements(
  symbol: string,
  agent: string,
  oldest: Pick<FinancialRow, "year" | "revenue">,
  options: { transport?: SecTransport; today: string },
): Promise<{ history: SecNumericRow[]; filings: SecNumericRow[] }> {
  const transport = options.transport ?? createFetchSecTransport();
  const headers = { "User-Agent": agent };

  const tickersPayload = await transport.fetchJson(
    "https://www.sec.gov/files/company_tickers.json",
    headers,
    3000,
  );
  if (!isRecord(tickersPayload)) {
    return { history: [], filings: [] };
  }

  const ciks = new Set<number>();
  for (const item of Object.values(tickersPayload)) {
    if (isRecord(item) && item.ticker === symbol) {
      const cikNum = Number(item.cik_str);
      if (Number.isInteger(cikNum)) {
        ciks.add(cikNum);
      }
    }
  }
  if (ciks.size !== 1) {
    return { history: [], filings: [] };
  }
  const cik = ciks.values().next().value!;
  const paddedCik = String(cik).padStart(10, "0");

  const company = await transport.fetchJson(
    `https://data.sec.gov/api/xbrl/companyfacts/CIK${paddedCik}.json`,
    headers,
    3000,
  );
  if (!isRecord(company) || Number(company.cik) !== cik) {
    return { history: [], filings: [] };
  }
  const factsRoot = isRecord(company.facts) ? company.facts : null;
  const facts = factsRoot && isRecord(factsRoot["us-gaap"]) ? factsRoot["us-gaap"] : null;
  if (!facts) {
    return { history: [], filings: [] };
  }

  const today = options.today;
  const rows = new Map<string, Record<string, number>>();
  const quarters = new Map<string, Record<string, number>>();
  const balances = new Map<string, Record<string, number>>();
  const cumulative = new Map<string, { field: string; periods: Map<string, number> }>();

  for (const [field, concepts] of Object.entries(SEC_TAGS)) {
    const unit = field === "eps" ? "USD/shares" : field === "shares" ? "shares" : "USD";
    for (const concept of concepts) {
      const conceptNode = facts[concept];
      if (!isRecord(conceptNode) || !isRecord(conceptNode.units)) continue;
      const rawEntries = conceptNode.units[unit];
      if (!Array.isArray(rawEntries)) continue;

      const entries = rawEntries
        .filter(
          (e): e is RawSecFact =>
            isRecord(e) &&
            typeof e.filed === "string" &&
            typeof e.end === "string" &&
            typeof e.form === "string",
        )
        .slice()
        .sort((a, b) => (a.filed < b.filed ? 1 : a.filed > b.filed ? -1 : 0));

      // Restated comparatives belong to their actual period, not filing fy.
      for (const fact of entries) {
        const annual = (fact.form === "10-K" || fact.form === "10-K/A") && fact.fp === "FY";
        if (!annual && fact.form !== "10-Q" && fact.form !== "10-Q/A") {
          continue;
        }
        const rawVal = safeFloat(fact.val);
        if (rawVal === null || fact.end > today || fact.filed > today) {
          continue;
        }
        const end = parseIsoDate(fact.end);
        if (!end) continue;
        const value = field === "eps" ? rawVal : rawVal / 1e6;

        if (BALANCE_FIELDS.has(field)) {
          setFieldIfAbsent(balances, end.iso, field, value);
          continue;
        }
        if (!fact.start) continue;
        const start = parseIsoDate(fact.start);
        if (!start) continue;
        const days = diffIsoDays(end, start);

        if (days >= 75 && days <= 107) {
          setFieldIfAbsent(quarters, end.iso, field, value);
        } else if (annual && days >= 350 && days <= 380 && field !== "eps") {
          setFieldIfAbsent(rows, end.iso, field, value);
        } else if (annual || !(days >= 165 && days <= 290)) {
          continue;
        }

        if (field !== "eps") {
          const cumKey = `${concept}\0${field}\0${start.iso}`;
          let entry = cumulative.get(cumKey);
          if (!entry) {
            entry = { field, periods: new Map<string, number>() };
            cumulative.set(cumKey, entry);
          }
          if (!entry.periods.has(end.iso)) {
            entry.periods.set(end.iso, value);
          }
        }
      }
    }
  }

  const cutoff = parseIsoDate(oldest.year);
  if (!cutoff || oldest.revenue === null || oldest.revenue === undefined) {
    return { history: [], filings: [] };
  }

  let hasOverlap = false;
  for (const [endIso, row] of rows.entries()) {
    const end = parseIsoDate(endIso);
    if (end && Math.abs(diffIsoDays(end, cutoff)) <= 7 && row.revenue === oldest.revenue) {
      hasOverlap = true;
      break;
    }
  }
  if (!hasOverlap) {
    return { history: [], filings: [] };
  }

  // Cash flows often have only YTD disclosures. FY minus nine months gives Q4.
  for (const { field, periods } of cumulative.values()) {
    const ends = [...periods.keys()].sort();
    for (let i = 0; i < ends.length - 1; i++) {
      const prevIso = ends[i];
      const endIso = ends[i + 1];
      const prev = parseIsoDate(prevIso);
      const end = parseIsoDate(endIso);
      if (prev && end) {
        const span = diffIsoDays(end, prev);
        if (span >= 75 && span <= 107) {
          setFieldIfAbsent(quarters, endIso, field, periods.get(endIso)! - periods.get(prevIso)!);
        }
      }
    }
  }

  for (const series of [rows, quarters]) {
    for (const [endIso, row] of series.entries()) {
      const bal = balances.get(endIso);
      if (bal) {
        Object.assign(row, bal);
      }
      if ("capex" in row && row.capex !== undefined) {
        row.capex = Math.abs(row.capex);
      }
    }
  }

  const history: SecNumericRow[] = [...rows.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .filter(([endIso, row]) => {
      const end = parseIsoDate(endIso);
      return Boolean(
        end && end.year < cutoff.year && diffIsoDays(cutoff, end) >= 350 && "revenue" in row,
      );
    })
    .map(([endIso, row]) => ({ year: endIso, ...row }));

  const filings: SecNumericRow[] = [...quarters.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .filter(([, row]) => "revenue" in row || "net_income" in row)
    .map(([endIso, row]) => ({ year: endIso, ...row }))
    .slice(-12);

  return { history, filings };
}
