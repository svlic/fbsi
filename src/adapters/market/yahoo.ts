/**
 * Yahoo Finance market data adapter with in-flight deduplication, 5-minute TTL
 * cache (max 256 entries, never caching errors or warning responses), exchange-TZ
 * price confirmation & close repair, SEC EDGAR backfill, peer multiples, and
 * per-period consensus estimates.
 *
 * Handles quote caching, session close repair, technicals, peers, and consensus.
 */

import YahooFinance from "yahoo-finance2";
import type { ClockPort, MarketDataPort, SearchResult } from "../../ports/index.js";
import { createSystemClock } from "../../ports/index.js";
import { KNOWN_NAMES } from "../../shared/constants.js";
import type {
  ConsensusEstimate,
  ConsensusSnapshot,
  FinancialRow,
  FinancialSnapshot,
  MarketPrices,
  PeerMultiples,
  PeersSnapshot,
  PriceBar,
  ProfileSnapshot,
} from "../../shared/contracts.js";
import {
  createFetchSecTransport,
  diffIsoDays,
  fetchSecStatements,
  parseIsoDate,
  type SecTransport,
} from "./sec.js";
import { defaultPeers, isMemoryProducer, normalizeSymbol } from "./symbols.js";

// ---------------------------------------------------------------------------
// Injectable Transport Contracts
// ---------------------------------------------------------------------------

export type StatementKind =
  | "income_stmt"
  | "cashflow"
  | "balance_sheet"
  | "quarterly_income_stmt"
  | "quarterly_cashflow"
  | "quarterly_balance_sheet";

/** Statement table indexed as `table[lineItemName][periodLabel] = rawValue`. */
export type StatementTable = Record<string, Record<string, unknown>>;

export interface RawPriceBar {
  /** Timestamp (`Date`), ISO date string (`YYYY-MM-DD`), ISO datetime string, or malformed value. */
  date: unknown;
  Open?: unknown;
  High?: unknown;
  Low?: unknown;
  Close?: unknown;
  Volume?: unknown;
  open?: unknown;
  high?: unknown;
  low?: unknown;
  close?: unknown;
  volume?: unknown;
}

export interface RawPriceHistory {
  bars: RawPriceBar[];
  /** Exchange timezone derived from timezone-aware bar timestamps (optional). */
  timezone?: string | null;
  /** Raw Yahoo chart/history metadata (optional). */
  metadata?: unknown;
  /** Optional lazy metadata getter so tests can simulate metadata fetch failures independently. */
  getMetadata?: () => unknown | Promise<unknown>;
}

export interface YahooTransport {
  search(query: string): Promise<unknown[]>;
  quoteInfo(symbol: string): Promise<unknown>;
  statement(symbol: string, kind: StatementKind): Promise<StatementTable | null>;
  priceHistory(symbol: string): Promise<RawPriceHistory | null>;
  earningsTrend(symbol: string): Promise<unknown>;
}

export interface MarketDataAdapterDeps {
  yahoo?: YahooTransport;
  sec?: SecTransport;
  clock?: ClockPort;
  /** Override `process.env.SEC_USER_AGENT` for deterministic offline testing. */
  secUserAgent?: string | null | (() => string | undefined);
}

// ---------------------------------------------------------------------------
// Primitive & Date/Timezone Helpers
// ---------------------------------------------------------------------------

const CN_FIXED_TZ = "__CN_UTC_PLUS_8__";
const CN_OFFSET_MS = 8 * 60 * 60 * 1000;
const CACHE_TTL_MS = 300_000;
const CACHE_MAX_ENTRIES = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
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

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

/**
 * Parse a `Date` or positive unix epoch seconds into a valid `Date`.
 * Rejects booleans, non-finite values, `<= 0`, `Invalid Date`, and overflowed timestamps.
 */
function parseTimestamp(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value : null;
  }
  const seconds = safeFloat(value);
  if (seconds === null || seconds <= 0) {
    return null;
  }
  const ms = seconds * 1000;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) {
    return null;
  }
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** Exact decimal ROUND_HALF_UP to 2 decimal places without binary float midpoint error. */
export function roundHalfUp2(price: number): number {
  const str = String(price).trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(str);
  if (!match) return Math.round(price * 100) / 100;
  const neg = match[1] === "-";
  const intPart = match[2];
  const fracPart = match[3] ?? "";
  const exp = match[4] ? Number.parseInt(match[4], 10) : 0;

  const digits = intPart + fracPart;
  // Number = digits * 10^(exp - fracPart.length)
  // Cents = digits * 10^(exp - fracPart.length + 2)
  const shift = exp - fracPart.length + 2;
  let cents: bigint;
  if (shift >= 0) {
    cents = BigInt(digits) * 10n ** BigInt(shift);
  } else {
    const drop = -shift;
    const raw = BigInt(digits);
    const divisor = 10n ** BigInt(drop);
    const quotient = raw / divisor;
    const remainder = raw % divisor;
    const half = divisor / 2n;
    cents = remainder >= half ? quotient + 1n : quotient;
  }
  const signedCents = neg ? -cents : cents;
  return Number(signedCents) / 100;
}

/** Round-half-to-even for integer formatting and monthly volume averages. */
function roundHalfToEven(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (Math.abs(diff - 0.5) < 1e-12) {
    return floor % 2 === 0 ? floor : floor + 1;
  }
  return Math.round(value);
}

function formatComma(value: number, decimals: number): string {
  if (decimals === 0) {
    return new Intl.NumberFormat("en-US", {
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).format(roundHalfToEven(value));
  }
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value);
}

function formatSignedPercent(ratio: number): string {
  const pct = ratio * 100;
  const sign = pct >= 0 ? "+" : "-";
  return `${sign}${Math.abs(pct).toFixed(2)}%`;
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

interface ZonedParts {
  isoDate: string;
  hour: number;
  minute: number;
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    dtfCache.set(tz, fmt);
  }
  return fmt;
}

function toZonedParts(date: Date, tz: string): ZonedParts {
  if (tz === CN_FIXED_TZ) {
    const shifted = new Date(date.getTime() + CN_OFFSET_MS);
    const pad = (n: number) => String(n).padStart(2, "0");
    return {
      isoDate: `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`,
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
    };
  }
  const parts = getFormatter(tz).formatToParts(date);
  let year = "";
  let month = "";
  let day = "";
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === "year") year = p.value;
    else if (p.type === "month") month = p.value;
    else if (p.type === "day") day = p.value;
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
  }
  return { isoDate: `${year}-${month}-${day}`, hour, minute };
}

