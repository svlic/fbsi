import { describe, expect, it } from "vitest";
import {
  createMarketDataAdapter,
  defaultPeers,
  normalizeSymbol,
  type RawPriceBar,
  type RawPriceHistory,
  roundHalfUp2,
  type SecTransport,
  type StatementKind,
  type StatementTable,
  type YahooTransport,
} from "../src/adapters/market/index.js";
import { type ClockPort, formatBeijingIso } from "../src/ports/index.js";
import {
  ConsensusSnapshotSchema,
  FinancialSnapshotSchema,
  MarketPricesSchema,
  PeersSnapshotSchema,
  ProfileSnapshotSchema,
} from "../src/shared/contracts.js";

// ---------------------------------------------------------------------------
// Offline Test Helpers (zero monkeypatching)
// ---------------------------------------------------------------------------

function createFakeClock(opts?: { now?: Date; monotonicMs?: number }): ClockPort & {
  setNow(d: Date): void;
  advanceMonotonic(ms: number): void;
} {
  let currentNow = opts?.now ?? new Date("2026-12-23T06:50:54Z");
  let mono = opts?.monotonicMs ?? 100_000;
  return {
    now: () => new Date(currentNow.getTime()),
    nowIso: () => formatBeijingIso(currentNow),
    today: () => formatBeijingIso(currentNow).slice(0, 10),
    monotonicMs: () => mono,
    sleep: async () => {},
    setNow(d: Date) {
      currentNow = d;
    },
    advanceMonotonic(ms: number) {
      mono += ms;
    },
  };
}

function createFakeYahoo(overrides: Partial<YahooTransport> = {}): YahooTransport {
  return {
    search: async () => [],
    quoteInfo: async (symbol) => ({ symbol, quoteType: "EQUITY", financialCurrency: "USD" }),
    statement: async () => null,
    priceHistory: async () => null,
    earningsTrend: async () => null,
    ...overrides,
  };
}

function createFakeSec(facts: Record<string, unknown>, ticker = "MU", cik = 42): SecTransport {
  return {
    async fetchJson(url: string, headers: Record<string, string>) {
      expect(headers["User-Agent"]).toBe("Test analyst@example.org");
      if (url.includes("www.sec.gov")) {
        return { "0": { ticker, cik_str: cik } };
      }
      expect(url.endsWith(`CIK${String(cik).padStart(10, "0")}.json`)).toBe(true);
      return { cik, facts: { "us-gaap": facts } };
    },
  };
}

/** Generate `count` consecutive weekday UTC timestamps ending on `endIso` at 00:00 in `America/New_York` (05:00Z in EST). */
function bdateRangeNy(endIso: string, count: number): Date[] {
  const result: Date[] = [];
  const d = new Date(`${endIso}T12:00:00Z`);
  while (result.length < count) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      result.unshift(new Date(d.getTime()));
    }
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return result;
}

