import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type CycleModel, type DCFInputs, ValuationOutputSchema } from "../src/shared/contracts.js";
import {
  calculate,
  calculateDcf,
  holdingValue,
  project,
  solveForImpliedGrowth,
  valuationNumbersEqual,
} from "../src/valuation/index.js";

/** Generator for valid DCFInputs with strictly positive operating FCF margin and positive steady FCF. */
const positiveFcfDcfInputsArb: fc.Arbitrary<DCFInputs> = fc
  .record({
    revenue_base: fc.double({ min: 10, max: 1e6, noNaN: true, noDefaultInfinity: true }),
    da_pct_revenue: fc.double({ min: 0.01, max: 0.12, noNaN: true, noDefaultInfinity: true }),
    capex_pct_revenue: fc.double({ min: 0.01, max: 0.12, noNaN: true, noDefaultInfinity: true }),
    nwc_pct_revenue: fc.double({ min: -0.05, max: 0.08, noNaN: true, noDefaultInfinity: true }),
    marginBuffer: fc.double({ min: 0.25, max: 0.55, noNaN: true, noDefaultInfinity: true }),
    tax_rate: fc.double({ min: 0.0, max: 0.35, noNaN: true, noDefaultInfinity: true }),
    net_debt: fc.double({ min: -1e5, max: 1e5, noNaN: true, noDefaultInfinity: true }),
    shares_outstanding: fc.double({ min: 1, max: 1e4, noNaN: true, noDefaultInfinity: true }),
  })
  .map((r) => {
    // Guarantee every year's FCF > 0 and steady FCF > 0:
    // FCF / rev = (margin - da)*(1-tax) + da - capex - nwc
    const minMargin =
      r.da_pct_revenue + r.capex_pct_revenue + Math.max(0, r.nwc_pct_revenue) + 0.08;
    const ebitda_margin = Math.min(0.9, Math.max(minMargin, minMargin + r.marginBuffer * 0.5));
    return {
      revenue_base: r.revenue_base,
      ebitda_margin,
      da_pct_revenue: r.da_pct_revenue,
      capex_pct_revenue: r.capex_pct_revenue,
      nwc_pct_revenue: r.nwc_pct_revenue,
      tax_rate: r.tax_rate,
      net_debt: r.net_debt,
      shares_outstanding: r.shares_outstanding,
    };
  });

const ratesArb = fc
  .record({
    g: fc.double({ min: 0.0, max: 0.04, noNaN: true, noDefaultInfinity: true }),
    spread: fc.double({ min: 0.03, max: 0.18, noNaN: true, noDefaultInfinity: true }),
  })
  .map(({ g, spread }) => ({ g, wacc: Math.min(0.25, g + spread) }));

function assertNoNonFinite(obj: unknown, path = "root"): void {
  if (typeof obj === "number") {
    expect(Number.isFinite(obj), `Non-finite number at ${path}: ${obj}`).toBe(true);
    return;
  }
  if (typeof obj === "string") {
    expect(obj.includes("NaN"), `String contains NaN at ${path}: ${obj}`).toBe(false);
    expect(obj.includes("Infinity"), `String contains Infinity at ${path}: ${obj}`).toBe(false);
    return;
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      assertNoNonFinite(obj[i], `${path}[${i}]`);
    }
    return;
  }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      assertNoNonFinite(v, `${path}.${k}`);
    }
  }
}