function prevCalendarDay(isoDate: string): string {
  const parsed = parseIsoDate(isoDate);
  if (!parsed) return isoDate;
  const prev = new Date(parsed.utcMs - 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${prev.getUTCFullYear()}-${pad(prev.getUTCMonth() + 1)}-${pad(prev.getUTCDate())}`;
}

/** ISO weekday index: Monday = 0 .. Sunday = 6. */
function isoWeekday(isoDate: string): number {
  const parsed = parseIsoDate(isoDate);
  if (!parsed) return 0;
  const jsDay = new Date(parsed.utcMs).getUTCDay(); // 0=Sun..6=Sat
  return (jsDay + 6) % 7;
}

function mean(values: number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// ---------------------------------------------------------------------------
// Live yahoo-finance2 v4.1.0 Transport
// ---------------------------------------------------------------------------

function isoFromDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export function createLiveYahooTransport(): YahooTransport {
  let client: InstanceType<typeof YahooFinance> | null = null;
  const getClient = () => {
    if (!client) {
      client = new YahooFinance({ suppressNotices: ["yahooSurvey"] });
    }
    return client;
  };

  return {
    async search(query: string): Promise<unknown[]> {
      const res = await getClient().search(query, { quotesCount: 8, newsCount: 0 });
      return Array.isArray(res.quotes) ? res.quotes : [];
    },

    async quoteInfo(symbol: string): Promise<unknown> {
      const yf = getClient();
      const [quote, summary] = await Promise.all([
        yf.quote(symbol),
        yf
          .quoteSummary(symbol, {
            modules: [
              "assetProfile",
              "financialData",
              "defaultKeyStatistics",
              "summaryDetail",
              "price",
            ],
          })
          .catch(() => null),
      ]);
      if (!isRecord(quote)) return null;
      const assetProfile: Record<string, unknown> = isRecord(summary?.assetProfile)
        ? summary.assetProfile
        : {};
      const financialData: Record<string, unknown> = isRecord(summary?.financialData)
        ? summary.financialData
        : {};
      const keyStats: Record<string, unknown> = isRecord(summary?.defaultKeyStatistics)
        ? summary.defaultKeyStatistics
        : {};
      const summaryDetail: Record<string, unknown> = isRecord(summary?.summaryDetail)
        ? summary.summaryDetail
        : {};
      const price: Record<string, unknown> = isRecord(summary?.price) ? summary.price : {};

      return {
        symbol: quote.symbol ?? price.symbol,
        quoteType: quote.quoteType ?? price.quoteType,
        longName: quote.longName ?? price.longName,
        shortName: quote.shortName ?? price.shortName,
        fullExchangeName: quote.fullExchangeName ?? price.exchangeName,
        exchange: quote.exchange ?? price.exchange,
        industry: assetProfile.industry,
        longBusinessSummary: assetProfile.longBusinessSummary,
        currency: quote.currency ?? price.currency,
        financialCurrency: financialData.financialCurrency ?? quote.financialCurrency,
        regularMarketTime: quote.regularMarketTime ?? price.regularMarketTime,
        regularMarketPrice: quote.regularMarketPrice ?? price.regularMarketPrice,
        trailingPE: quote.trailingPE ?? summaryDetail.trailingPE,
        forwardPE: quote.forwardPE ?? summaryDetail.forwardPE ?? keyStats.forwardPE,
        trailingEps: quote.epsTrailingTwelveMonths ?? keyStats.trailingEps,
        forwardEps: quote.epsForward ?? keyStats.forwardEps,
        epsCurrentYear: quote.epsCurrentYear,
        enterpriseToEbitda: keyStats.enterpriseToEbitda,
        enterpriseToRevenue: keyStats.enterpriseToRevenue,
        priceToBook: quote.priceToBook ?? keyStats.priceToBook,
        targetMeanPrice: financialData.targetMeanPrice,
        numberOfAnalystOpinions: financialData.numberOfAnalystOpinions,
        revenueGrowth: financialData.revenueGrowth,
        grossMargins: financialData.grossMargins,
        operatingMargins: financialData.operatingMargins,
        returnOnEquity: financialData.returnOnEquity,
      };
    },

    async statement(symbol: string, kind: StatementKind): Promise<StatementTable | null> {
      const yf = getClient();
      const isQuarterly = kind.startsWith("quarterly_");
      const baseKind = isQuarterly ? kind.slice("quarterly_".length) : kind;
      const moduleMap: Record<string, "financials" | "cash-flow" | "balance-sheet"> = {
        income_stmt: "financials",
        cashflow: "cash-flow",
        balance_sheet: "balance-sheet",
      };
      const period1 = new Date(Date.UTC(new Date().getUTCFullYear() - 6, 0, 1));
      const rows = await yf.fundamentalsTimeSeries(symbol, {
        period1,
        type: isQuarterly ? "quarterly" : "annual",
        module: moduleMap[baseKind],
      });
      if (!Array.isArray(rows) || rows.length === 0) return null;

      const table: StatementTable = {};
      for (const entry of rows) {
        if (!isRecord(entry) || !(entry.date instanceof Date)) continue;
        const periodLabel = isoFromDate(entry.date);
        for (const [k, v] of Object.entries(entry)) {
          if (k === "date" || k === "periodType" || k === "TYPE") continue;
          if (!table[k]) table[k] = {};
          table[k][periodLabel] = v;
        }
      }
      return table;
    },

    async priceHistory(symbol: string): Promise<RawPriceHistory | null> {
      const yf = getClient();
      const period1 = new Date(Date.now() - 370 * 86_400_000);
      const chart = await yf.chart(symbol, { period1, interval: "1d" });
      if (!chart || !Array.isArray(chart.quotes) || chart.quotes.length === 0) {
        return null;
      }
      const meta: Record<string, unknown> = isRecord(chart.meta) ? chart.meta : {};
      return {
        bars: chart.quotes.map((q) => ({
          date: q.date,
          Open: q.open,
          High: q.high,
          Low: q.low,
          Close: q.close,
          Volume: q.volume,
        })),
        timezone: asText(meta.exchangeTimezoneName),
        metadata: meta,
      };
    },

    async earningsTrend(symbol: string): Promise<unknown> {
      const summary = await getClient().quoteSummary(symbol, { modules: ["earningsTrend"] });
      return summary?.earningsTrend ?? null;
    },
  };
}

// ---------------------------------------------------------------------------
// Financials Parsing
// ---------------------------------------------------------------------------

const REQUIRED_STATEMENT_FIELDS = [
  "revenue",
  "net_income",
  "ebit",
  "da",
  "capex",
  "ocf",
  "cash",
  "debt",
  "shares",
] as const;

function pickLine(
  table: StatementTable | null | undefined,
  ...names: string[]
): Record<string, unknown> {
  if (!table) return {};
  for (const name of names) {
    if (Object.hasOwn(table, name) && isRecord(table[name])) {
      return table[name];
    }
  }
  return {};
}

function collectColumns(table: StatementTable): string[] {
  const cols = new Set<string>();
  for (const rowMap of Object.values(table)) {
    if (isRecord(rowMap)) {
      for (const col of Object.keys(rowMap)) {
        cols.add(col);
      }
    }
  }
  return [...cols];
}

function parseStatementRows(
  income: StatementTable,
  cf: StatementTable | null,
  balance: StatementTable | null,
  today: string,
  quarterly: boolean,
): FinancialRow[] {
  const lines: Record<(typeof REQUIRED_STATEMENT_FIELDS)[number], Record<string, unknown>> = {
    revenue: pickLine(
      income,
      "Total Revenue",
      "Revenue",
      "Net Revenue",
      "totalRevenue",
      "operatingRevenue",
    ),
    net_income: pickLine(
      income,
      "Net Income",
      "Net Income Common Stockholders",
      "Net Income From Continuing And Discontinued Operation",
      "netIncome",
      "netIncomeCommonStockholders",
      "netIncomeFromContinuingAndDiscontinuedOperation",
    ),
    ebit: pickLine(income, "EBIT", "ebit"),
    da: pickLine(
      cf,
      "Depreciation And Amortization",
      "Depreciation Amortization Depletion",
      "Reconciled Depreciation",
      "Depreciation",
      "depreciationAndAmortization",
      "depreciationAmortizationDepletion",
      "reconciledDepreciation",
      "depreciation",
    ),
    capex: pickLine(
      cf,
      "Capital Expenditure",
      "Capital Expenditures",
      "Purchase Of Ppe",
      "Net Ppe Purchase And Sale",
      "capitalExpenditure",
      "capitalExpenditureReported",
      "purchaseOfPPE",
      "netPPEPurchaseAndSale",
    ),
    ocf: pickLine(
      cf,
      "Operating Cash Flow",
      "Cash Flow From Continuing Operating Activities",
      "Net Cash Provided By Operating Activities",
      "operatingCashFlow",
      "cashFlowFromContinuingOperatingActivities",
    ),
    cash: pickLine(
      balance,
      "Cash Cash Equivalents And Short Term Investments",
      "cashCashEquivalentsAndShortTermInvestments",
      "Cash And Cash Equivalents",
      "cashAndCashEquivalents",
    ),
    debt: pickLine(balance, "Total Debt", "totalDebt"),
    shares: pickLine(balance, "Ordinary Shares Number", "ordinarySharesNumber"),
  };

  const nwc = pickLine(
    cf,
    "Change In Working Capital",
    "Changes In Working Capital",
    "changeInWorkingCapital",
  );
  const optionalLines: Record<
    | "common_equity"
    | "minority_interest"
    | "operating_income"
    | "total_assets"
    | "receivables"
    | "inventory"
    | "payables"
    | "gross_profit",
    Record<string, unknown>
  > = {
    common_equity: pickLine(balance, "Common Stock Equity", "commonStockEquity"),
    minority_interest: pickLine(balance, "Minority Interest", "minorityInterest"),
    operating_income: pickLine(income, "Operating Income", "operatingIncome"),
    total_assets: pickLine(balance, "Total Assets", "totalAssets"),
    receivables: pickLine(
      balance,
      "Accounts Receivable",
      "Receivables",
      "accountsReceivable",
      "receivables",
    ),
    inventory: pickLine(balance, "Inventory", "inventory"),
    payables: pickLine(balance, "Accounts Payable", "accountsPayable"),
    gross_profit: pickLine(income, "Gross Profit", "grossProfit"),
  };
  const epsLine = pickLine(income, "Diluted EPS", "dilutedEPS");

  const rows: FinancialRow[] = [];
  for (const col of collectColumns(income)) {
    let label = col;
    if (quarterly) {
      const parsed = parseIsoDate(label);
      if (!parsed || parsed.iso > today) continue;
      label = parsed.iso;
    }

    const fields: Record<string, number | null> = {};
    for (const key of REQUIRED_STATEMENT_FIELDS) {
      fields[key] = safeFloat(lines[key][col]);
    }
    if (fields.revenue === null && fields.net_income === null) {
      continue; // Yahoo often adds an empty trailing year
    }
    if (fields.capex !== null) {
      fields.capex = Math.abs(fields.capex);
    }
    // Cash-flow statement sign is the opposite of investment in NWC.
    const nwcChange = safeFloat(nwc[col]);
    if (nwcChange !== null) {
      fields.delta_nwc = -nwcChange;
    }
    for (const [optKey, optLine] of Object.entries(optionalLines)) {
      const val = safeFloat(optLine[col]);
      if (val !== null) {
        fields[optKey] = val;
      }
    }

    const row: Record<string, unknown> = { year: label };
    for (const [k, v] of Object.entries(fields)) {
      row[k] = v !== null ? v / 1e6 : null;
    }
    if (quarterly) {
      const epsVal = safeFloat(epsLine[col]);
      if (epsVal !== null) {
        row.eps = epsVal; // Per share, not millions.
      }
    }
    rows.push(row as FinancialRow);
  }

  rows.sort((a, b) => (a.year < b.year ? -1 : a.year > b.year ? 1 : 0));
  return rows;
}

function emptyRequiredFields(): Record<string, null> {
  const base: Record<string, null> = {};
  for (const key of REQUIRED_STATEMENT_FIELDS) {
    base[key] = null;
  }
  return base;
}

// ---------------------------------------------------------------------------
// Prices & Technicals
// ---------------------------------------------------------------------------

export interface EarlyCloseInfo {
  label: string;
  hours: number;
  normalHours: number;
}

/**
 * Detect shortened/early-close trading sessions (e.g., US 13:00 ET holiday eve half-days
 * like Dec 24, Jul 3, Black Friday, or HK holiday eves, or metadata-reported short sessions)
 * so full-day volume ratios are never misread as "weak volume".
 */
export function detectEarlyCloseSession(
  isoDate: string,
  tz: string,
  metadata?: Record<string, unknown>,
): EarlyCloseInfo | null {
  const normalMinutes = tz === "America/New_York" ? 390 : tz === "Asia/Hong_Kong" ? 330 : null;

  // 1. Check live exchange trading period metadata when it matches the bar date.
  const ctp =
    metadata && isRecord(metadata.currentTradingPeriod) ? metadata.currentTradingPeriod : null;
  const regular = ctp && isRecord(ctp.regular) ? ctp.regular : null;
  if (regular && normalMinutes !== null) {
    const start = parseTimestamp(regular.start);
    const end = parseTimestamp(regular.end);
    if (start && end && end.getTime() > start.getTime()) {
      const startParts = toZonedParts(start, tz);
      const endParts = toZonedParts(end, tz);
      if (startParts.isoDate === isoDate && endParts.isoDate === isoDate) {
        const spanMin = (end.getTime() - start.getTime()) / 60_000;
        if (spanMin >= 60 && spanMin < normalMinutes * 0.8) {
          const pad = (n: number) => String(n).padStart(2, "0");
          const tzTag = tz === "America/New_York" ? "美东" : "港股";
          return {
            label: `${tzTag} ${pad(endParts.hour)}:${pad(endParts.minute)} 提前收盘`,
            hours: spanMin / 60,
            normalHours: normalMinutes / 60,
          };
        }
      }
    }
  }

  // 2. Deterministic holiday early-close schedule for US (Nasdaq/NYSE) and HKEX.
  const parsed = parseIsoDate(isoDate);
  if (!parsed) return null;
  const weekday = isoWeekday(isoDate); // 0=Mon..4=Fri
  if (weekday >= 5) return null;
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));

  if (tz === "America/New_York") {
    if (month === 12 && day === 24) {
      return { label: "平安夜美东 13:00 提前收盘", hours: 3.5, normalHours: 6.5 };
    }
    if (month === 7 && day === 3) {
      return { label: "独立日前夕美东 13:00 提前收盘", hours: 3.5, normalHours: 6.5 };
    }
    // Day after US Thanksgiving (4th Thursday of Nov -> Friday on Nov 23..29).
    if (month === 11 && weekday === 4 && day >= 23 && day <= 29) {
      return { label: "感恩节次日美东 13:00 提前收盘", hours: 3.5, normalHours: 6.5 };
    }
  } else if (tz === "Asia/Hong_Kong") {
    if ((month === 12 && day === 24) || (month === 12 && day === 31)) {
      return { label: "节前港股 12:00 提前收盘半日市", hours: 2.5, normalHours: 5.5 };
    }
  }

  return null;
}

function computeTechnicals(bars: PriceBar[], earlyClose: EarlyCloseInfo | null = null): string[][] {
  const rows: string[][] = [["指标", "数值", "交易日或比较基准"]];
  const last = bars[bars.length - 1];
  for (const days of [10, 20, 60] as const) {
    if (bars.length >= days) {
      const window = bars.slice(-days);
      const avg = mean(window.map((b) => b.Close));
      rows.push([
        `${days} 日均线`,
        formatComma(avg, 2),
        `收盘较均线 ${formatSignedPercent(last.Close / avg - 1)}`,
      ]);
    }
  }
  // Exclude the last session from the breakout and volume benchmarks.
  if (bars.length >= 21) {
    const prior = bars.slice(-21, -1);
    if (prior.every((b) => b.Low !== null && b.Low > 0)) {
      let minBar = prior[0];
      for (let i = 1; i < prior.length; i++) {
        if (prior[i].Low! < minBar.Low!) minBar = prior[i];
      }
      rows.push(["此前 20 日盘中低点", formatComma(minBar.Low!, 2), minBar.date]);
    }
    if (prior.every((b) => b.High !== null && b.High > 0)) {
      let maxBar = prior[0];
      for (let i = 1; i < prior.length; i++) {
        if (prior[i].High! > maxBar.High!) maxBar = prior[i];
      }
      rows.push(["此前 20 日盘中高点", formatComma(maxBar.High!, 2), maxBar.date]);
    }
    const last21 = bars.slice(-21);
    if (last21.every((b) => b.Volume !== null && b.Volume !== undefined && b.Volume > 0)) {
      const baseline = median(prior.map((b) => b.Volume!));
      const rawRatio = last.Volume! / baseline;
      if (earlyClose) {
        rows.push([
          "当日成交量（股，提前收盘半日市）",
          formatComma(last.Volume!, 0),
          `此前 20 日全天中位数 ${formatComma(baseline, 0)} 股的 ${rawRatio.toFixed(2)} 倍（${earlyClose.label}，仅 ${earlyClose.hours.toFixed(1)}/${earlyClose.normalHours.toFixed(1)} 小时，缺分时基准不可直接判定缩量）`,
        ]);
      } else {
        rows.push([
          "当日成交量（股）",
          formatComma(last.Volume!, 0),
          `此前 20 日中位数 ${formatComma(baseline, 0)} 股的 ${rawRatio.toFixed(2)} 倍`,
        ]);
      }
    }
  }
  return rows.length > 1 ? rows : [];
}

function getSessionEnd(metadata: Record<string, unknown>): Date | null {
  const ctp = metadata.currentTradingPeriod;
  if (!isRecord(ctp) || !isRecord(ctp.regular)) return null;
  return parseTimestamp(ctp.regular.end);
}

function getRegularClose(
  metadata: Record<string, unknown>,
  symbol: string,
  started: Date,
  tz: string,
  sessionEnd: Date | null,
): [string | null, number | null] {
  const stamp = parseTimestamp(metadata.regularMarketTime);
  if (!stamp || stamp.getTime() > started.getTime() || metadata.symbol !== symbol) {
    return [null, null];
  }
  const stampParts = toZonedParts(stamp, tz);
  const day = stampParts.isoDate;
  const today = toZonedParts(started, tz).isoDate;
  const endParts = sessionEnd ? toZonedParts(sessionEnd, tz) : null;

  let latest =
    endParts && endParts.isoDate === today && started.getTime() >= sessionEnd!.getTime()
      ? today
      : prevCalendarDay(today);
  while (isoWeekday(latest) >= 5) {
    latest = prevCalendarDay(latest);
  }
  if (day !== latest) {
    return [null, null];
  }

  let closeHour: number;
  let closeMinute: number;
  if (endParts && endParts.isoDate === day) {
    closeHour = endParts.hour;
    closeMinute = endParts.minute;
  } else if (day < today && tz === "America/New_York") {
    // Yahoo rolls currentTradingPeriod to the next session overnight.
    // Without a dated schedule don't infer an early close.
    closeHour = 16;
    closeMinute = 0;
  } else {
    return [null, null];
  }

  // Closing prints may be timestamped a few seconds after the bell.
  if (stampParts.hour !== closeHour || stampParts.minute !== closeMinute) {
    return [null, null];
  }

  let price = safeFloat(metadata.regularMarketPrice);
  if (price === null || price <= 0) {
    return [day, null];
  }
  // Yahoo's decimal midpoint can fall just below a cent tie in binary.
  if (safeFloat(metadata.priceHint) === 2) {
    price = roundHalfUp2(price);
  }
  return [day, price];
}

function parseBarDate(raw: unknown, tz: string): string | null {
  if (raw instanceof Date) {
    if (!Number.isFinite(raw.getTime())) return null;
    return toZonedParts(raw, tz).isoDate;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const dateOnly = parseIsoDate(trimmed);
    if (dateOnly) return dateOnly.iso;
    // Full ISO datetime string with explicit timezone
    if (trimmed.includes("T")) {
      const parsed = new Date(trimmed);
      if (Number.isFinite(parsed.getTime())) {
        return toZonedParts(parsed, tz).isoDate;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Peer Multiples & Consensus Estimates
// ---------------------------------------------------------------------------

function formatMultiple(
  quote: Record<string, unknown>,
  key: "trailingPE" | "forwardPE",
  epsKey: "trailingEps" | "forwardEps",
): string {
  const pe = safeFloat(quote[key]);
  const eps = safeFloat(quote[epsKey]);
  if ((eps !== null && eps <= 0) || (pe !== null && pe < 0)) {
    return "不适用（盈利非正）";
  }
  if (pe !== null && pe > 0) {
    return `${pe.toFixed(2)} 倍`;
  }
  // Only reconstruct a trailing multiple from a same-currency regular quote.
  // Yahoo's forward EPS can refer to a different forecast horizon.
  const price = safeFloat(quote.regularMarketPrice);
  if (
    key === "trailingPE" &&
    eps !== null &&
    eps > 0 &&
    price !== null &&
    price > 0 &&
    quote.currency &&
    quote.currency === quote.financialCurrency &&
    Number.isFinite(price / eps)
  ) {
    return `${(price / eps).toFixed(2)} 倍（现价÷滚动 EPS）`;
  }
  return "暂无";
}

export function detectPeerMultipleAnomaly(
  quote: Record<string, unknown>,
  ratios: Omit<PeerMultiples, "date">,
): string | undefined {
  const fwdPe = ratios.forward_pe;
  if (fwdPe === undefined) return undefined;
  const price = safeFloat(quote.regularMarketPrice);
  const fwdEps = safeFloat(quote.forwardEps);
  const reasons: string[] = [];

  if (price !== null && price > 0 && fwdEps !== null && fwdEps > 0) {
    const implied = price / fwdEps;
    if (Math.abs(implied - fwdPe) / Math.max(implied, fwdPe) > 0.15) {
      reasons.push(
        `数据商预期PE(${fwdPe.toFixed(1)}x)与现价÷远期EPS(${implied.toFixed(1)}x)偏差超15%`,
      );
    }
  }
  if (ratios.pe !== undefined && ratios.pe > 10 && fwdPe < ratios.pe * 0.6 && fwdPe < 14) {
    reasons.push(`预期PE(${fwdPe.toFixed(1)}x)较滚动PE(${ratios.pe.toFixed(1)}x)骤降超40%`);
  }
  const highGrowth = (ratios.revenue_growth ?? 0) >= 0.25;
  const highProfit = (ratios.roe ?? 0) >= 0.25 || (ratios.gross_margin ?? 0) >= 0.55;
  if (highGrowth && highProfit && fwdPe < 12) {
    reasons.push(`高增速高盈利标的预期PE异常偏低(${fwdPe.toFixed(1)}x)`);
  }
  if (reasons.length === 0) return undefined;
  return `${reasons.join("；")}，疑似数据商远期EPS财年错配或拆股/口径异常，须人工或联网复核`;
}

function extractRatios(quote: Record<string, unknown>): Omit<PeerMultiples, "date"> {
  // Skip cross-currency listings: Yahoo can mix quote and statement currencies.
  if (!quote.currency || quote.currency !== quote.financialCurrency) {
    return {};
  }
  const eps = safeFloat(quote.trailingEps);
  const fwdEps = safeFloat(quote.forwardEps);
  const price = safeFloat(quote.regularMarketPrice);
  let pe = safeFloat(quote.trailingPE);
  if (pe === null && eps !== null && eps !== 0 && price !== null && price > 0) {
    pe = price / eps;
  }
  const fwdPe = safeFloat(quote.forwardPE);
  const candidates: Record<"pe" | "forward_pe" | "ev_ebitda" | "ev_sales" | "pb", number | null> = {
    pe: eps !== null && eps <= 0 ? null : pe,
    forward_pe: fwdEps !== null && fwdEps <= 0 ? null : fwdPe,
    ev_ebitda: safeFloat(quote.enterpriseToEbitda),
    ev_sales: safeFloat(quote.enterpriseToRevenue),
    pb: safeFloat(quote.priceToBook),
  };
  const out: Omit<PeerMultiples, "date"> = {};
  for (const [k, v] of Object.entries(candidates) as Array<
    ["pe" | "forward_pe" | "ev_ebitda" | "ev_sales" | "pb", number | null]
  >) {
    if (v !== null && Number.isFinite(v) && v > 0) {
      out[k] = v;
    }
  }
  const fundamentalMap: Record<
    "revenue_growth" | "gross_margin" | "operating_margin" | "roe",
    number | null
  > = {
    revenue_growth: safeFloat(quote.revenueGrowth),
    gross_margin: safeFloat(quote.grossMargins),
    operating_margin: safeFloat(quote.operatingMargins),
    roe: safeFloat(quote.returnOnEquity),
  };
  for (const [k, v] of Object.entries(fundamentalMap) as Array<
    ["revenue_growth" | "gross_margin" | "operating_margin" | "roe", number | null]
  >) {
    if (v !== null && Number.isFinite(v)) {
      out[k] = v;
    }
  }
  if (fwdEps !== null && Number.isFinite(fwdEps) && fwdEps > 0) {
    out.forward_eps = fwdEps;
  }
  const anomaly = detectPeerMultipleAnomaly(quote, out);
  if (anomaly) {
    out.anomaly_note = anomaly;
  }
  return out;
}

function extractAvgValue(rawAvg: unknown): number | null {
  if (isRecord(rawAvg)) {
    return safeFloat(rawAvg.raw);
  }
  return safeFloat(rawAvg);
}

function parseAnnualEstimates(module: unknown): ConsensusEstimate[] {
  if (!isRecord(module) || !Array.isArray(module.trend)) {
    return [];
  }
  const methodology = (asText(module.defaultMethodology) ?? "").toLowerCase();
  const basis =
    methodology === "gaap" ? "GAAP" : methodology === "nongaap" ? "non-GAAP" : "口径未注明";

  const estimates: ConsensusEstimate[] = [];
  for (const item of module.trend) {
    if (!isRecord(item) || (item.period !== "0y" && item.period !== "+1y")) {
      continue;
    }
    let endIso: string | null = null;
    if (item.endDate instanceof Date && Number.isFinite(item.endDate.getTime())) {
      endIso = isoFromDate(item.endDate);
    } else if (typeof item.endDate === "string") {
      endIso = item.endDate;
    }
    const end = parseIsoDate(endIso);
    if (!end) continue;

    const values: {
      eps?: number;
      revenue?: number;
      analysts?: number;
      eps_low?: number;
      eps_high?: number;
      revenue_low?: number;
      revenue_high?: number;
    } = {};
    const currencies = new Set<string>();
    for (const [name, field] of [
      ["earnings", "eps"],
      ["revenue", "revenue"],
    ] as const) {
      const estimate = item[`${name}Estimate`];
      if (!isRecord(estimate)) continue;
      const currency = asText(estimate[`${name}Currency`]);
      if (!currency || !/^[A-Z]{3}$/.test(currency)) continue;
      const val = extractAvgValue(estimate.avg);
      if (val !== null) {
        currencies.add(currency);
        values[field] = field === "eps" ? val : val / 1e6;
        const low = extractAvgValue(estimate.low);
        const high = extractAvgValue(estimate.high);
        if (low !== null) {
          values[field === "eps" ? "eps_low" : "revenue_low"] = field === "eps" ? low : low / 1e6;
        }
        if (high !== null) {
          values[field === "eps" ? "eps_high" : "revenue_high"] =
            field === "eps" ? high : high / 1e6;
        }
        if (field === "eps") {
          const cnt = extractAvgValue(estimate.numberOfAnalysts);
          if (cnt !== null && Number.isInteger(cnt) && cnt > 0) {
            values.analysts = cnt;
          }
        }
      }
    }

    if (currencies.size === 1) {
      const currency = currencies.values().next().value!;
      let label = `Yahoo Finance · ${end.iso} 财年分析师均值`;
      if (values.eps !== undefined) {
        label += `（EPS ${basis}${values.analysts ? `，${values.analysts}位分析师` : ""}）`;
      }
      estimates.push({
        year: end.year,
        currency,
        basis: label,
        ...values,
      });
    }
  }
  estimates.sort((a, b) => a.year - b.year);
  return estimates;
}

// ---------------------------------------------------------------------------
// Market Data Adapter Factory
// ---------------------------------------------------------------------------

export function createMarketDataAdapter(deps: MarketDataAdapterDeps = {}): MarketDataPort {
  const yahoo = deps.yahoo ?? createLiveYahooTransport();
  const sec = deps.sec ?? createFetchSecTransport();
  const clock = deps.clock ?? createSystemClock();

  const cache = new Map<string, { expiresMs: number; value: unknown }>();
  const pending = new Map<string, Promise<unknown>>();

  const getSecAgent = (): string | null => {
    if (typeof deps.secUserAgent === "function") {
      return asText(deps.secUserAgent());
    }
    if (deps.secUserAgent !== undefined) {
      return asText(deps.secUserAgent);
    }
    return asText(process.env.SEC_USER_AGENT);
  };

  async function cached<T>(kind: string, key: string, load: () => Promise<T>): Promise<T> {
    const slot = `${kind}\0${key}`;
    const hit = cache.get(slot);
    if (hit && clock.monotonicMs() < hit.expiresMs) {
      return hit.value as T;
    }
    let promise = pending.get(slot) as Promise<T> | undefined;
    if (!promise) {
      promise = (async () => {
        try {
          const result = await load();
          const isTruthy = Array.isArray(result) ? result.length > 0 : Boolean(result);
          const hasWarning = isRecord(result) && Boolean(result.warning);
          if (isTruthy && !hasWarning) {
            if (cache.size >= CACHE_MAX_ENTRIES && !cache.has(slot)) {
              const oldestKey = cache.keys().next().value;
              if (oldestKey !== undefined) cache.delete(oldestKey);
            }
            cache.set(slot, {
              expiresMs: clock.monotonicMs() + CACHE_TTL_MS,
              value: result,
            });
          }
          return result;
        } finally {
          pending.delete(slot);
        }
      })();
      pending.set(slot, promise);
    }
    return promise;
  }

  function evictInfo(symbol: string): void {
    cache.delete(`info\0${symbol}`);
  }

  async function fetchValidatedInfo(symbol: string): Promise<Record<string, unknown>> {
    return cached("info", symbol, async () => {
      const info = await yahoo.quoteInfo(symbol);
      if (
        !isRecord(info) ||
        asText(info.symbol) !== symbol ||
        asText(info.quoteType) !== "EQUITY"
      ) {
        throw new Error(`Yahoo Finance 未确认股票 ${symbol}`);
      }
      return info;
    });
  }

  async function optionalStatement(
    symbol: string,
    kind: StatementKind,
  ): Promise<StatementTable | null> {
    try {
      return await yahoo.statement(symbol, kind);
    } catch {
      return null;
    }
  }

  async function lookupYahooSearch(key: string): Promise<SearchResult[]> {
    const quotes = await yahoo.search(key);
    const results: SearchResult[] = [];
    for (const quote of quotes) {
      if (!isRecord(quote) || asText(quote.quoteType) !== "EQUITY") {
        continue;
      }
      const name = asText(quote.longname) ?? asText(quote.shortname);
      const rawSymbol = asText(quote.symbol);
      if (!name || !rawSymbol) continue;
      let symbol: string;
      try {
        symbol = normalizeSymbol(rawSymbol);
      } catch {
        continue;
      }
      results.push({
        symbol,
        name,
        market: asText(quote.exchDisp) ?? asText(quote.exchange),
      });
    }
    return results;
  }

  async function search(query: string): Promise<SearchResult[]> {
    let key = query.trim().toUpperCase();
    if (!key || key.length > 100) {
      return [];
    }
    try {
      key = normalizeSymbol(key);
    } catch {
      // free text company name
    }

    const local: SearchResult[] = [];
    for (const [code, name] of Object.entries(KNOWN_NAMES)) {
      if (code.startsWith(key) || name.toUpperCase().includes(key)) {
        const market = code.endsWith(".HK") ? "港股" : "美股";
        local.push({ symbol: code, name, market });
      }
    }
    local.sort((a, b) => Number(a.symbol !== key) - Number(b.symbol !== key));

    if (Object.hasOwn(KNOWN_NAMES, key) || (local.length > 0 && !isAscii(key))) {
      return structuredClone(local);
    }

    let matches: SearchResult[];
    try {
      matches = await cached("search", key, () => lookupYahooSearch(key));
    } catch (err) {
      if (local.length === 0) throw err;
      return structuredClone(local);
    }

    const found = new Map<string, SearchResult>();
    for (const item of [...matches, ...local]) {
      found.set(item.symbol, item);
    }
    const merged = [...found.values()]
      .sort((a, b) => Number(a.symbol !== key) - Number(b.symbol !== key))
      .slice(0, 8);
    return structuredClone(merged);
  }

  async function loadProfile(symbol: string): Promise<ProfileSnapshot> {
    const info = await fetchValidatedInfo(symbol);
    const currency = asText(info.financialCurrency);
    const name = asText(info.longName) ?? asText(info.shortName);
    const market = asText(info.fullExchangeName) ?? asText(info.exchange);
    const industry = asText(info.industry);
    const summary = (asText(info.longBusinessSummary) ?? "").slice(0, 1800);

    const incomplete = !name || !market || !industry || !currency || !summary;
    if (incomplete) {
      evictInfo(symbol);
    }
    if (!name) {
      throw new Error(`Yahoo Finance 无 ${symbol} 公司名`);
    }

    const result: ProfileSnapshot = {
      source: `Yahoo Finance · ${symbol} 公司资料（采集日）`,
      date: clock.today(),
      name,
      market,
      industry,
      currency,
      summary,
      peers: defaultPeers(symbol),
    };
    if (isMemoryProducer(symbol)) {
      result.memory_producer = true;
    }
    if (incomplete) {
      result.warning = "公司资料存在缺项。";
    }
    return result;
  }

  async function loadFinancials(symbol: string): Promise<FinancialSnapshot> {
    const info = await fetchValidatedInfo(symbol);
    const currency = asText(info.financialCurrency);
    if (!currency) {
      evictInfo(symbol);
    }

    const income = await yahoo.statement(symbol, "income_stmt");
    if (!income || collectColumns(income).length === 0) {
      throw new Error(`Yahoo Finance 无 ${symbol} 年度财报`);
    }
    const [cf, balance] = await Promise.all([
      optionalStatement(symbol, "cashflow"),
      optionalStatement(symbol, "balance_sheet"),
    ]);

    const today = clock.today();
    const rows = parseStatementRows(income, cf, balance, today, false);
    if (rows.length === 0) {
      throw new Error(`Yahoo Finance 无 ${symbol} 年度财报`);
    }

    const result: FinancialSnapshot = {
      rows,
      currency,
      date: rows[rows.length - 1].year,
      source: `Yahoo Finance · ${symbol} 年报（供应商期末标签，百万货币单位及百万期末普通股）`,
    };

    let quarters: FinancialRow[] = [];
    const quarterlyIncome = await optionalStatement(symbol, "quarterly_income_stmt");
    if (quarterlyIncome && collectColumns(quarterlyIncome).length > 0) {
      const [qCf, qBalance] = await Promise.all([
        optionalStatement(symbol, "quarterly_cashflow"),
        optionalStatement(symbol, "quarterly_balance_sheet"),
      ]);
      quarters = parseStatementRows(quarterlyIncome, qCf, qBalance, today, true);
      if (quarters.length > 0) {
        result.source += "；Yahoo Finance 季报";
      }
    }

    // SEC fair access requires the operator's actual identifying contact.
    const agent = getSecAgent();
    if (agent && currency === "USD" && !symbol.includes(".")) {
      let history: Awaited<ReturnType<typeof fetchSecStatements>>["history"] = [];
      let filings: Awaited<ReturnType<typeof fetchSecStatements>>["filings"] = [];
      try {
        const secData = await fetchSecStatements(symbol, agent, rows[0], {
          transport: sec,
          today,
        });
        history = secData.history;
        filings = secData.filings;
      } catch {
        // optional backfill cannot block Yahoo
      }

      if (history.length > 0 && rows.length < 10) {
        result.source += `；${rows[0].year} 之前为 SEC Companyfacts 10-K（仅部分字段）`;
        const takeCount = 10 - rows.length;
        const backfilled = history
          .slice(-takeCount)
          .map((row) => ({ ...emptyRequiredFields(), ...row }) as FinancialRow);
        result.rows = [...backfilled, ...rows];
      }

      if (filings.length > 0) {
        result.source += "；SEC Companyfacts 10-Q/10-K 单季数据";
        for (const filing of filings) {
          const end = parseIsoDate(filing.year);
          if (!end) continue;
          // Yahoo may label a 52/53-week fiscal quarter with month-end.
          const match = quarters.find((q) => {
            const qDate = parseIsoDate(q.year);
            return qDate !== null && Math.abs(diffIsoDays(qDate, end)) <= 7;
          });
          if (match) {
            const preservedYear = match.year;
            Object.assign(match, filing, { year: preservedYear });
          } else {
            quarters.push({ ...emptyRequiredFields(), ...filing } as FinancialRow);
          }
        }
        quarters.sort((a, b) => (a.year < b.year ? -1 : a.year > b.year ? 1 : 0));
      }
    }

    if (quarters.length > 0) {
      const trimmed = quarters.slice(-12);
      result.quarters = trimmed;
      result.source += `（单季截至 ${trimmed[trimmed.length - 1].year}，EPS 为每股金额）`;
    }

    // Separate real degradation (`warning` -> Partial) from non-fatal earlier historical gaps
    // (`advisories` -> Completed). For example, recent IPO S-1 filings routinely report 3 years
    // of income/cashflow statements with only 2 years of balance sheets, leaving the oldest year's
    // balance sheet null while recent annuals and post-annual TTM quarters are completely intact.
    const rowHasNull = (r: FinancialRow): boolean => Object.values(r).some((v) => v === null);
    const latestAnnual = rows[rows.length - 1]!;
    const latestAnnualComplete = !rowHasNull(latestAnnual);
    const incompleteAnnualRows = rows.filter(rowHasNull);
    const completeAnnualCount = rows.length - incompleteAnnualRows.length;
    const recentQuarters = result.quarters ?? [];
    let hasCompleteRecentTtm = false;
    for (let end = recentQuarters.length; end >= 4; end--) {
      const win = recentQuarters.slice(end - 4, end);
      if (win[3]!.year <= latestAnnual.year) break;
      if (win.some(rowHasNull)) continue;
      let consecutive = true;
      for (let i = 1; i < win.length; i++) {
        const prev = parseIsoDate(win[i - 1]!.year);
        const curr = parseIsoDate(win[i]!.year);
        if (!prev || !curr) {
          consecutive = false;
          break;
        }
        const gap = diffIsoDays(curr, prev);
        if (gap < 75 || gap > 110) {
          consecutive = false;
          break;
        }
      }
      if (consecutive) {
        hasCompleteRecentTtm = true;
        break;
      }
    }

    const coreDegraded =
      !currency ||
      !latestAnnualComplete ||
      ((rows.length < 2 || completeAnnualCount < 2) && !hasCompleteRecentTtm);

    if (coreDegraded) {
      let warning = "财报币种、期数或字段不足，空值非零。";
      const groups: Array<[string, readonly (keyof FinancialRow)[]]> = [
        ["现金流量表", ["da", "capex", "ocf", "delta_nwc"]],
        ["资产负债表", ["cash", "debt", "shares", "common_equity"]],
      ];
      for (const [label, keys] of groups) {
        if (rows.every((r) => keys.every((k) => r[k] == null))) {
          warning += `${label}数据不可用。`;
        }
      }
      result.warning = warning;
    } else if (incompleteAnnualRows.length > 0 || rows.length < 2) {
      const advisories: string[] = [];
      if (incompleteAnnualRows.length > 0) {
        advisories.push(
          `历史早期年报（${incompleteAnnualRows.map((r) => r.year).join("、")}）部分字段缺失（空值非零），近期核心财报数据完整。`,
        );
      }
      if (rows.length < 2 && hasCompleteRecentTtm) {
        advisories.push(
          `年度财报仅覆盖 ${latestAnnual.year} 一期，但年报后滚动四季（TTM）财报数据完整。`,
        );
      }
      if (advisories.length > 0) {
        result.advisories = advisories;
      }
    }

    return result;
  }

  async function loadPrices(symbol: string): Promise<MarketPrices> {
    // A request started during trading may return after the close.
    const started = clock.now();
    const payload = await yahoo.priceHistory(symbol);
    if (!payload || !Array.isArray(payload.bars) || payload.bars.length === 0) {
      throw new Error(`Yahoo Finance 无 ${symbol} 行情`);
    }

    let rawMeta: unknown = payload.metadata;
    if (payload.getMetadata) {
      try {
        rawMeta = await payload.getMetadata();
      } catch {
        rawMeta = {};
      }
    }
    const metadata: Record<string, unknown> = isRecord(rawMeta) ? rawMeta : {};

    let tz: string | null = null;
    if (payload.timezone && isValidTimeZone(payload.timezone)) {
      tz = payload.timezone;
    }
    const metaZone = asText(metadata.exchangeTimezoneName);
    if (!tz && metaZone && isValidTimeZone(metaZone)) {
      tz = metaZone;
    }
    if (!tz) {
      tz = CN_FIXED_TZ; // Naive daily labels use Beijing dates: don't trust server time.
    }

    const today = toZonedParts(started, tz).isoDate;
    let sessionEnd = getSessionEnd(metadata);
    const [quoteDay, quotePrice] = getRegularClose(metadata, symbol, started, tz, sessionEnd);
    if (sessionEnd && toZonedParts(sessionEnd, tz).isoDate !== today) {
      sessionEnd = null;
    }

    const byDay = new Map<string, PriceBar>();
    const missing = new Map<string, Omit<PriceBar, "Close">>();
    let partial = false;

    for (const rawBar of payload.bars) {
      const day = parseBarDate(rawBar.date, tz);
      if (!day) {
        partial = true;
        continue;
      }
      if (day > today || (day === today && sessionEnd === null)) {
        partial = true;
        continue;
      }
      if (day === today && started.getTime() < sessionEnd!.getTime()) {
        continue; // never mix a running intraday bar with closing prices
      }

      const close = safeFloat(rawBar.Close !== undefined ? rawBar.Close : rawBar.close);
      const baseBar: Omit<PriceBar, "Close"> = {
        date: day,
        Open: safeFloat(rawBar.Open !== undefined ? rawBar.Open : rawBar.open),
        High: safeFloat(rawBar.High !== undefined ? rawBar.High : rawBar.high),
        Low: safeFloat(rawBar.Low !== undefined ? rawBar.Low : rawBar.low),
        Volume: safeFloat(rawBar.Volume !== undefined ? rawBar.Volume : rawBar.volume),
      };

      if (close === null || close <= 0) {
        missing.set(day, baseBar);
        continue;
      }
      // Last valid observation wins; a session counts once in every window.
      if (byDay.has(day)) {
        partial = true;
      }
      byDay.set(day, { ...baseBar, Close: Number(close.toPrecision(8)) });
    }

    // A year of Yahoo bars can end with valid OHLC except for a NaN Close.
    // Require a matching session and price range; never invent a daily bar.
    const maxString = (values: Iterable<string>): string | null => {
      let best: string | null = null;
      for (const v of values) {
        if (best === null || v > best) best = v;
      }
      return best;
    };
    const candidate = quoteDay ? missing.get(quoteDay) : undefined;
    const maxMissing = maxString(missing.keys());
    const maxByDayBefore = maxString(byDay.keys());

    const repaired =
      quoteDay !== null &&
      quotePrice !== null &&
      candidate !== undefined &&
      quoteDay === maxMissing &&
      (maxByDayBefore === null || quoteDay > maxByDayBefore) &&
      candidate.Low !== null &&
      candidate.High !== null &&
      candidate.Low > 0 &&
      candidate.Low <= quotePrice &&
      quotePrice <= candidate.High;

    if (repaired && quoteDay !== null && quotePrice !== null && candidate) {
      byDay.set(quoteDay, { ...candidate, Close: quotePrice });
      missing.delete(quoteDay);
    }

    const sortedDays = [...byDay.keys()].sort();
    const bars = sortedDays.map((day) => byDay.get(day)!);
    const history: [string, number][] = bars.map((bar) => [bar.date, bar.Close]);
    if (history.length === 0) {
      throw new Error(`Yahoo Finance 无 ${symbol} 已收盘价格`);
    }

    const [latest, price] = history[history.length - 1];
    const volumesByMonth = new Map<string, number[]>();
    for (const bar of bars) {
      if (bar.Volume !== null && bar.Volume !== undefined && bar.Volume > 0) {
        const month = bar.date.slice(0, 7);
        let arr = volumesByMonth.get(month);
        if (!arr) {
          arr = [];
          volumesByMonth.set(month, arr);
        }
        arr.push(bar.Volume);
      }
    }
    const monthlyVolume: Record<string, number> = {};
    for (const [month, vols] of volumesByMonth.entries()) {
      monthlyVolume[month] = roundHalfToEven(mean(vols));
    }

    const recent = bars
      .slice(-20)
      .filter(
        (b) =>
          b.Open !== null &&
          b.Open > 0 &&
          b.High !== null &&
          b.High > 0 &&
          b.Low !== null &&
          b.Low > 0 &&
          b.Low <= Math.min(b.Open, b.Close) &&
          Math.max(b.Open, b.Close) <= b.High,
      );

    const currency = asText(metadata.currency);
    let source = `Yahoo Finance · ${symbol} 日线收盘、高低价及成交量（拆股调整，不含股息再投资）`;
    if (repaired) {
      source += `；${latest} 日线缺收盘价，以当日常规交易收盘报价补齐（已核对日内区间）`;
    }

    const earlyClose = detectEarlyCloseSession(latest, tz, metadata);
    const result: MarketPrices = {
      price,
      monthly_volume: monthlyVolume,
      recent,
      currency,
      history,
      technicals: computeTechnicals(bars, earlyClose),
      date: latest,
      source,
    };
    if (earlyClose) {
      result.early_close_note = `${latest} 为${earlyClose.label}（交易时长 ${earlyClose.hours.toFixed(1)}/${earlyClose.normalHours.toFixed(1)} 小时），全天成交量待完整交易日复核。`;
    }

    const warnings: string[] = [];
    const advisories: string[] = [];
    if (!result.currency) {
      warnings.push("行情币种缺失。");
    }
    if (partial) {
      warnings.push("已剔除日期异常、重复或未确认收盘的日线。");
    }
    if (result.early_close_note) {
      advisories.push(result.early_close_note);
    }
    const maxByDay = sortedDays[sortedDays.length - 1];
    const gaps = new Set<string>();
    for (const day of missing.keys()) {
      if (!byDay.has(day)) gaps.add(day);
    }
    if (quoteDay && quoteDay > maxByDay) {
      gaps.add(quoteDay);
    }
    if (gaps.size > 0) {
      const maxGap = maxString(gaps)!;
      warnings.push(
        `${gaps.size} 个交易日缺有效收盘价（最近 ${maxGap}），可用收盘截至 ${latest}。`,
      );
    }
    const todayParsed = parseIsoDate(today);
    const maxByDayParsed = parseIsoDate(maxByDay);
    if (todayParsed && maxByDayParsed && diffIsoDays(todayParsed, maxByDayParsed) > 7) {
      warnings.push(`最近收盘 ${latest} 已超过一周。`);
    }
    if (warnings.length > 0) {
      result.warning = warnings.join("");
    }
    if (advisories.length > 0) {
      result.advisories = advisories;
    }
    return result;
  }

  async function loadConsensus(symbol: string): Promise<ConsensusSnapshot> {
    const info = await fetchValidatedInfo(symbol);
    const metrics: Record<string, number | string | null> = {
      平均目标价: safeFloat(info.targetMeanPrice),
      报价币种: asText(info.currency),
      分析师人数: safeFloat(info.numberOfAnalystOpinions),
      "本财年预期 EPS": safeFloat(info.epsCurrentYear),
      "远期 EPS": safeFloat(info.forwardEps),
    };
    const missingKeys = Object.entries(metrics)
      .filter(([, v]) => v === null)
      .map(([k]) => k);
    const incomplete = missingKeys.length > 0;
    if (incomplete) {
      evictInfo(symbol);
    }

    let estimates: ConsensusEstimate[] = [];
    try {
      const trendModule = await yahoo.earningsTrend(symbol);
      estimates = parseAnnualEstimates(trendModule);
    } catch {
      estimates = [];
    }

    const result: ConsensusSnapshot = {
      source: `Yahoo Finance · ${symbol} 分析师预期（采集日，非公司指引）`,
      date: clock.today(),
      ...metrics,
    };
    const hasUsableCore =
      estimates.length > 0 && (metrics.平均目标价 !== null || metrics["远期 EPS"] !== null);
    if (incomplete) {
      if (hasUsableCore) {
        result.advisories = [
          `市场一致预期部分摘要字段缺失（${missingKeys.join("、")}），已保留年度一致预期明细。`,
        ];
      } else {
        result.warning = "市场预期不完整，未用自主预测补齐。";
      }
    }
    if (estimates.length > 0) {
      result.estimates = estimates;
    }
    return result;
  }

  async function fetchPeers(symbol: string, selection?: readonly string[]): Promise<PeersSnapshot> {
    const code = normalizeSymbol(symbol);
    const codes =
      selection === undefined ? defaultPeers(code) : selection.filter((peer) => peer !== code);

    const settled = await Promise.allSettled(codes.map((c) => fetchValidatedInfo(c)));
    const result: PeersSnapshot = {
      source:
        codes.length > 0
          ? "Yahoo Finance · 公司整体估值倍数，非产品分部估值"
          : "未选出有充分依据的上市同业，不作倍数对照",
      date: clock.today(),
      multiples: {},
    };

    const fetchFailures: string[] = [];
    const advisories: string[] = [];

    for (let i = 0; i < codes.length; i++) {
      const peerCode = codes[i];
      const outcome = settled[i];
      if (outcome.status !== "fulfilled" || !isRecord(outcome.value)) {
        fetchFailures.push(`${peerCode} 行情获取失败`);
        continue;
      }
      const quote = outcome.value;
      const stamp = parseTimestamp(quote.regularMarketTime);
      const trailing = formatMultiple(quote, "trailingPE", "trailingEps");
      const forward = formatMultiple(quote, "forwardPE", "forwardEps");
      if (stamp === null || trailing === "暂无" || forward === "暂无") {
        evictInfo(peerCode);
      }
      if (stamp === null) {
        fetchFailures.push(`${peerCode} 缺少有效行情日期`);
        continue;
      }
      const ratios = extractRatios(quote);
      if (Object.keys(ratios).length === 0 && trailing === "暂无" && forward === "暂无") {
        fetchFailures.push(`${peerCode} 滚动和预期市盈率均缺失`);
        continue;
      }
      const quoteDate = toZonedParts(stamp, CN_FIXED_TZ).isoDate;
      const metricBits: string[] = [];
      if (ratios.revenue_growth !== undefined) {
        metricBits.push(`收入增速 ${formatSignedPercent(ratios.revenue_growth)}`);
      }
      if (ratios.gross_margin !== undefined) {
        metricBits.push(`毛利率 ${(ratios.gross_margin * 100).toFixed(1)}%`);
      }
      if (ratios.roe !== undefined) {
        metricBits.push(`ROE ${(ratios.roe * 100).toFixed(1)}%`);
      }
      const fundSuffix = metricBits.length > 0 ? `（${metricBits.join("，")}）` : "";
      const anomalyTag = ratios.anomaly_note ? `（口径存疑：${ratios.anomaly_note}）` : "";
      if (ratios.anomaly_note) {
        advisories.push(`${peerCode}：${ratios.anomaly_note}`);
      }
      result[peerCode] =
        `${quoteDate} · 滚动市盈率 ${trailing}，预期市盈率 ${forward}${fundSuffix}${anomalyTag}`;
      if (Object.keys(ratios).length > 0) {
        result.multiples[peerCode] = { date: quoteDate, ...ratios };
      }
    }

    if (fetchFailures.length > 0) {
      result.warning = `${fetchFailures.join("；")}。`;
    }
    if (advisories.length > 0) {
      result.advisories = advisories;
    }
    return structuredClone(result);
  }

  return {
    search,
    async fetchProfile(symbol: string): Promise<ProfileSnapshot> {
      const code = normalizeSymbol(symbol);
      return structuredClone(await cached("profile", code, () => loadProfile(code)));
    },
    async fetchFinancials(symbol: string): Promise<FinancialSnapshot> {
      const code = normalizeSymbol(symbol);
      return structuredClone(await cached("financials", code, () => loadFinancials(code)));
    },
    async fetchPrices(symbol: string): Promise<MarketPrices> {
      const code = normalizeSymbol(symbol);
      return structuredClone(await cached("prices", code, () => loadPrices(code)));
    },
    fetchPeers,
    async fetchConsensus(symbol: string): Promise<ConsensusSnapshot> {
      const code = normalizeSymbol(symbol);
      return structuredClone(await cached("consensus", code, () => loadConsensus(code)));
    },
  };
}