function calendarRangeIso(endIso: string, count: number): string[] {
  const result: string[] = [];
  const d = new Date(`${endIso}T00:00:00Z`);
  for (let i = count - 1; i >= 0; i--) {
    const cur = new Date(d.getTime() - i * 86_400_000);
    result.push(cur.toISOString().slice(0, 10));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Symbol normalization & default peers
// ---------------------------------------------------------------------------

describe("symbols & decimal rounding", () => {
  it("normalizes HK zero-padding, share classes, exchange suffixes, and rejects invalid tickers", () => {
    expect(normalizeSymbol("00700.HK")).toBe("0700.HK");
    expect(normalizeSymbol("700.hk")).toBe("0700.HK");
    expect(normalizeSymbol("5.HK")).toBe("0005.HK");
    expect(normalizeSymbol("12345.HK")).toBe("12345.HK");
    expect(normalizeSymbol("BRK.B")).toBe("BRK-B");
    expect(normalizeSymbol("bf.a")).toBe("BF-A");
    expect(normalizeSymbol("RIO.L")).toBe("RIO.L");
    expect(normalizeSymbol(" mU ")).toBe("MU");
    expect(() => normalizeSymbol("")).toThrow("Invalid ticker");
    expect(() => normalizeSymbol("AAPL!")).toThrow("Invalid ticker");
    expect(() => normalizeSymbol("ABCDEFGHIJKLM")).toThrow("Invalid ticker");
  });

  it("resolves default peers for memory, storage, curated, and unknown tickers", () => {
    expect(defaultPeers("MU")).toEqual(["000660.KS", "005930.KS", "SNDK"]);
    expect(defaultPeers("WDC")).toEqual(["MU", "STX", "SNDK"]);
    expect(defaultPeers("NVDA")).toEqual(["AMD", "AVGO", "MRVL", "ARM", "QCOM"]);
    expect(defaultPeers("AMD")).toEqual(["NVDA", "AVGO", "MRVL", "INTC", "ARM", "QCOM"]);
    expect(defaultPeers("0700.HK")).toEqual(["9988.HK", "3690.HK"]);
    expect(defaultPeers("UNKNOWN")).toEqual([]);
  });

  it("roundHalfUp2 avoids IEEE 754 binary midpoint errors", () => {
    expect(roundHalfUp2(773.915)).toBe(773.92);
    expect(roundHalfUp2(1.005)).toBe(1.01);
    expect(roundHalfUp2(2.555)).toBe(2.56);
    expect(roundHalfUp2(10.124)).toBe(10.12);
    expect(roundHalfUp2(100)).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// 21 market-data edge-case scenarios
// ---------------------------------------------------------------------------

describe("MarketDataAdapter — 21 edge-case scenarios", () => {
  // 1. search aliases and ambiguity
  it("1. search resolves Chinese aliases, normalization, and ambiguity", async () => {
    const adapter = createMarketDataAdapter({ yahoo: createFakeYahoo(), secUserAgent: null });
    expect((await adapter.search("美光"))[0].symbol).toBe("MU");
    expect((await adapter.search("英伟"))[0].symbol).toBe("NVDA");
    expect((await adapter.search(" mU "))[0].symbol).toBe("MU");
    expect(await adapter.search("00700.hk")).toEqual(await adapter.search("腾讯"));
    const google = await adapter.search("谷歌");
    expect(new Set(google.map((r) => r.symbol))).toEqual(new Set(["GOOG", "GOOGL"]));
  });

  // 2. search skips malformed quotes
  it("2. search skips malformed upstream Yahoo quotes", async () => {
    const good = { quoteType: "EQUITY", symbol: "ORCL", longname: "Oracle" };
    const quotes = [null, 1, { ...good, symbol: 12 }, { ...good, longname: [1] }, good];
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({ search: async () => quotes }),
      secUserAgent: null,
    });
    expect(await adapter.search("oracle")).toEqual([
      { symbol: "ORCL", name: "Oracle", market: null },
    ]);
  });

  // 3. peer faults only retry bad quotes (6 bad_time cases)
  it.each(["bad", true, -1, Number.NaN, 1e100, {}])(
    "3. peer faults only retry bad/incomplete quotes (bad_time=%j)",
    async (badTime) => {
      const calls: string[] = [];
      const adapter = createMarketDataAdapter({
        yahoo: createFakeYahoo({
          quoteInfo: async (code) => {
            calls.push(code);
            const count = calls.filter((c) => c === code).length;
            const info: Record<string, unknown> = {
              symbol: code,
              quoteType: "EQUITY",
              regularMarketTime: 1704067200,
              trailingPE: 12,
              forwardPE: 9,
            };
            if (count === 1) {
              if (code === "AVGO") info.regularMarketTime = badTime;
              else if (code === "INTC") info.forwardPE = Number.POSITIVE_INFINITY;
            }
            return info;
          },
        }),
        secUserAgent: null,
      });

      const partial = await adapter.fetchPeers("AMD");
      expect(partial.warning).toContain("AVGO");
      expect(partial.AVGO).toBeUndefined();
      expect(String(partial.NVDA).startsWith("2024-01-01 ·")).toBe(true);
      expect(String(partial.INTC)).toContain("12.00 倍");
      expect(String(partial.INTC)).toContain("暂无");

      const recovered = await adapter.fetchPeers("AMD");
      expect(recovered.warning).toBeUndefined();
      expect(recovered.AVGO).toBeDefined();
      expect(calls.filter((c) => c === "NVDA")).toHaveLength(1);
      expect(calls.filter((c) => c === "INTC")).toHaveLength(2);
    },
  );

  // 4. comparables distinguish losses, missing estimates, and quote failures
  it("4. comparables distinguish losses, missing estimates, cross-currency, and empty selection", async () => {
    const perCode: Record<string, Record<string, unknown>> = {
      AMD: { trailingEps: 3, enterpriseToEbitda: 18 },
      AVGO: { trailingEps: -2, forwardPE: 12, priceToBook: 4 },
      XYZ: { trailingEps: 3, financialCurrency: "EUR" },
    };
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        quoteInfo: async (code) => ({
          symbol: code,
          quoteType: "EQUITY",
          regularMarketTime: 1704067200,
          currency: "USD",
          financialCurrency: "USD",
          regularMarketPrice: 90,
          ...perCode[code],
        }),
      }),
      secUserAgent: null,
    });

    const peers = await adapter.fetchPeers("NVDA", ["AMD", "AVGO"]);
    expect(PeersSnapshotSchema.safeParse(peers).success).toBe(true);
    expect(new Set(Object.keys(peers))).toEqual(
      new Set(["source", "date", "multiples", "AMD", "AVGO"]),
    );
    expect(peers.multiples).toEqual({
      AMD: { date: "2024-01-01", pe: 30, ev_ebitda: 18 },
      AVGO: { date: "2024-01-01", forward_pe: 12, pb: 4 },
    });
    expect(String(peers.AMD)).toContain("30.00 倍");
    expect(String(peers.AMD)).toContain("预期市盈率 暂无");
    expect(String(peers.AVGO)).toContain("不适用");
    expect(String(peers.AVGO)).toContain("12.00 倍");

    const other = await adapter.fetchPeers("TEST", ["TEST", "XYZ", "AMD"]);
    expect(other.warning).toContain("XYZ");
    expect(other.TEST).toBeUndefined();
    expect(other.AMD).toBeDefined();

    const empty = await adapter.fetchPeers("NVDA", []);
    expect(new Set(Object.keys(empty))).toEqual(new Set(["source", "date", "multiples"]));
  });

  it("4b. prefers Cash & Short Term Investments, extracts Minority Interest & Operating Income, and covers INTC peers", async () => {
    expect(defaultPeers("INTC")).toEqual(["AMD", "NVDA", "TXN", "TSM", "QCOM"]);
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        quoteInfo: async (symbol) => ({
          symbol,
          quoteType: "EQUITY",
          financialCurrency: "USD",
        }),
        statement: async (_symbol, kind): Promise<StatementTable | null> => {
          if (kind === "income_stmt") {
            return {
              "Total Revenue": { "2025-12-31": 52_853e6 },
              "Net Income": { "2025-12-31": -267e6 },
              EBIT: { "2025-12-31": 2_648e6 },
              "Operating Income": { "2025-12-31": 2_522e6 },
            };
          }
          if (kind === "balance_sheet") {
            return {
              "Cash Cash Equivalents And Short Term Investments": { "2025-12-31": 37_416e6 },
              "Cash And Cash Equivalents": { "2025-12-31": 14_265e6 },
              "Total Debt": { "2025-12-31": 46_585e6 },
              "Minority Interest": { "2025-12-31": 12_079e6 },
              "Ordinary Shares Number": { "2025-12-31": 4_994e6 },
            };
          }
          return null;
        },
      }),
      secUserAgent: null,
    });
    const fin = await adapter.fetchFinancials("INTC");
    expect(fin.rows).toHaveLength(1);
    expect(fin.rows[0]!.cash).toBe(37_416);
    expect(fin.rows[0]!.minority_interest).toBe(12_079);
    expect(fin.rows[0]!.operating_income).toBe(2_522);
  });

  // 5. incomplete company quote does not block refresh
  it("5. incomplete company quote evicts cache and allows refresh for profile & consensus", async () => {
    const quote: Record<string, unknown> = {
      symbol: "MU",
      quoteType: "EQUITY",
      longName: {},
      shortName: "Micron",
      financialCurrency: "USD",
      exchange: "NASDAQ",
      industry: "Semiconductors",
      longBusinessSummary: 17,
      currency: [],
      targetMeanPrice: 45,
      numberOfAnalystOpinions: 4,
      epsCurrentYear: 1,
      forwardEps: 2,
    };
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({ quoteInfo: async () => ({ ...quote }) }),
      secUserAgent: null,
    });

    const profile = await adapter.fetchProfile("MU");
    expect(ProfileSnapshotSchema.safeParse(profile).success).toBe(true);
    expect(profile.name).toBe("Micron");
    expect(profile.warning).toBeTruthy();
    expect(profile.memory_producer).toBe(true);
    expect(profile.peers).toContain("000660.KS");
    expect(profile.peers).toContain("005930.KS");

    quote.longBusinessSummary = "Memory products";
    const refreshedProfile = await adapter.fetchProfile("MU");
    expect(refreshedProfile.summary).toBe("Memory products");
    expect(refreshedProfile.warning).toBeUndefined();

    const warnConsensus = await adapter.fetchConsensus("MU");
    expect(warnConsensus.warning).toBeTruthy();

    quote.currency = "USD";
    const consensus = await adapter.fetchConsensus("MU");
    expect(ConsensusSnapshotSchema.safeParse(consensus).success).toBe(true);
    expect(consensus.报价币种).toBe("USD");
    expect(consensus.estimates).toBeUndefined();
  });

  // 6. consensus requires annual end date and metric currency
  it("6. consensus preserves per-period annual endDate, currency, and methodology", async () => {
    const annual = {
      period: "0y",
      endDate: "2027-01-31",
      earningsEstimate: { earningsCurrency: "USD", avg: { raw: -1.5 } },
      revenueEstimate: { revenueCurrency: "USD", avg: { raw: 42e6 } },
    };
    const trend = [
      {
        ...annual,
        period: "+1y",
        endDate: "2028-01-31",
        earningsEstimate: { avg: { raw: 0 } },
      },
      { ...annual, period: "0q" },
      { ...annual, endDate: "2026-02-29" },
      { ...annual, endDate: null },
      { ...annual, revenueEstimate: { revenueCurrency: "EUR", avg: { raw: 10 } } },
      { ...annual, earningsEstimate: null, revenueEstimate: { avg: { raw: 10 } } },
      annual,
    ];
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        quoteInfo: async () => ({ symbol: "NVDA", quoteType: "EQUITY", currency: "HKD" }),
        earningsTrend: async () => ({ trend, defaultMethodology: "nongaap" }),
      }),
      secUserAgent: null,
    });

    const result = await adapter.fetchConsensus("NVDA");
    expect(ConsensusSnapshotSchema.safeParse(result).success).toBe(true);
    expect(result.estimates).toHaveLength(2);
    const [current, following] = result.estimates!;
    expect(current.year).toBe(2027);
    expect(current.currency).toBe("USD");
    expect(current.eps).toBe(-1.5);
    expect(current.revenue).toBe(42);
    expect(current.basis).toContain("non-GAAP");
    expect(current.basis).toContain("2027-01-31");
    expect(following.year).toBe(2028);
    expect(following.eps).toBeUndefined();
    expect(following.revenue).toBe(42);
    expect(following.currency).toBe("USD");
  });

  // 7. yahoo annual units, signs, and missing values
  it("7. annual financials normalize units to millions, CapEx positive, delta_nwc sign, and drop empty years", async () => {
    const statements: Partial<Record<StatementKind, StatementTable>> = {
      income_stmt: {
        "Total Revenue": { "2025-01-31": 12e6, "2024-01-31": 10e6, "2023-01-31": null },
        "Net Income": { "2025-01-31": -1e6, "2024-01-31": 2e6, "2023-01-31": null },
        EBIT: { "2025-01-31": 0, "2024-01-31": 3e6, "2023-01-31": null },
        "Gross Profit": { "2025-01-31": -2e6, "2024-01-31": null, "2023-01-31": null },
      },
      cashflow: {
        "Capital Expenditure": { "2025-01-31": -2e6 },
        "Change In Working Capital": { "2025-01-31": -1e6 },
        "Operating Cash Flow": { "2025-01-31": 4e6 },
        "Depreciation And Amortization": { "2025-01-31": 1e6 },
      },
      balance_sheet: {
        "Cash And Cash Equivalents": { "2024-01-31": 1e6, "2025-01-31": 2e6 },
        "Total Debt": { "2024-01-31": 0, "2025-01-31": 0 },
        "Ordinary Shares Number": { "2024-01-31": 3e6, "2025-01-31": 4e6 },
        "Common Stock Equity": { "2024-01-31": null, "2025-01-31": 16e6 },
        Inventory: { "2024-01-31": Number.POSITIVE_INFINITY, "2025-01-31": 5e6 },
      },
    };
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        quoteInfo: async () => ({
          symbol: "NVDA",
          quoteType: "EQUITY",
          financialCurrency: "USD",
        }),
        statement: async (_sym, kind) => statements[kind] ?? null,
      }),
      secUserAgent: null,
    });

    const result = await adapter.fetchFinancials("NVDA");
    expect(FinancialSnapshotSchema.safeParse(result).success).toBe(true);
    expect(result.rows).toHaveLength(2);
    const [first, last] = result.rows;
    expect("gross_profit" in first).toBe(false);
    expect("inventory" in first).toBe(false);
    expect(first.year).toBe("2024-01-31");
    expect(first.capex).toBeNull();
    expect(result.warning).toBeTruthy();
    expect(result.date).toBe("2025-01-31");
    expect(last).toEqual({
      year: "2025-01-31",
      revenue: 12,
      gross_profit: -2,
      inventory: 5,
      net_income: -1,
      ebit: 0,
      da: 1,
      capex: 2,
      ocf: 4,
      cash: 2,
      debt: 0,
      shares: 4,
      common_equity: 16,
      delta_nwc: 1,
    });
  });

  // 8. quarters match periods without borrowing annual values
  it("8. quarters match exact periods, keep EPS per share, filter future/bad dates, and isolate quarterly errors", async () => {
    const statements: Partial<Record<StatementKind, StatementTable>> = {
      income_stmt: { Revenue: { "2025-08-31": 50e6 } },
      quarterly_income_stmt: {
        Revenue: { "2025-11-30": 15e6, "2025-08-31": 12e6, bad: 1, "2999-01-31": 1 },
        "Gross Profit": { "2025-11-30": null, "2025-08-31": 4e6, bad: 1, "2999-01-31": 1 },
        EBIT: { "2025-11-30": null, "2025-08-31": 3e6, bad: 1, "2999-01-31": 1 },
        "Net Income": { "2025-11-30": null, "2025-08-31": 2e6, bad: 1, "2999-01-31": 1 },
        "Diluted EPS": { "2025-11-30": 0, "2025-08-31": -0.35, bad: 1, "2999-01-31": 1 },
        "Basic EPS": { "2025-11-30": 1, "2025-08-31": -0.3, bad: 1, "2999-01-31": 1 },
      },
      quarterly_cashflow: {
        "Operating Cash Flow": { "2025-08-31": 5e6 },
        "Capital Expenditure": { "2025-08-31": -2e6 },
        Depreciation: { "2025-08-31": 1e6 },
        "Change In Working Capital": { "2025-08-31": -3e6 },
      },
      quarterly_balance_sheet: {
        "Cash And Cash Equivalents": { "2025-08-31": 9e6 },
        "Total Debt": { "2025-08-31": 0 },
        "Ordinary Shares Number": { "2025-08-31": 6e6 },
      },
    };

    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        statement: async (_sym, kind) => statements[kind] ?? null,
      }),
      secUserAgent: null,
    });
    const result = await adapter.fetchFinancials("MU");
    expect(result.date).toBe("2025-08-31");
    expect(result.rows[0].revenue).toBe(50);
    expect(result.quarters).toHaveLength(2);
    const [first, last] = result.quarters!;
    expect(first).toEqual({
      year: "2025-08-31",
      revenue: 12,
      gross_profit: 4,
      ebit: 3,
      net_income: 2,
      eps: -0.35,
      ocf: 5,
      capex: 2,
      da: 1,
      delta_nwc: 3,
      cash: 9,
      debt: 0,
      shares: 6,
    });
    expect(last.year).toBe("2025-11-30");
    expect(last.eps).toBe(0);
    expect(last.revenue).toBe(15);
    expect(last.cash).toBeNull();
    expect(last.ocf).toBeNull();
    expect(last.net_income).toBeNull();

    // Annual-only fallback when quarterly statement throws
    const annualOnly = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        statement: async (_sym, kind) => {
          if (kind === "income_stmt") return statements.income_stmt!;
          if (kind === "quarterly_income_stmt") throw new Error("TimeoutError");
          return null;
        },
      }),
      secUserAgent: null,
    });
    const annual = await annualOnly.fetchFinancials("MU");
    expect(annual.quarters).toBeUndefined();
    expect(annual.rows).toEqual(result.rows);
  });

  // 9. SEC extends only matching annual history
  it("9. SEC extends only matching annual history and gracefully falls back on mismatch or timeout", async () => {
    const income: StatementTable = {
      Revenue: { "2024-08-31": 10e6, "2025-08-31": 11e6 },
    };
    const baseYahoo = createFakeYahoo({
      statement: async (_sym, kind) => (kind === "income_stmt" ? income : null),
    });
    const yahooOnly = await createMarketDataAdapter({
      yahoo: baseYahoo,
      secUserAgent: null,
    }).fetchFinancials("MU");

    const fact = {
      form: "10-K",
      fp: "FY",
      start: "2022-09-02",
      end: "2023-08-31",
      filed: "2023-10-01",
      val: 8e6,
    };
    const overlap = { ...fact, start: "2023-09-01", end: "2024-08-29", val: 10e6 };
    const facts = {
      Revenues: {
        units: {
          USD: [
            fact,
            overlap,
            { ...fact, filed: "2024-10-01", val: 9e6 },
            { ...fact, filed: "2025-10-01", start: "2023-06-01" },
            { ...fact, filed: "2026-10-01", form: "10-Q" },
          ],
        },
      },
      GrossProfit: { units: { USD: [{ ...fact, val: -1e6 }] } },
      InventoryNet: { units: { USD: [{ ...fact, val: 2e6 }] } },
    };

    const withSec = await createMarketDataAdapter({
      yahoo: baseYahoo,
      sec: createFakeSec(facts),
      secUserAgent: "Test analyst@example.org",
    }).fetchFinancials("MU");
    expect(FinancialSnapshotSchema.safeParse(withSec).success).toBe(true);
    const [old, ...recent] = withSec.rows;
    expect(recent).toEqual(yahooOnly.rows);
    expect(withSec.date).toBe(yahooOnly.date);
    expect(withSec.source).toContain("SEC");
    expect(old.year).toBe("2023-08-31");
    expect([old.revenue, old.gross_profit, old.inventory]).toEqual([9, -1, 2]);
    expect(old.net_income).toBeNull();
    expect(old.ebit).toBeNull();

    // Overlap mismatch -> ignore SEC completely
    overlap.val = 99e6;
    const mismatch = await createMarketDataAdapter({
      yahoo: baseYahoo,
      sec: createFakeSec(facts),
      secUserAgent: "Test analyst@example.org",
    }).fetchFinancials("MU");
    expect(mismatch).toEqual(yahooOnly);

    // SEC timeout -> fallback to Yahoo seamlessly
    const timeoutSec: SecTransport = {
      fetchJson: async () => {
        throw new Error("SEC unavailable");
      },
    };
    const timedOut = await createMarketDataAdapter({
      yahoo: baseYahoo,
      sec: timeoutSec,
      secUserAgent: "Test analyst@example.org",
    }).fetchFinancials("MU");
    expect(timedOut).toEqual(yahooOnly);
  });

  // 10. SEC latest quarter reaches report without mixing YTD
  it("10. SEC derives Q4 (FY-9M) and Q2 cashflow (6M-Q1), respects 10-Q/A revisions, and never differences EPS", async () => {
    const yahoo = createFakeYahoo({
      statement: async (_sym, kind): Promise<StatementTable | null> => {
        if (kind === "income_stmt") return { Revenue: { "2024-08-31": 40e6 } };
        if (kind === "quarterly_income_stmt") {
          return {
            Revenue: { "2024-11-30": 9e6 },
            EBIT: { "2024-11-30": 2e6 },
          };
        }
        return null;
      },
    });
    const fy = {
      form: "10-K",
      fp: "FY",
      start: "2023-09-01",
      end: "2024-08-31",
      filed: "2024-10-01",
      val: 40e6,
    };
    const nine = {
      ...fy,
      form: "10-Q",
      fp: "Q3",
      end: "2024-05-31",
      filed: "2024-07-01",
      val: 28e6,
    };
    const q1 = {
      ...nine,
      fp: "Q1",
      start: "2024-09-01",
      end: "2024-11-28",
      filed: "2024-12-20",
      val: 10e6,
    };
    const half = { ...q1, fp: "Q2", end: "2025-02-28", filed: "2025-03-20", val: 25e6 };
    const q2 = { ...half, start: "2024-11-29", val: 14e6 };
    const revised = { ...q2, form: "10-Q/A", filed: "2025-04-02", val: 16e6 };

    const facts = {
      Revenues: {
        units: {
          USD: [fy, nine, q1, half, q2, revised, { ...q2, filed: "2099-01-01", val: 99e6 }],
        },
      },
      NetCashProvidedByUsedInOperatingActivities: {
        units: {
          USD: [
            { ...q1, val: 5e6 },
            { ...half, val: 3e6 },
          ],
        },
      },
      EarningsPerShareDiluted: {
        units: {
          "USD/shares": [
            { ...q1, val: 1.2 },
            { ...half, val: 3 },
          ],
        },
      },
      CashAndCashEquivalentsAtCarryingValue: {
        units: { USD: [{ ...half, val: 8e6 }] },
      },
    };

    const result = await createMarketDataAdapter({
      yahoo,
      sec: createFakeSec(facts),
      secUserAgent: "Test analyst@example.org",
    }).fetchFinancials("MU");
    expect(FinancialSnapshotSchema.safeParse(result).success).toBe(true);
    expect(result.quarters).toHaveLength(3);
    const [fourth, first, latest] = result.quarters!;
    expect(fourth.revenue).toBe(12);
    expect(result.rows[result.rows.length - 1].revenue).toBe(40);
    expect([first.revenue, first.ebit, first.eps]).toEqual([10, 2, 1.2]);
    expect(latest.year).toBe("2025-02-28");
    expect(latest.revenue).toBe(16);
    expect(latest.ocf).toBe(-2);
    expect(latest.cash).toBe(8);
    expect(latest.eps).toBeUndefined();
    expect(result.source).toContain("10-Q");
  });

  // 11. statement fault keeps income and other statement
  it.each(["cashflow", "balance_sheet", "both"] as const)(
    "11. statement fault (%s) keeps income and other statements and recovers on retry",
    async (missingMode) => {
      let missing: "cashflow" | "balance_sheet" | "both" | null = missingMode;
      const adapter = createMarketDataAdapter({
        yahoo: createFakeYahoo({
          statement: async (_sym, kind): Promise<StatementTable | null> => {
            if (kind === "income_stmt") {
              return {
                Revenue: { "2024": 1e6, "2025": 2e6 },
                "Net Income": { "2024": 0, "2025": 1e6 },
                EBIT: { "2024": 0, "2025": 1e6 },
              };
            }
            if (kind === "cashflow") {
              if (missing === "cashflow" || missing === "both") throw new Error("TimeoutError");
              return {
                "Operating Cash Flow": { "2024": 3e6, "2025": 3e6 },
                Depreciation: { "2024": 0, "2025": 0 },
                "Capital Expenditure": { "2024": -1e6, "2025": -1e6 },
              };
            }
            if (kind === "balance_sheet") {
              if (missing === "balance_sheet" || missing === "both")
                throw new Error("RuntimeError");
              return {
                "Total Debt": { "2024": 0, "2025": 0 },
                "Cash And Cash Equivalents": { "2024": 1e6, "2025": 1e6 },
                "Ordinary Shares Number": { "2024": 2e6, "2025": 2e6 },
              };
            }
            return null;
          },
        }),
        secUserAgent: null,
      });

      const result = await adapter.fetchFinancials("MU");
      const [first, last] = result.rows;
      expect([first.net_income, last.revenue]).toEqual([0, 2]);
      expect(result.warning?.includes("现金流量表")).toBe(missingMode !== "balance_sheet");
      expect(result.warning?.includes("资产负债表")).toBe(missingMode !== "cashflow");
      expect(last.ocf).toBe(missingMode === "balance_sheet" ? 3 : null);
      expect(last.debt).toBe(missingMode === "cashflow" ? 0 : null);

      missing = null;
      const recovered = await adapter.fetchFinancials("MU");
      expect(recovered.warning).toBeUndefined();
    },
  );

  // 12. income statement is required
  it.each<StatementTable | null>([null, {}, { OtherLine: { "2025": 1 } }])(
    "12. income statement is required (income=%j)",
    async (income) => {
      const adapter = createMarketDataAdapter({
        yahoo: createFakeYahoo({
          statement: async (_sym, kind) => (kind === "income_stmt" ? income : null),
        }),
        secUserAgent: null,
      });
      await expect(adapter.fetchFinancials("MU")).rejects.toThrow("年度财报");
    },
  );

  // Fixture builder for tests 13, 14, 15 (missing_close)
  function buildMissingCloseFixture() {
    const clock = createFakeClock({ now: new Date("2026-12-23T06:50:54Z") });
    const dates = bdateRangeNy("2026-12-22", 10);
    const bars: RawPriceBar[] = dates.map((d, idx) => ({
      date: d,
      Close: idx === 9 ? Number.NaN : 800,
      Open: 758,
      Low: 747,
      High: 810,
      Volume: idx === 9 ? 30 : 10,
    }));
    const metadata: Record<string, unknown> = {
      currency: "USD",
      symbol: "MU",
      priceHint: 2,
      regularMarketTime: new Date("2026-12-22T21:00:01Z"),
      regularMarketPrice: 773.915,
      fulldayPrice: 774.2,
      currentTradingPeriod: { regular: { end: new Date("2026-12-23T21:00:00Z") } },
    };
    const history: RawPriceHistory = {
      bars,
      timezone: "America/New_York",
      metadata,
    };
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({ priceHistory: async () => history }),
      clock,
      secUserAgent: null,
    });
    return { clock, bars, metadata, history, adapter };
  }

  // 13. repair missing close before computing windows
  it("13. repairs missing latest close with exact half-up rounding before computing windows", async () => {
    const { bars, adapter, clock } = buildMissingCloseFixture();
    const result = await adapter.fetchPrices("MU");
    expect(MarketPricesSchema.safeParse(result).success).toBe(true);
    expect(result.history[result.history.length - 1]).toEqual(["2026-12-22", 773.92]);
    expect(result.recent![result.recent!.length - 1].Close).toBe(773.92);
    expect(result.monthly_volume).toEqual({ "2026-12": 12 });
    expect(result.technicals![1][1]).toBe("797.39");
    expect(result.source).toContain("常规交易");
    expect(result.warning).toBeUndefined();

    // Expire cache and verify valid Close is never overwritten
    clock.advanceMonotonic(400_000);
    bars[bars.length - 1].Close = 775;
    expect((await adapter.fetchPrices("MU")).price).toBe(775);

    // Expire cache and replace last bar date with invalid Date (NaT) -> warns about 2026-12-22 gap
    clock.advanceMonotonic(400_000);
    bars[bars.length - 1].date = new Date(Number.NaN);
    const withNaT = await adapter.fetchPrices("MU");
    expect(withNaT.price).toBe(800);
    expect(withNaT.warning).toContain("2026-12-22");
  });

  // 14. reject unconfirmed close and retry (8 invalid overrides)
  it.each<Record<string, unknown>>([
    { regularMarketTime: new Date("2026-12-22T20:59:00Z") },
    { regularMarketTime: new Date("2026-12-22T22:00:00Z") },
    { regularMarketTime: new Date("2026-12-21T21:00:00Z") },
    { regularMarketTime: new Date("2026-12-23T21:00:00Z") },
    { regularMarketTime: new Date(Number.NaN) },
    { regularMarketPrice: Number.POSITIVE_INFINITY },
    { regularMarketPrice: 820 },
    { symbol: "NVDA" },
  ])("14. rejects unconfirmed close and does not cache warning result (%j)", async (override) => {
    let calls = 0;
    const { metadata, history, clock } = buildMissingCloseFixture();
    Object.assign(metadata, override);
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        priceHistory: async () => {
          calls += 1;
          return history;
        },
      }),
      clock,
      secUserAgent: null,
    });

    const result = await adapter.fetchPrices("MU");
    expect(result.history[result.history.length - 1]).toEqual(["2026-12-21", 800]);
    expect(result.warning).toContain("2026-12-22");
    expect(result.warning).toContain("2026-12-21");
    expect(result.warning).not.toContain("币种");
    expect(result.warning).not.toContain("一周");

    // Verify result was NOT cached (second call invokes transport again)
    await adapter.fetchPrices("MU");
    expect(calls).toBe(2);
  });

  // 15. repair respects request start and regular session end
  it("15. close repair respects request start time and regular session end", async () => {
    const { metadata, history, clock } = buildMissingCloseFixture();
    metadata.regularMarketTime = 1797973201; // 2026-12-22T21:00:01Z
    (metadata.currentTradingPeriod as { regular: { end: unknown } }).regular.end = 1797973200; // 2026-12-22T21:00:00Z

    for (const [moment, expected] of [
      ["20:59:59", 800],
      ["21:00:00", 800],
      ["21:00:02", 773.92],
    ] as const) {
      clock.setNow(new Date(`2026-12-22T${moment}Z`));
      const adapter = createMarketDataAdapter({
        yahoo: createFakeYahoo({ priceHistory: async () => history }),
        clock,
        secUserAgent: null,
      });
      expect((await adapter.fetchPrices("MU")).price).toBe(expected);
    }
  });

  // 16. prices exclude unconfirmed close and nonfinite values
  it("16. prices exclude unconfirmed today bar and non-finite close", async () => {
    const clock = createFakeClock({ now: new Date("2026-12-23T18:00:00Z") });
    const days = ["2026-12-21", "2026-12-22", "2026-12-23"];
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        priceHistory: async () => ({
          timezone: "America/New_York",
          metadata: { currency: "USD" },
          bars: [
            { date: days[0], Close: 120 },
            { date: days[1], Close: Number.NaN },
            { date: days[2], Close: 130 },
          ],
        }),
      }),
      clock,
      secUserAgent: null,
    });

    const result = await adapter.fetchPrices("NVDA");
    expect(result.history).toEqual([[days[0], 120]]);
    expect([result.date, result.price]).toEqual(result.history[result.history.length - 1]);
    expect(result.technicals).toEqual([]);
  });

  // 17. unavailable price metadata keeps only past days
  it.each<unknown>([
    null,
    [],
    { currency: [], currentTradingPeriod: null },
    { currentTradingPeriod: { regular: 1 } },
    new Error("TimeoutError"),
  ])("17. unavailable price metadata keeps only past days and is not cached (%j)", async (meta) => {
    let calls = 0;
    const clock = createFakeClock({ now: new Date("2026-12-23T18:00:00Z") });
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        priceHistory: async () => {
          calls += 1;
          return {
            timezone: "America/New_York",
            bars: [
              { date: "2026-12-22", Close: 10 },
              { date: "2026-12-23", Close: 20 },
            ],
            getMetadata: () => {
              if (meta instanceof Error) throw meta;
              return meta;
            },
          };
        },
      }),
      clock,
      secUserAgent: null,
    });

    const result = await adapter.fetchPrices("MU");
    expect(result.price).toBe(10);
    expect(result.currency).toBeNull();
    expect(result.warning).toBeTruthy();

    await adapter.fetchPrices("MU");
    expect(calls).toBe(2);
  });

  // 18. only confirmed same-session close in exchange timezone
  it("18. accepts today bar only for confirmed same-session close in exchange timezone (Pacific/Kiritimati)", async () => {
    // 2026-12-23T12:00:00Z is 2026-12-24T02:00:00+14:00 in Pacific/Kiritimati!
    const now = new Date("2026-12-23T12:00:00Z");
    const clock = createFakeClock({ now });
    // Midnight in Pacific/Kiritimati on 2026-12-24 is 2026-12-23T10:00:00Z
    const todayMidnight = new Date("2026-12-23T10:00:00Z");
    const yesterdayMidnight = new Date("2026-12-22T10:00:00Z");

    const runWithEnd = async (end: unknown) => {
      const adapter = createMarketDataAdapter({
        yahoo: createFakeYahoo({
          priceHistory: async () => ({
            timezone: "Pacific/Kiritimati",
            metadata: {
              currency: "USD",
              currentTradingPeriod: { regular: { end } },
            },
            bars: [
              { date: yesterdayMidnight, Close: 10 },
              { date: todayMidnight, Close: 20 },
            ],
          }),
        }),
        clock,
        secUserAgent: null,
      });
      return (await adapter.fetchPrices("MU")).price;
    };

    for (const badEnd of [
      yesterdayMidnight,
      new Date(now.getTime() + 10 * 60_000),
      1e100,
      new Date(Number.NaN),
    ]) {
      expect(await runWithEnd(badEnd)).toBe(10);
    }

    for (const goodEnd of [todayMidnight, Math.floor(todayMidnight.getTime() / 1000)]) {
      expect(await runWithEnd(goodEnd)).toBe(20);
    }
  });

  // 19. bad and duplicate bars do not extend windows
  it("19. bad, future, non-numeric, and duplicate bars do not extend windows and trigger warning", async () => {
    let calls = 0;
    const clock = createFakeClock({ now: new Date("2026-12-23T12:00:00Z") });
    const days = calendarRangeIso("2026-12-23", 10); // days[9] === today in UTC
    const reversedDays = days.slice().reverse();
    const closes: unknown[] = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 88, -1, 90, 91, 92, true];
    const barDates: unknown[] = [
      ...reversedDays,
      days[2],
      days[2],
      new Date(Number.NaN),
      "bad",
      "2026-12-24",
      days[1],
    ];
    const bars: RawPriceBar[] = barDates.map((d, i) => ({ date: d, Close: closes[i] }));

    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        priceHistory: async () => {
          calls += 1;
          return { timezone: "UTC", metadata: { currency: "USD" }, bars };
        },
      }),
      clock,
      secUserAgent: null,
    });

    const result = await adapter.fetchPrices("MU");
    expect(result.history.map(([, p]) => p)).toEqual([19, 18, 88, 16, 15, 14, 13, 12, 11]);
    expect(result.technicals).toEqual([]);
    expect(result.warning).toBeTruthy();

    await adapter.fetchPrices("MU");
    expect(calls).toBe(2);
  });

  // 20. price windows exclude today and use prior volume
  it("20. price windows exclude unconfirmed today bar and compute prior-20d breakout & median volume", async () => {
    const clock = createFakeClock({ now: new Date("2026-12-23T06:00:00Z") }); // 2026-12-23 in CN
    const days = calendarRangeIso("2026-12-23", 22);
    const closes = [...Array.from({ length: 21 }, (_, i) => 10 + i), 900];
    const opens = [...Array.from({ length: 21 }, (_, i) => 10 + i), 900];
    const highs = [...Array.from({ length: 20 }, (_, i) => 11 + i), 60, 905];
    const lows = [...Array.from({ length: 20 }, (_, i) => 9 + i), 3, 2];
    const volumes: number[] = [...Array.from({ length: 20 }, (_, i) => 1 + i), 42, 1000];

    const bars: RawPriceBar[] = days.map((d, i) => ({
      date: d,
      Close: closes[i],
      Open: opens[i],
      High: highs[i],
      Low: lows[i],
      Volume: volumes[i],
    }));

    const makeAdapter = () =>
      createMarketDataAdapter({
        yahoo: createFakeYahoo({
          priceHistory: async () => ({
            metadata: { currency: "USD" },
            bars,
          }),
        }),
        clock,
        secUserAgent: null,
      });

    const snapshot = await makeAdapter().fetchPrices("MU");
    expect(snapshot.recent).toHaveLength(20);
    expect(snapshot.recent![19].Close).toBe(30);
    expect(Math.max(...Object.values(snapshot.monthly_volume!))).toBeLessThanOrEqual(42);
    const rows = snapshot.technicals!;
    expect(rows.slice(1).map((r) => r[1])).toEqual(["25.50", "20.50", "9.00", "30.00", "42"]);
    expect(rows[3][2]).toBe(days[0]);
    expect(rows[rows.length - 1][2]).toContain("4.00 倍");

    bars[4].Volume = Number.NaN;
    const withoutVol = await makeAdapter().fetchPrices("MU");
    expect(withoutVol.technicals).toEqual(rows.slice(0, -1));
  });

  // 21. errors are not cached
  it("21. errors are not cached, concurrent calls deduplicate, clones isolate mutations, and TTL expires at 300s", async () => {
    const clock = createFakeClock({ monotonicMs: 100_000 });
    let incomeCalls = 0;

    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        quoteInfo: async (sym) => ({
          symbol: sym,
          quoteType: "EQUITY",
          financialCurrency: "USD",
        }),
        statement: async (_sym, kind): Promise<StatementTable | null> => {
          if (kind === "income_stmt") {
            incomeCalls += 1;
            if (incomeCalls === 1) {
              throw new Error("TimeoutError");
            }
            // Yield microtask so concurrent callers share in-flight promise
            await Promise.resolve();
            return {
              "Total Revenue": { "2024-08-31": 10e6, "2025-08-31": 12e6 },
              "Net Income": { "2024-08-31": 2e6, "2025-08-31": 3e6 },
              EBIT: { "2024-08-31": 3e6, "2025-08-31": 4e6 },
            };
          }
          if (kind === "cashflow") {
            return {
              "Depreciation And Amortization": { "2024-08-31": 1e6, "2025-08-31": 1e6 },
              "Capital Expenditure": { "2024-08-31": -1e6, "2025-08-31": -1e6 },
              "Operating Cash Flow": { "2024-08-31": 3e6, "2025-08-31": 4e6 },
            };
          }
          if (kind === "balance_sheet") {
            return {
              "Cash And Cash Equivalents": { "2024-08-31": 5e6, "2025-08-31": 6e6 },
              "Total Debt": { "2024-08-31": 2e6, "2025-08-31": 2e6 },
              "Ordinary Shares Number": { "2024-08-31": 1e6, "2025-08-31": 1e6 },
            };
          }
          return null;
        },
      }),
      clock,
      secUserAgent: null,
    });

    await expect(adapter.fetchFinancials("MU")).rejects.toThrow("TimeoutError");
    expect(incomeCalls).toBe(1);

    const [first, second] = await Promise.all([
      adapter.fetchFinancials("mu"),
      adapter.fetchFinancials("MU"),
    ]);
    expect(incomeCalls).toBe(2);
    expect(first.warning).toBeUndefined();

    // Mutate returned clone -> must not affect sibling or cached value
    first.rows.length = 0;
    clock.advanceMonotonic(299_000);
    const cachedHit = await adapter.fetchFinancials("MU");
    expect(second.rows).toHaveLength(2);
    expect(cachedHit.rows).toHaveLength(2);
    expect(incomeCalls).toBe(2);

    // Advance past 300s TTL -> triggers refresh
    clock.advanceMonotonic(1_000);
    await adapter.fetchFinancials("MU");
    expect(incomeCalls).toBe(3);
  });

  it("22. flags US holiday early-close sessions (Dec 24 half-day) so volume is not misread as weak", async () => {
    const clock = createFakeClock({ now: new Date("2026-12-25T08:00:00Z") });
    const days = calendarRangeIso("2026-12-24", 21); // ends on 2026-12-24 (US Christmas Eve)
    const bars: RawPriceBar[] = days.map((d, i) => ({
      date: d,
      Open: 470 + i,
      High: 480 + i,
      Low: 465 + i,
      Close: 475 + i,
      Volume: i === days.length - 1 ? 9_152_000 : 24_591_350,
    }));

    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        priceHistory: async () => ({
          timezone: "America/New_York",
          metadata: { currency: "USD", exchangeTimezoneName: "America/New_York" },
          bars,
        }),
      }),
      clock,
      secUserAgent: null,
    });

    const prices = await adapter.fetchPrices("AMD");
    expect(prices.early_close_note).toContain("平安夜");
    expect(prices.early_close_note).toContain("13:00");
    const volRow = prices.technicals!.find((r) => r[0].includes("成交量"));
    expect(volRow?.[0]).toContain("提前收盘半日市");
    expect(volRow?.[2]).toContain("0.37 倍");
    expect(volRow?.[2]).toContain("不可直接判定缩量");
  });

  it("23. extracts peer growth/margin/ROE fundamentals and consensus analyst counts & ranges", async () => {
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        quoteInfo: async (symbol) => ({
          symbol,
          quoteType: "EQUITY",
          currency: "USD",
          financialCurrency: "USD",
          regularMarketTime: 1704067200,
          regularMarketPrice: 120,
          trailingPE: 25,
          forwardPE: 18,
          revenueGrowth: 0.45,
          grossMargins: 0.72,
          operatingMargins: 0.55,
          returnOnEquity: 0.85,
          targetMeanPrice: 150,
          numberOfAnalystOpinions: 40,
          epsCurrentYear: 5.0,
          forwardEps: 7.0,
        }),
        earningsTrend: async () => ({
          defaultMethodology: "nonGAAP",
          trend: [
            {
              period: "+1y",
              endDate: "2027-12-31",
              earningsEstimate: {
                avg: 17.65,
                low: 14.5,
                high: 21.0,
                numberOfAnalysts: 42,
                earningsCurrency: "USD",
              },
              revenueEstimate: {
                avg: 96_000e6,
                low: 85_000e6,
                high: 105_000e6,
                revenueCurrency: "USD",
              },
            },
          ],
        }),
      }),
      secUserAgent: null,
    });

    const peers = await adapter.fetchPeers("AMD", ["NVDA"]);
    expect(peers.multiples.NVDA?.gross_margin).toBeCloseTo(0.72, 4);
    expect(peers.multiples.NVDA?.revenue_growth).toBeCloseTo(0.45, 4);
    expect(peers.multiples.NVDA?.roe).toBeCloseTo(0.85, 4);
    expect(String(peers.NVDA)).toContain("毛利率 72.0%");

    const consensus = await adapter.fetchConsensus("AMD");
    expect(consensus.estimates?.[0]?.analysts).toBe(42);
    expect(consensus.estimates?.[0]?.eps_low).toBe(14.5);
    expect(consensus.estimates?.[0]?.eps_high).toBe(21.0);
    expect(consensus.estimates?.[0]?.basis).toContain("42位分析师");
  });

  it("24. extracts total_assets, receivables, payables and flags anomalous vendor peer forwardPE", async () => {
    const adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        quoteInfo: async (symbol) => {
          if (symbol === "NVDA") {
            return {
              symbol: "NVDA",
              quoteType: "EQUITY",
              currency: "USD",
              financialCurrency: "USD",
              regularMarketTime: 1704067200,
              regularMarketPrice: 135,
              trailingPE: 15.23,
              forwardPE: 8.52,
              forwardEps: 5.5,
              revenueGrowth: 1.032,
              grossMargins: 0.749,
              returnOnEquity: 1.174,
            };
          }
          return {
            symbol,
            quoteType: "EQUITY",
            currency: "USD",
            financialCurrency: "USD",
            regularMarketTime: 1704067200,
            regularMarketPrice: 200,
          };
        },
        statement: async (
          _symbol,
          kind,
        ): Promise<Record<string, Record<string, unknown>> | null> => {
          if (kind === "income_stmt") {
            return {
              "Total Revenue": { "2025-12-31": 34_639e6 },
              "Gross Profit": { "2025-12-31": 18_500e6 },
              "Operating Income": { "2025-12-31": 3_694e6 },
              EBIT: { "2025-12-31": 4_272e6 },
              "Net Income": { "2025-12-31": 4_335e6 },
            };
          }
          if (kind === "balance_sheet") {
            return {
              "Total Assets": { "2025-12-31": 76_852e6 },
              "Common Stock Equity": { "2025-12-31": 62_997e6 },
              "Accounts Receivable": { "2025-12-31": 6_200e6 },
              Inventory: { "2025-12-31": 5_734e6 },
              "Accounts Payable": { "2025-12-31": 2_800e6 },
              "Cash Cash Equivalents And Short Term Investments": { "2025-12-31": 10_550e6 },
              "Total Debt": { "2025-12-31": 3_217e6 },
              "Ordinary Shares Number": { "2025-12-31": 1_630e6 },
            };
          }
          if (kind === "cashflow") {
            return {
              "Operating Cash Flow": { "2025-12-31": 7_709e6 },
              "Capital Expenditure": { "2025-12-31": -974e6 },
              "Depreciation And Amortization": { "2025-12-31": 3_115e6 },
            };
          }
          return null;
        },
      }),
      secUserAgent: null,
    });

    const fin = await adapter.fetchFinancials("AMD");
    expect(fin.rows[0]?.total_assets).toBeCloseTo(76_852, 2);
    expect(fin.rows[0]?.receivables).toBeCloseTo(6_200, 2);
    expect(fin.rows[0]?.payables).toBeCloseTo(2_800, 2);

    const peers = await adapter.fetchPeers("AMD", ["NVDA"]);
    expect(peers.multiples.NVDA?.forward_eps).toBeCloseTo(5.5, 4);
    expect(peers.multiples.NVDA?.anomaly_note).toContain("高增速高盈利标的预期PE异常偏低");
    expect(String(peers.NVDA)).toContain("口径存疑");
    expect(peers.warning).toBeUndefined();
    expect(peers.advisories?.some((a) => a.includes("NVDA"))).toBe(true);
  });

  it("24. emits advisories instead of Partial warning when only earliest historical year lacks balance sheet (IPO S-1 pattern) or when post-annual TTM is complete", async () => {
    // SPCX-like S-1 filing: 3 years of income/cashflow (2023-2025), 2 years of balance sheet (2024-2025)
    const s1Statements: Partial<Record<StatementKind, StatementTable>> = {
      income_stmt: {
        "Total Revenue": { "2023-12-31": 10_387e6, "2024-12-31": 14_015e6, "2025-12-31": 18_674e6 },
        "Net Income": { "2023-12-31": -4_628e6, "2024-12-31": 791e6, "2025-12-31": -4_937e6 },
        EBIT: { "2023-12-31": -3_298e6, "2024-12-31": 1_822e6, "2025-12-31": -2_274e6 },
      },
      cashflow: {
        "Operating Cash Flow": {
          "2023-12-31": 4_520e6,
          "2024-12-31": 5_776e6,
          "2025-12-31": 6_785e6,
        },
        "Capital Expenditure": {
          "2023-12-31": -4_415e6,
          "2024-12-31": -11_163e6,
          "2025-12-31": -20_906e6,
        },
        "Depreciation And Amortization": {
          "2023-12-31": 2_635e6,
          "2024-12-31": 3_824e6,
          "2025-12-31": 6_701e6,
        },
      },
      balance_sheet: {
        "Cash Cash Equivalents And Short Term Investments": {
          "2024-12-31": 12_185e6,
          "2025-12-31": 24_747e6,
        },
        "Total Debt": { "2024-12-31": 14_175e6, "2025-12-31": 23_318e6 },
        "Ordinary Shares Number": { "2024-12-31": 13_075.87e6, "2025-12-31": 13_075.87e6 },
      },
    };

    const s1Adapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        quoteInfo: async () => ({
          symbol: "SPCX",
          quoteType: "EQUITY",
          financialCurrency: "USD",
        }),
        statement: async (_sym, kind) => s1Statements[kind] ?? null,
      }),
      secUserAgent: null,
    });

    const spcxFin = await s1Adapter.fetchFinancials("SPCX");
    expect(FinancialSnapshotSchema.safeParse(spcxFin).success).toBe(true);
    expect(spcxFin.rows).toHaveLength(3);
    expect(spcxFin.rows[0]?.cash).toBeNull();
    expect(spcxFin.warning).toBeUndefined();
    expect(spcxFin.advisories?.some((a) => a.includes("2023-12-31"))).toBe(true);

    // 1-year IPO with complete 4-quarter post-annual TTM -> also advisory, NOT Partial warning
    const ipoStatements: Partial<Record<StatementKind, StatementTable>> = {
      income_stmt: {
        "Total Revenue": { "2025-12-31": 10_000e6 },
        "Net Income": { "2025-12-31": 500e6 },
        EBIT: { "2025-12-31": 800e6 },
      },
      cashflow: {
        "Operating Cash Flow": { "2025-12-31": 1_200e6 },
        "Capital Expenditure": { "2025-12-31": -400e6 },
        "Depreciation And Amortization": { "2025-12-31": 300e6 },
      },
      balance_sheet: {
        "Cash And Cash Equivalents": { "2025-12-31": 5_000e6 },
        "Total Debt": { "2025-12-31": 1_000e6 },
        "Ordinary Shares Number": { "2025-12-31": 500e6 },
      },
      quarterly_income_stmt: {
        "Total Revenue": {
          "2025-12-31": 3_000e6,
          "2026-03-31": 3_500e6,
          "2026-06-30": 4_200e6,
          "2026-09-30": 5_000e6,
        },
        "Net Income": {
          "2025-12-31": 200e6,
          "2026-03-31": 300e6,
          "2026-06-30": 400e6,
          "2026-09-30": 600e6,
        },
        EBIT: {
          "2025-12-31": 250e6,
          "2026-03-31": 400e6,
          "2026-06-30": 550e6,
          "2026-09-30": 800e6,
        },
      },
      quarterly_cashflow: {
        "Operating Cash Flow": {
          "2025-12-31": 400e6,
          "2026-03-31": 500e6,
          "2026-06-30": 600e6,
          "2026-09-30": 800e6,
        },
        "Capital Expenditure": {
          "2025-12-31": -100e6,
          "2026-03-31": -120e6,
          "2026-06-30": -150e6,
          "2026-09-30": -180e6,
        },
        "Depreciation And Amortization": {
          "2025-12-31": 80e6,
          "2026-03-31": 90e6,
          "2026-06-30": 100e6,
          "2026-09-30": 110e6,
        },
      },
      quarterly_balance_sheet: {
        "Cash And Cash Equivalents": {
          "2025-12-31": 5_000e6,
          "2026-03-31": 5_500e6,
          "2026-06-30": 6_200e6,
          "2026-09-30": 7_000e6,
        },
        "Total Debt": {
          "2025-12-31": 1_000e6,
          "2026-03-31": 1_000e6,
          "2026-06-30": 1_000e6,
          "2026-09-30": 1_000e6,
        },
        "Ordinary Shares Number": {
          "2025-12-31": 500e6,
          "2026-03-31": 505e6,
          "2026-06-30": 510e6,
          "2026-09-30": 515e6,
        },
      },
    };
    const ipoAdapter = createMarketDataAdapter({
      yahoo: createFakeYahoo({
        quoteInfo: async () => ({
          symbol: "NEWI",
          quoteType: "EQUITY",
          financialCurrency: "USD",
        }),
        statement: async (_sym, kind) => ipoStatements[kind] ?? null,
      }),
      secUserAgent: null,
    });
    const ipoFin = await ipoAdapter.fetchFinancials("NEWI");
    expect(ipoFin.warning).toBeUndefined();
    expect(ipoFin.advisories?.some((a) => a.includes("滚动四季（TTM）"))).toBe(true);
  });
});