const cycleModelArb: fc.Arbitrary<{
  row: {
    year: string;
    revenue: number;
    net_income: number;
    ebit: number;
    da: number;
    capex: number;
    ocf: number;
    cash: number;
    debt: number;
    shares: number;
    delta_nwc: number;
  };
  cycle: CycleModel;
  wacc: number;
  g: number;
  tax: number;
  price: number;
}> = fc
  .record({
    revenue: fc.double({ min: 200, max: 50000, noNaN: true, noDefaultInfinity: true }),
    share1: fc.double({ min: 0.1, max: 0.9, noNaN: true, noDefaultInfinity: true }),
    cashCost: fc.double({ min: 0.15, max: 0.45, noNaN: true, noDefaultInfinity: true }),
    g: fc.double({ min: 0.005, max: 0.035, noNaN: true, noDefaultInfinity: true }),
    spread: fc.double({ min: 0.04, max: 0.14, noNaN: true, noDefaultInfinity: true }),
    tax: fc.double({ min: 0.05, max: 0.35, noNaN: true, noDefaultInfinity: true }),
    bearMargin: fc.double({ min: 0.08, max: 0.18, noNaN: true, noDefaultInfinity: true }),
    marginStep: fc.double({ min: 0.05, max: 0.15, noNaN: true, noDefaultInfinity: true }),
    roic: fc.double({ min: 0.12, max: 0.5, noNaN: true, noDefaultInfinity: true }),
    dividend: fc.double({ min: 0, max: 2, noNaN: true, noDefaultInfinity: true }),
    cash: fc.double({ min: 50, max: 5000, noNaN: true, noDefaultInfinity: true }),
    debt: fc.double({ min: 0, max: 2000, noNaN: true, noDefaultInfinity: true }),
    shares: fc.double({ min: 10, max: 1000, noNaN: true, noDefaultInfinity: true }),
    price: fc.double({ min: 5, max: 500, noNaN: true, noDefaultInfinity: true }),
  })
  .map((r) => {
    const wacc = Math.min(0.25, r.g + r.spread);
    const baseMargin = r.bearMargin + r.marginStep;
    const bullMargin = Math.min(0.95, baseMargin + r.marginStep);
    const da = r.revenue * 0.04;
    const opex = r.revenue * 0.12;
    const maint = r.revenue * 0.04;
    const exp = r.revenue * 0.05;
    const reserve = Math.min(r.cash * 0.25, 20);
    return {
      row: {
        year: "2024-12-31",
        revenue: r.revenue,
        net_income: r.revenue * 0.15,
        ebit: r.revenue * 0.2,
        da,
        capex: maint + exp,
        ocf: r.revenue * 0.22,
        cash: r.cash,
        debt: r.debt,
        shares: r.shares,
        delta_nwc: r.revenue * 0.01,
      },
      wacc,
      g: r.g,
      tax: r.tax,
      price: r.price,
      cycle: {
        products: [
          {
            name: "核心产品A",
            share: r.share1,
            volume: [0.05, 0.05, 0.03, 0.03, 0.02],
            asp: [0.02, 0.0, 0.0, 0.0, 0.0],
            locked: [0.5, 0.4, 0.3, 0.2, 0.2],
            cost: [0.0, 0.0, 0.0, 0.0, 0.0],
          },
          {
            name: "核心产品B",
            share: 1 - r.share1,
            volume: [0.02, 0.02, 0.02, 0.01, 0.01],
            asp: [0.0, 0.0, 0.0, 0.0, 0.0],
            locked: [0.8, 0.8, 0.8, 0.8, 0.8],
            cost: [0.0, 0.0, 0.0, 0.0, 0.0],
          },
        ],
        basis: "属性测试路径 [quality:1]",
        cash_cost: r.cashCost,
        opex: [opex, opex, opex, opex, opex],
        maintenance: [maint, maint, maint, maint, maint],
        expansion: [exp, 0, 0, 0, 0],
        lag: 1,
        life: 5,
        nwc: 0.05,
        reserve,
        buyback: [0, 0, 0, 0, 0],
        filings: [],
        downside: 0.15,
        upside: 0.15,
        outlook: {
          bear: {
            margin: r.bearMargin,
            roic: r.roic,
            volume_change: [-0.08, -0.05, -0.03, -0.02, 0],
            cost_change: [0.02, 0.02, 0.01, 0, 0],
            capex_change: [0, 0, 0, 0, 0],
          },
          base: {
            margin: baseMargin,
            roic: r.roic,
          },
          bull: {
            margin: bullMargin,
            roic: r.roic,
            volume_change: [0.08, 0.05, 0.03, 0.02, 0],
            cost_change: [-0.02, -0.02, -0.01, 0, 0],
            capex_change: [0, 0, 0, 0, 0],
          },
          dividend: r.dividend,
          hurdle: 0.12,
          discount: 0.15,
        },
      },
    };
  });

describe("Valuation Property-Based Invariants (fast-check)", () => {
  it("calculateDcf implied_price is strictly increasing in growth when FCF > 0", () => {
    fc.assert(
      fc.property(
        positiveFcfDcfInputsArb,
        ratesArb,
        fc.double({ min: -0.25, max: 0.4, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.005, max: 0.15, noNaN: true, noDefaultInfinity: true }),
        (inputs, { wacc, g }, g1, delta) => {
          const g2 = g1 + delta;
          const r1 = calculateDcf(inputs, g1, wacc, g);
          const r2 = calculateDcf(inputs, g2, wacc, g);
          assertNoNonFinite(r1, "r1");
          assertNoNonFinite(r2, "r2");
          expect(r2.implied_price).toBeGreaterThan(r1.implied_price);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("calculateDcf implied_price is strictly decreasing in WACC when FCF > 0", () => {
    fc.assert(
      fc.property(
        positiveFcfDcfInputsArb,
        fc.double({ min: 0.0, max: 0.04, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.025, max: 0.14, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.002, max: 0.05, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -0.2, max: 0.35, noNaN: true, noDefaultInfinity: true }),
        (inputs, g, spread, waccStep, growth) => {
          const w1 = g + spread;
          const w2 = w1 + waccStep;
          const r1 = calculateDcf(inputs, growth, w1, g);
          const r2 = calculateDcf(inputs, growth, w2, g);
          assertNoNonFinite(r1, "r1");
          assertNoNonFinite(r2, "r2");
          expect(r2.implied_price).toBeLessThan(r1.implied_price);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("solveForImpliedGrowth round-trips: calculateDcf(implied).implied_price ≈ target within 1e-5", () => {
    fc.assert(
      fc.property(
        positiveFcfDcfInputsArb,
        ratesArb,
        fc.double({ min: -0.4, max: 0.8, noNaN: true, noDefaultInfinity: true }),
        (inputs, { wacc, g }, trueGrowth) => {
          const base = calculateDcf(inputs, trueGrowth, wacc, g);
          // Require positive meaningful price so relative tolerance is well-conditioned
          fc.pre(base.implied_price > 0.01 && base.implied_price < 1e7);
          const solved = solveForImpliedGrowth(inputs, base.implied_price, wacc, g);
          expect(solved).not.toBeNull();
          const [implied, computed] = solved!;
          const recomputed = calculateDcf(inputs, implied, wacc, g).implied_price;
          const relErr =
            Math.abs(recomputed - base.implied_price) / Math.max(1, Math.abs(base.implied_price));
          expect(relErr).toBeLessThan(1e-5);
          expect(Math.abs(computed - recomputed)).toBeLessThan(1e-9);
          expect(Math.abs(implied - trueGrowth)).toBeLessThan(1e-5);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("holdingValue at horizon=0 equals projection.fair, and never emits NaN/Infinity", () => {
    fc.assert(
      fc.property(
        cycleModelArb,
        fc.double({ min: 0, max: 3, noNaN: true, noDefaultInfinity: true }),
        (cfg, horizon) => {
          const rates = { wacc: cfg.wacc, terminal_growth: cfg.g, tax_rate: cfg.tax };
          const proj = project(cfg.row, rates, cfg.cycle, cfg.price, 0, 1, {
            scenario: cfg.cycle.outlook!.base,
          });
          assertNoNonFinite(proj, "project");
          expect(proj.fair).not.toBeNull();
          const h0 = holdingValue(proj, cfg.wacc, cfg.cycle.outlook!.dividend, 0);
          expect(Math.abs(h0 - proj.fair!)).toBeLessThan(1e-9);

          const hVal = holdingValue(proj, cfg.wacc, cfg.cycle.outlook!.dividend, horizon);
          assertNoNonFinite(hVal, "holdingValue");
          expect(hVal).toBeGreaterThanOrEqual(0);

          // Higher dividend never increases holding value at horizon > 0.
          const hValMoreDiv = holdingValue(
            proj,
            cfg.wacc,
            cfg.cycle.outlook!.dividend + 1.0,
            horizon,
          );
          expect(hValMoreDiv).toBeLessThanOrEqual(hVal + 1e-12);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("calculate never leaks NaN/Infinity and always produces schema-valid reflexive outputs", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 50, max: 1e5, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -0.2, max: 0.4, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.08, max: 0.2, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.0, max: 0.035, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.0, max: 0.4, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 1, max: 500, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 5000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 5000, noNaN: true, noDefaultInfinity: true }),
        (revenue, growth, wacc, g, tax, price, cash, debt) => {
          const out = calculate(
            { industry: "Software" },
            {
              currency: "USD",
              rows: [
                {
                  year: "2024-12-31",
                  revenue,
                  net_income: revenue * 0.15,
                  ebit: revenue * 0.22,
                  da: revenue * 0.04,
                  capex: revenue * 0.05,
                  ocf: revenue * 0.21,
                  cash,
                  debt,
                  shares: 100,
                  delta_nwc: revenue * 0.01,
                },
              ],
            },
            { price, currency: "USD", date: "2025-03-31" },
            { growth, wacc, terminal_growth: g, tax_rate: tax },
          );
          assertNoNonFinite(out, "calculate");
          expect(() => ValuationOutputSchema.parse(out)).not.toThrow();
          expect(valuationNumbersEqual(out, out)).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });
});
