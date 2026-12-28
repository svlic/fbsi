import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { TABLE_SLOTS } from "../src/shared/constants.js";
import {
  CycleModelSchema,
  type DCFInputs,
  type FinancialRow,
  type NormalYear,
  type Stress,
  type TableBlock,
  ValuationOutputSchema,
} from "../src/shared/contracts.js";
import {
  anchor,
  type CycleAnchor,
  type CycleProjection,
  calculate,
  calculateDcf,
  type DiscountRates,
  disclosed,
  framework,
  holdingValue,
  impliedAsp,
  project,
  relativeInputs,
  scenarioPrice,
  solveForImpliedGrowth,
  ttmBase,
  valuationNumbersEqual,
} from "../src/valuation/index.js";

const ORACLE_PATH = resolve(process.cwd(), "fixtures/golden/valuation_oracle.json");
const oracle = JSON.parse(readFileSync(ORACLE_PATH, "utf-8"));
const VALID_SLOTS = new Set<string>(TABLE_SLOTS);
const TOL = 1e-6;

function expectClose(actual: number, expected: number, label = "") {
  const diff = Math.abs(actual - expected);
  const scale = Math.max(1, Math.abs(expected));
  expect(diff, `${label}: expected ${expected}, got ${actual} (diff=${diff})`).toBeLessThanOrEqual(
    TOL * scale,
  );
}

function assertTablesMatch(
  actualTables: TableBlock[],
  expectedTables: Record<string, unknown>[],
  ctx: string,
) {
  expect(actualTables.length, `${ctx} table count`).toBe(expectedTables.length);
  for (let i = 0; i < expectedTables.length; i++) {
    const act = actualTables[i]!;
    const exp = expectedTables[i]!;
    expect(act.slot, `${ctx} table[${i}] slot must be defined`).toBeDefined();
    expect(VALID_SLOTS.has(act.slot!), `${ctx} table[${i}] slot ${act.slot} valid`).toBe(true);
    expect(act.title, `${ctx} table[${i}] title`).toBe(exp.title);
    expect(act.rows, `${ctx} table[${i}] rows`).toEqual(exp.rows);
    if ("note" in exp) {
      expect(act.note, `${ctx} table[${i}] note`).toBe(exp.note);
    }
    if ("after" in exp) {
      expect(act.after, `${ctx} table[${i}] after`).toBe(exp.after);
    }
    if ("heatmap" in exp) {
      expect(act.heatmap, `${ctx} table[${i}] heatmap`).toBe(exp.heatmap);
    }
  }
}

function assertSingleTableMatch(
  act: TableBlock | undefined,
  exp: Record<string, unknown> | undefined,
  ctx: string,
) {
  if (!exp) {
    expect(act, ctx).toBeUndefined();
    return;
  }
  expect(act, ctx).toBeDefined();
  expect(act!.slot, `${ctx} slot`).toBeDefined();
  expect(VALID_SLOTS.has(act!.slot!), `${ctx} valid slot`).toBe(true);
  expect(act!.title, `${ctx} title`).toBe(exp.title);
  expect(act!.rows, `${ctx} rows`).toEqual(exp.rows);
  if ("note" in exp) expect(act!.note, `${ctx} note`).toBe(exp.note);
  if ("after" in exp) expect(act!.after, `${ctx} after`).toBe(exp.after);
}

describe("Golden Oracle — 82 Exact Cases", () => {
  it("contains all 82 oracle test cases", () => {
    const total =
      oracle.calculate_cases.length +
      oracle.calculate_dcf_cases.length +
      oracle.solve_for_implied_growth_cases.length +
      oracle.framework_cases.length +
      oracle.relative_inputs_cases.length +
      oracle.ttm_base_cases.length +
      oracle.cycle_helpers.disclosed_cases.length +
      oracle.cycle_helpers.anchor_cases.length +
      oracle.cycle_helpers.project_cases.length +
      oracle.cycle_helpers.holding_value_cases.length +
      oracle.cycle_helpers.implied_asp_cases.length;
    expect(total).toBe(82);
  });

  describe("calculate_dcf (8 cases)", () => {
    for (const tc of oracle.calculate_dcf_cases) {
      it(tc.id, () => {
        const { inputs, growth, wacc, g } = tc.input;
        if (tc.error) {
          expect(() => calculateDcf(inputs as DCFInputs, growth, wacc, g)).toThrow();
          expect(scenarioPrice(inputs as DCFInputs, growth, wacc, g)).toBeNull();
          return;
        }
        const res = calculateDcf(inputs as DCFInputs, growth, wacc, g);
        const exp = tc.output;
        for (const arrKey of ["projected_revenue", "projected_ebitda", "projected_fcf"] as const) {
          expect(res[arrKey].length).toBe(exp[arrKey].length);
          for (let i = 0; i < exp[arrKey].length; i++) {
            expectClose(res[arrKey][i]!, exp[arrKey][i], `${tc.id}.${arrKey}[${i}]`);
          }
        }
        for (const numKey of [
          "pv_fcf_total",
          "terminal_fcf",
          "terminal_value",
          "pv_terminal",
          "enterprise_value",
          "equity_value",
          "implied_price",
        ] as const) {
          expectClose(res[numKey], exp[numKey], `${tc.id}.${numKey}`);
        }
        const sp = scenarioPrice(inputs as DCFInputs, growth, wacc, g);
        if (tc.scenario_price === null) {
          expect(sp).toBeNull();
        } else {
          expect(sp).not.toBeNull();
          expectClose(sp!, tc.scenario_price, `${tc.id}.scenario_price`);
        }
      });
    }
  });

  describe("solve_for_implied_growth (6 cases)", () => {
    for (const tc of oracle.solve_for_implied_growth_cases) {
      it(tc.id, () => {
        const { inputs, target, wacc, g } = tc.input;
        const res = solveForImpliedGrowth(inputs as DCFInputs, target, wacc, g);
        if (tc.output === null) {
          expect(res).toBeNull();
        } else {
          expect(res).not.toBeNull();
          expectClose(res![0], tc.output[0], `${tc.id}.implied_growth`);
          expectClose(res![1], tc.output[1], `${tc.id}.computed_price`);
        }
      });
    }
  });

  describe("framework (12 cases)", () => {
    for (const tc of oracle.framework_cases) {
      it(tc.id, () => {
        expect(framework(tc.input.profile, tc.input.financials)).toBe(tc.output);
      });
    }
  });

  describe("relative_inputs (6 cases)", () => {
    for (const tc of oracle.relative_inputs_cases) {
      it(tc.id, () => {
        const res = relativeInputs(
          tc.input.profile,
          tc.input.financials,
          tc.input.prices,
          tc.input.peers,
        );
        expect(Object.keys(res)).toEqual(Object.keys(tc.output));
        for (const [k, expEntry] of Object.entries(
          tc.output as Record<string, Record<string, unknown>>,
        )) {
          const actEntry = res[k]!;
          expect(actEntry.sample).toEqual(expEntry.sample);
          expectClose(actEntry.base, expEntry.base as number, `${tc.id}.${k}.base`);
          expectClose(actEntry.net_debt, expEntry.net_debt as number, `${tc.id}.${k}.net_debt`);
          expect(actEntry.label).toBe(expEntry.label);
          expectClose(actEntry.shares, expEntry.shares as number, `${tc.id}.${k}.shares`);
          expect(actEntry.as_of).toBe(expEntry.as_of);
        }
      });
    }
  });

  describe("ttm_base (5 cases)", () => {
    for (const tc of oracle.ttm_base_cases) {
      it(tc.id, () => {
        const [row, note] = ttmBase(tc.input.annual_row, tc.input.quarters, tc.input.quote, {
          allowHighCapex: tc.input.allow_high_capex,
        });
        expect(note).toBe(tc.output.note);
        if (tc.output.row === null) {
          expect(row).toBeNull();
        } else {
          expect(row).not.toBeNull();
          for (const [k, v] of Object.entries(tc.output.row as Record<string, unknown>)) {
            const actVal = (row as Record<string, unknown>)[k];
            if (typeof v === "number") {
              expectClose(actVal as number, v, `${tc.id}.row.${k}`);
            } else {
              expect(actVal).toEqual(v);
            }
          }
        }
      });
    }
  });

  describe("cycle_helpers.disclosed (2 cases)", () => {
    for (const tc of oracle.cycle_helpers.disclosed_cases) {
      it(tc.id, () => {
        if (tc.error) {
          expect(() => disclosed(tc.input.quarters, tc.input.filings)).toThrow(tc.error);
        } else {
          expect(disclosed(tc.input.quarters, tc.input.filings)).toEqual(tc.output);
        }
      });
    }
  });

  describe("cycle_helpers.anchor (5 cases)", () => {
    for (const tc of oracle.cycle_helpers.anchor_cases) {
      it(tc.id, () => {
        const res = anchor(tc.input.row, tc.input.quarters, tc.input.quote);
        if (tc.output === null) {
          expect(res).toBeNull();
        } else {
          expect(res).toEqual(tc.output);
        }
      });
    }
  });

  describe("cycle_helpers.project (4 cases)", () => {
    for (const tc of oracle.cycle_helpers.project_cases) {
      it(tc.id, () => {
        const { row, assumptions, price, shock, capex_scale, actual, scenario } = tc.input;
        const parsedCycle = CycleModelSchema.parse(assumptions.cycle);
        const rates: DiscountRates = {
          wacc: assumptions.wacc,
          terminal_growth: assumptions.terminal_growth,
          tax_rate: assumptions.tax_rate,
        };
        let scenarioObj: NormalYear | Stress | null = null;
        if (scenario && parsedCycle.outlook) {
          scenarioObj = parsedCycle.outlook[scenario as "bear" | "base" | "bull"];
        }
        const res = project(row, rates, parsedCycle, price, shock, capex_scale, {
          actual: actual as CycleAnchor | null,
          scenario: scenarioObj,
        });
        const exp = tc.output;
        for (const k of [
          "steady",
          "reinvest",
          "pv",
          "terminal",
          "cash",
          "normalized_sales",
          "shares",
        ] as const) {
          expectClose(res[k], exp[k], `${tc.id}.${k}`);
        }
        if (exp.fair === null) {
          expect(res.fair).toBeNull();
        } else {
          expectClose(res.fair!, exp.fair, `${tc.id}.fair`);
        }
        expect(res.years.length).toBe(exp.years.length);
        for (let i = 0; i < exp.years.length; i++) {
          const ay = res.years[i]!;
          const ey = exp.years[i]!;
          expect(ay.year).toBe(ey.year);
          for (let j = 0; j < ey.segments.length; j++) {
            expectClose(ay.segments[j]!, ey.segments[j], `${tc.id}.years[${i}].segments[${j}]`);
          }
          for (const k of [
            "revenue",
            "gross",
            "margin",
            "profit",
            "eps",
            "da",
            "capex",
            "delta",
            "fcff",
            "buy",
            "shares",
            "ebitda",
            "period",
            "left",
            "left_ebit",
            "pv",
          ] as const) {
            expectClose(ay[k], ey[k], `${tc.id}.years[${i}].${k}`);
          }
        }
      });
    }
  });

  describe("cycle_helpers.holding_value (4 cases)", () => {
    for (const tc of oracle.cycle_helpers.holding_value_cases) {
      it(tc.id, () => {
        const res = holdingValue(
          tc.input.case as CycleProjection,
          tc.input.wacc,
          tc.input.dividend,
          tc.input.horizon,
        );
        expectClose(res, tc.output, tc.id);
      });
    }
  });

  describe("cycle_helpers.implied_asp (4 cases)", () => {
    for (const tc of oracle.cycle_helpers.implied_asp_cases) {
      it(tc.id, () => {
        const { row, rates, price } = tc.input;
        const parsedCycle = CycleModelSchema.parse(rates.cycle);
        const res = impliedAsp(
          row as FinancialRow,
          {
            wacc: rates.wacc,
            terminal_growth: rates.terminal_growth,
            tax_rate: rates.tax_rate,
          },
          parsedCycle,
          price,
        );
        if (tc.output === null) {
          expect(res).toBeNull();
        } else {
          expect(res).not.toBeNull();
          expectClose(res!, tc.output, tc.id);
        }
      });
    }
  });

  describe("calculate end-to-end (26 cases)", () => {
    for (const tc of oracle.calculate_cases) {
      it(`${tc.id} — ${tc.description}`, () => {
        const inp = tc.input;
        const actual = calculate(
          inp.profile,
          inp.financials,
          inp.prices,
          inp.assumptions,
          inp.consensus,
          inp.peers,
          inp.selected,
        );
        const exp = tc.output;

        // Every output must strictly satisfy ValuationOutputSchema (Zod v4).
        expect(() => ValuationOutputSchema.parse(actual)).not.toThrow();

        expect(actual.summary).toBe(exp.summary);
        expect(actual.as_of).toBe(exp.as_of);
        expect(actual.notes).toBe(exp.notes);
        expect(actual.warning).toBe(exp.warning);

        assertTablesMatch(actual.tables, exp.tables, tc.id);

        if (exp.latest_quarter) {
          expect(actual.latest_quarter).toEqual(exp.latest_quarter);
        } else {
          expect(actual.latest_quarter).toBeUndefined();
        }

        // Omit `cycle` when the fixture has none, so `if (v.cycle)` stays falsy and the schema stays valid.
        const expCycleHasData = exp.cycle && Object.keys(exp.cycle).length > 0;
        if (!expCycleHasData) {
          expect(actual.cycle).toBeUndefined();
        } else {
          expect(actual.cycle).toBeDefined();
          const ac = actual.cycle!;
          const ec = exp.cycle;
          expect(ac.as_of).toBe(ec.as_of);
          if (ec.limit !== undefined) {
            expectClose(ac.limit!, ec.limit, `${tc.id}.cycle.limit`);
          }
          expect(ac.note).toBe(ec.note);
          expect(ac.scenarios).toEqual(ec.scenarios);
          expect(ac.gaps).toEqual(ec.gaps);
          assertTablesMatch(ac.tables, ec.tables, `${tc.id}.cycle`);
          expect(ac.charts).toEqual(ec.charts);
          expect(ac.bridge_chart).toEqual(ec.bridge_chart);
          assertSingleTableMatch(ac.actuals, ec.actuals, `${tc.id}.cycle.actuals`);
          assertSingleTableMatch(ac.guidance, ec.guidance, `${tc.id}.cycle.guidance`);
          assertSingleTableMatch(ac.inputs, ec.inputs, `${tc.id}.cycle.inputs`);
          if (ec.latest_quarter) {
            expect(ac.latest_quarter).toEqual(ec.latest_quarter);
          }
        }

        // Numeric equivalence must hold reflexively.
        expect(valuationNumbersEqual(actual, actual)).toBe(true);
      });
    }
  });
});

describe("valuationNumbersEqual numeric verification", () => {
  const baseCase = oracle.calculate_cases[0]!.input;

  it("returns true when prose/notes differ but numeric results match", () => {
    const a = calculate(
      baseCase.profile,
      baseCase.financials,
      baseCase.prices,
      baseCase.assumptions,
      baseCase.consensus,
      baseCase.peers,
      baseCase.selected,
    );
    const b = {
      ...a,
      summary: "完全不同的中文摘要文案",
      notes: "不同的注释",
    };
    expect(valuationNumbersEqual(a, b)).toBe(true);
  });

  it("returns false when numeric fair_value or table numbers drift", () => {
    const a = calculate(
      baseCase.profile,
      baseCase.financials,
      baseCase.prices,
      baseCase.assumptions,
      baseCase.consensus,
      baseCase.peers,
      baseCase.selected,
    );
    const drifted = {
      ...a,
      metrics: { ...a.metrics, fair_value: (a.metrics?.fair_value ?? 0) + 1.5 },
    };
    expect(valuationNumbersEqual(a, drifted)).toBe(false);
  });

  it("still detects table-level numerical mismatch when metrics is absent (legacy checkpoints)", () => {
    const a = calculate(
      baseCase.profile,
      baseCase.financials,
      baseCase.prices,
      baseCase.assumptions,
      baseCase.consensus,
      baseCase.peers,
      baseCase.selected,
    );
    const { metrics: _ma, ...aLegacy } = a;
    const { metrics: _mb, ...bLegacy } = a;
    expect(valuationNumbersEqual(aLegacy, bLegacy)).toBe(true);

    const mutatedTables = bLegacy.tables.map((t, idx) =>
      idx === 4
        ? {
            ...t,
            rows: t.rows.map((r, rIdx) => (rIdx === 1 ? [r[0]!, "9,999.99", ...r.slice(2)] : r)),
          }
        : t,
    );
    expect(valuationNumbersEqual(aLegacy, { ...bLegacy, tables: mutatedTables })).toBe(false);
  });
});

describe("Forward multiple valuation (forward_pe & forward_ev_sales) and DCF normalization upgrades", () => {
  const intcProfile = {
    name: "Intel Corporation",
    industry: "Semiconductors",
    currency: "USD",
    peers: ["AMD", "TXN", "TSM", "QCOM"],
  };

  // Real INTC Q3 2026 / FY2025 data (with Cash & Short-Term Investments + Minority Interest fixed)
  const intcFinancials = {
    currency: "USD",
    date: "2025-12-31",
    rows: [
      {
        year: "2025-12-31",
        revenue: 52853,
        net_income: -267,
        ebit: 2648,
        da: 11706,
        capex: 14646,
        ocf: 9697,
        cash: 37416, // Cash 14,265 + Short-Term Investments 23,151
        debt: 46585,
        minority_interest: 12079,
        shares: 4994,
        delta_nwc: 1747,
        common_equity: 114281,
      },
    ],
    quarters: [
      {
        year: "2025-12-31",
        revenue: 13674,
        net_income: -591,
        ebit: 621,
        da: 3027,
        capex: 3488,
        ocf: 4288,
        cash: 37416,
        debt: 46585,
        minority_interest: 12079,
        shares: 4994,
        delta_nwc: -459,
      },
      {
        year: "2026-03-31",
        revenue: 13577,
        net_income: -3728,
        ebit: -3682,
        da: 3136,
        capex: 3636,
        ocf: 1096,
        cash: 40000,
        debt: 45031,
        minority_interest: 13000,
        shares: 5023,
        delta_nwc: 3498,
      },
      {
        year: "2026-06-30",
        revenue: 16128,
        net_income: -11033,
        ebit: -10498,
        da: 3224,
        capex: 2556,
        ocf: 7006,
        cash: 45000,
        debt: 50537,
        minority_interest: 15000,
        shares: 5043,
        delta_nwc: -1227,
      },
      {
        year: "2026-09-30",
        revenue: 16513,
        net_income: 3320,
        ebit: 4306,
        da: 3232,
        capex: 4024,
        ocf: 5082,
        cash: 54005, // Q3 2026 cash + short-term investments
        debt: 50134,
        minority_interest: 16642,
        shares: 5310,
        delta_nwc: 1000,
      },
    ],
  };

  const intcPrices = { price: 57.07, currency: "USD", date: "2026-12-24" };

  const intcConsensus = {
    source: "Yahoo Finance",
    date: "2026-12-25",
    平均目标价: 86.81,
    报价币种: "USD",
    分析师人数: 42,
    "本财年预期 EPS": 1.49,
    "远期 EPS": 1.79,
    estimates: [
      { year: 2026, currency: "USD", basis: "Yahoo non-GAAP", eps: 1.48572, revenue: 61785.08 },
      { year: 2027, currency: "USD", basis: "Yahoo non-GAAP", eps: 1.79401, revenue: 69212.08 },
    ],
  };

  const intcPeers = {
    source: "Yahoo Finance",
    date: "2026-12-25",
    multiples: {
      AMD: { date: "2026-12-25", pe: 102.8, forward_pe: 27.33, ev_sales: 17.22 },
      TXN: { date: "2026-12-25", pe: 34.0, forward_pe: 28.5, ev_sales: 10.5 },
      TSM: { date: "2026-12-25", pe: 24.0, forward_pe: 20.1, ev_sales: 9.2 },
    },
  };

  it("computes forward_pe valuation with peer calibration, discounting, and scenarios (INTC regression)", () => {
    const out = calculate(
      intcProfile,
      intcFinancials,
      intcPrices,
      {
        metric_year: 2027,
        forward_metric: 1.794,
        multiple: 30,
        bear_multiple: 24,
        bull_multiple: 38,
        bear_metric: 1.6,
        bull_metric: 1.98,
        basis: "参照摩根士丹利(38x FY27E)与同业AMD/TXN远期市盈率(27-29x)校准。[industry:1]",
      },
      intcConsensus,
      intcPeers,
      "forward_pe",
    );

    expect(() => ValuationOutputSchema.parse(out)).not.toThrow();
    expect(out.metrics?.method).toBe("forward_pe");
    expect(out.metrics?.metric_year).toBe(2027);
    expect(out.metrics?.target_multiple).toBe(30);
    expectClose(out.metrics?.peer_multiple ?? 0, 27.33, "peer forward_pe median");
    // 1.794 * 30 = 53.82 USD (realistic vs $57.07 market price, instead of broken $15.46!)
    expectClose(out.metrics?.fair_value ?? 0, 53.82, "forward_pe base fair value");
    expect(out.as_of).toBe("2026-09-30");
    expect(out.tables.some((t) => t.slot === "forward_valuation")).toBe(true);
    expect(out.tables.some((t) => t.slot === "forward_scenarios")).toBe(true);
    expect(valuationNumbersEqual(out, out)).toBe(true);

    // Multi-year discounting (e.g. BofA-style 2030E EPS discounted 2 years at 10%)
    const discounted = calculate(
      intcProfile,
      intcFinancials,
      intcPrices,
      {
        metric_year: 2030,
        forward_metric: 5.89,
        multiple: 20,
        bear_multiple: 16,
        bull_multiple: 24,
        discount_years: 2,
        discount_rate: 0.1,
        basis: "参照美银2030E EPS折现方法检验。[industry:2]",
      },
      intcConsensus,
      intcPeers,
      "forward_pe",
    );
    expectClose(
      discounted.metrics?.fair_value ?? 0,
      (5.89 * 20) / 1.1 ** 2,
      "discounted forward_pe",
    );
  });

  it("computes forward_ev_sales valuation with latest net cash and minority interest bridge (INTC regression)", () => {
    const out = calculate(
      intcProfile,
      intcFinancials,
      intcPrices,
      {
        metric_year: 2027,
        forward_metric: 69212.08,
        multiple: 4.5,
        bear_multiple: 3.5,
        bull_multiple: 5.5,
        basis: "参照Bernstein(约5x远期EV/Sales)并扣减净负债与少数股东权益。[industry:3]",
      },
      intcConsensus,
      intcPeers,
      "forward_ev_sales",
    );

    expect(() => ValuationOutputSchema.parse(out)).not.toThrow();
    expect(out.metrics?.method).toBe("forward_ev_sales");
    // EV = 69212.08 * 4.5 = 311,454.36; Net Debt = 50,134 - 54,005 = -3,871; Minority = 16,642
    // Equity = 311,454.36 - (-3,871) - 16,642 = 298,683.36; / 5,310 = 56.249 USD (right near $57.07!)
    const expected = (69212.08 * 4.5 - (50134 - 54005) - 16642) / 5310;
    expectClose(out.metrics?.fair_value ?? 0, expected, "forward_ev_sales fair value");
    const bridge = out.tables.find((t) => t.slot === "forward_valuation");
    expect(bridge?.rows.some((r) => r[0] === "减：少数股东权益")).toBe(true);
    expect(valuationNumbersEqual(out, out)).toBe(true);
  });

  it("ttmBase truthfully reports negative EBIT when unnormalized, and enables TTM when target_ebitda_margin is set", () => {
    const annualRow = intcFinancials.rows[0]!;
    const [rejectedRow, rejectedNote] = ttmBase(annualRow, intcFinancials.quarters, "2026-12-24", {
      allowHighCapex: false,
      allowNegativeEbit: false,
    });
    expect(rejectedRow).toBeNull();
    expect(rejectedNote).toContain("EBIT 非正");
    expect(rejectedNote).not.toContain("缺少完整连续四季现金流");

    const [acceptedRow] = ttmBase(annualRow, intcFinancials.quarters, "2026-12-24", {
      allowHighCapex: true,
      allowNegativeEbit: true,
    });
    expect(acceptedRow).not.toBeNull();
    expect(acceptedRow!.year).toBe("2026-09-30");
    expect(acceptedRow!.revenue).toBe(13674 + 13577 + 16128 + 16513);
    expect(acceptedRow!.minority_interest).toBe(16642);
  });

  it("supports DCF target_da_pct, target_nwc_pct, and minority_interest normalization without breaking legacy DCF", () => {
    const out = calculate(
      intcProfile,
      intcFinancials,
      intcPrices,
      {
        growth: 0.1,
        wacc: 0.09,
        terminal_growth: 0.025,
        tax_rate: 0.2,
        target_ebitda_margin: 0.38,
        target_capex_pct: 0.2,
        target_da_pct: 0.18,
        target_nwc_pct: 0.0,
      },
      intcConsensus,
      intcPeers,
      "dcf",
    );

    expect(() => ValuationOutputSchema.parse(out)).not.toThrow();
    expect(out.metrics?.is_ttm).toBe(true);
    expect(out.as_of).toBe("2026-09-30");
    // Anchored to Q3 2026 TTM ($59.89B rev, net cash $3.87B, minority $16.64B, D&A->18%, NWC->0%)
    // Produces ~$27.11, significantly higher and cleaner than the stale $15.46 FY25 DCF
    expect(out.metrics?.fair_value ?? 0).toBeGreaterThan(25);
    expect(out.notes).toContain("正常化折旧摊销率 18.00%");
    expect(out.notes).toContain("正常化 ΔNWC/收入 0.00%");
    const bridge = out.tables.find((t) => t.slot === "dcf_bridge");
    expect(bridge?.rows.some((r) => r[0] === "减：少数股东权益")).toBe(true);
    expect(valuationNumbersEqual(out, out)).toBe(true);
  });

  it("emits 2D forward_sensitivity heatmap matrix, hurdle-rate entry ceilings, forward_crosscheck, small-peer warning, and EBIT vs operating_income reconciliation", () => {
    const amdFinancials = {
      currency: "USD",
      date: "2025-12-31",
      rows: [
        {
          year: "2025-12-31",
          revenue: 34639,
          gross_profit: 17152,
          operating_income: 3694,
          ebit: 4271,
          net_income: 4335,
          da: 3004,
          capex: 974,
          ocf: 7709,
          cash: 10552,
          debt: 3847,
          shares: 1630,
          delta_nwc: 2378,
          common_equity: 62999,
        },
      ],
      quarters: [
        {
          year: "2025-12-31",
          revenue: 10270,
          operating_income: 1752,
          ebit: 2110,
          net_income: 1511,
          da: 751,
          capex: 222,
          ocf: 2600,
          cash: 10552,
          debt: 3847,
          shares: 1630,
          delta_nwc: 1386,
        },
        {
          year: "2026-03-31",
          revenue: 10253,
          operating_income: 1476,
          ebit: 1641,
          net_income: 1383,
          da: 757,
          capex: 389,
          ocf: 2955,
          cash: 12347,
          debt: 3871,
          shares: 1630,
          delta_nwc: -456,
        },
        {
          year: "2026-06-30",
          revenue: 11536,
          operating_income: 1990,
          ebit: 2588,
          net_income: 2297,
          da: 765,
          capex: 808,
          ocf: 2366,
          cash: 13111,
          debt: 4276,
          shares: 1632,
          delta_nwc: 730,
        },
        {
          year: "2026-09-30",
          revenue: 13377,
          operating_income: 2832,
          ebit: 1930,
          net_income: 2428,
          da: 773,
          capex: 648,
          ocf: 1202,
          cash: 15776,
          debt: 8916,
          shares: 1640,
          delta_nwc: 3357,
        },
      ],
    };
    const amdConsensus = {
      平均目标价: 643.33,
      报价币种: "USD",
      estimates: [
        { year: 2026, currency: "USD", basis: "non-GAAP", eps: 8.09, revenue: 52249 },
        { year: 2027, currency: "USD", basis: "non-GAAP", eps: 17.65, revenue: 96002 },
      ],
    };
    const twoPeers = {
      multiples: {
        NVDA: { date: "2026-12-25", forward_pe: 8.52 },
        INTC: { date: "2026-12-25", forward_pe: 31.81 },
      },
    };
    const out = calculate(
      { industry: "Semiconductors" },
      amdFinancials,
      { price: 481.1, currency: "USD", date: "2026-12-24" },
      {
        metric_year: 2027,
        forward_metric: 17.5,
        multiple: 30,
        bear_multiple: 22,
        bull_multiple: 35,
        bear_metric: 14.0,
        bull_metric: 19.7,
        basis: "分业务收入桥与费用预算校准 [quality:1]",
      },
      amdConsensus,
      twoPeers,
      "forward_pe",
    );

    expect(() => ValuationOutputSchema.parse(out)).not.toThrow();
    const sens = out.tables.find((t) => t.slot === "forward_sensitivity");
    expect(sens).toBeDefined();
    expect(sens!.heatmap).toBe(true);
    expect(sens!.rows.length).toBe(4);
    expect(sens!.rows[0]!.length).toBe(6);

    const cross = out.tables.find((t) => t.slot === "forward_crosscheck");
    expect(cross).toBeDefined();
    expect(cross!.rows.some((r) => r[0].includes("EV / EBITDA"))).toBe(true);
    expect(cross!.rows.some((r) => r[0].includes("自由现金流收益率"))).toBe(true);
    expect(cross!.rows.some((r) => r[0].includes("PEG"))).toBe(true);

    const scenarios = out.tables.find((t) => t.slot === "forward_scenarios");
    expect(scenarios?.note).toContain("乐观情景空间");
    expect(scenarios?.note).toContain("悲观情景空间");
    expect(scenarios?.note).toContain("上行/下行赔率");
    expect(scenarios?.note).not.toContain("买价上限");

    expect(out.warning).toBeUndefined();
    expect(out.advisories?.some((a) => a.includes("同业有效样本仅 2 家"))).toBe(true);
    expect(out.notes).toContain("利润口径差异：");
    expect(out.notes).toContain("902.00");
    expect(out.notes).toContain("资本回报参考：");
    const curMult = out.tables.find((t) => t.slot === "current_multiples");
    expect(curMult?.note).toContain("1,640.00");
    expect(cross!.narrative).toBe(true);
  });

  it("audits anomalous peer forward_pe, honors diluted_shares & 1200-char basis, and outputs DuPont ROE + DSO/DIO/DPO", () => {
    const financialsWithBs = {
      currency: "USD",
      date: "2025-12-31",
      rows: [
        {
          year: "2025-12-31",
          revenue: 34_639,
          gross_profit: 18_500,
          net_income: 4_335,
          operating_income: 3_694,
          ebit: 4_272,
          da: 3_115,
          capex: 974,
          ocf: 7_709,
          cash: 10_550,
          debt: 3_217,
          shares: 1_630,
          common_equity: 62_997,
          total_assets: 76_852,
          receivables: 6_200,
          inventory: 5_734,
          payables: 2_800,
        },
      ],
    };
    const peersWithAnomaly = {
      source: "Yahoo Finance",
      date: "2026-12-24",
      multiples: {
        NVDA: {
          date: "2026-12-24",
          pe: 15.23,
          forward_pe: 8.52,
          revenue_growth: 1.032,
          roe: 1.174,
          anomaly_note: "高增速高盈利标的预期PE异常偏低(8.5x)",
        },
        MRVL: { date: "2026-12-24", forward_pe: 18.6 },
        INTC: { date: "2026-12-24", forward_pe: 31.8 },
        QCOM: { date: "2026-12-24", forward_pe: 22.0 },
      },
    };
    const longBasis = `${"分业务收入桥与产品路线图校准。".repeat(45)} [quality:1]`;
    expect(longBasis.length).toBeGreaterThan(650);
    expect(longBasis.length).toBeLessThan(1200);

    const out = calculate(
      { name: "AMD", industry: "Semiconductors", currency: "USD" },
      financialsWithBs,
      { price: 481.1, currency: "USD", date: "2026-12-24" },
      {
        metric_year: 2027,
        forward_metric: 16.8,
        multiple: 28,
        bear_multiple: 22,
        bull_multiple: 35,
        diluted_shares: 1_750,
        basis: longBasis,
      },
      {
        source: "Yahoo Finance",
        date: "2026-12-24",
        报价币种: "USD",
        远期: 17.65,
        estimates: [{ year: 2027, currency: "USD", basis: "Yahoo", eps: 17.65, revenue: 96_000 }],
      },
      peersWithAnomaly,
      "forward_pe",
    );

    expect(() => ValuationOutputSchema.parse(out)).not.toThrow();
    const bridge = out.tables.find((t) => t.slot === "forward_valuation")!;
    expect(bridge.rows.some((r) => r[0].includes("NVDA") && r[0].includes("口径存疑"))).toBe(true);
    expect(
      bridge.rows.some((r) => r[0].includes("剔除存疑样本") && r[1].includes("22.00 倍")),
    ).toBe(true);
    expect(bridge.rows.some((r) => r[0].includes("预测基准稀释股数") && r[1] === "1,750.00")).toBe(
      true,
    );
    expect(out.metrics?.peer_multiple).toBeCloseTo(22.0, 4);
    expect(out.notes).toContain("同业口径审计：");
    expect(out.warning).toBeUndefined();
    expect(out.advisories?.some((a) => a.includes("NVDA"))).toBe(true);
    expect(out.notes).toContain("杜邦拆解");
    expect(out.notes).toContain("76,852.00");
    expect(out.notes).toContain("营运资本基准：");
    expect(out.notes).toContain("DSO");
    expect(out.notes).toContain("DIO");
    expect(out.notes).toContain("DPO");
  });
});

describe("Quarterly / TTM-First Valuation Priority", () => {
  const spcxLikeFinancials = {
    currency: "USD",
    date: "2025-12-31",
    rows: [
      {
        year: "2025-12-31",
        revenue: 18_674,
        gross_profit: 9_223,
        operating_income: -2_064,
        ebit: -2_274,
        net_income: -4_937,
        da: 6_701,
        capex: 20_906,
        ocf: 6_785,
        delta_nwc: -2_089,
        cash: 24_747,
        debt: 23_318,
        shares: 13_075.87,
        common_equity: 2_573,
        total_assets: 92_079,
        receivables: 1_579,
        inventory: 2_416,
        payables: 11_792,
      },
    ],
    quarters: [
      {
        year: "2025-12-31",
        revenue: 4_960,
        gross_profit: 2_458,
        operating_income: -1_349,
        ebit: -1_770,
        net_income: -2_347,
        da: 1_917,
        capex: 6_964,
        ocf: 2_665,
        delta_nwc: -1_634,
        cash: 24_747,
        debt: 23_318,
        shares: 13_075.87,
        common_equity: 2_573,
        total_assets: 92_079,
        receivables: 1_579,
        inventory: 2_416,
        payables: 11_792,
      },
      {
        year: "2026-03-31",
        revenue: 4_694,
        gross_profit: 2_306,
        operating_income: -1_954,
        ebit: -3_606,
        net_income: -4_276,
        da: 2_442,
        capex: 10_114,
        ocf: 1_047,
        delta_nwc: -374,
        cash: 23_675,
        debt: 30_603,
        shares: 13_075.87,
        common_equity: 34_533,
        total_assets: 102_094,
        receivables: 1_833,
        inventory: 2_588,
        payables: 10_002,
      },
      {
        year: "2026-06-30",
        revenue: 7_814,
        gross_profit: 4_319,
        operating_income: -141,
        ebit: 111,
        net_income: -541,
        da: 2_848,
        capex: 19_238,
        ocf: 2_419,
        delta_nwc: 894,
        cash: 100_009,
        debt: 39_708,
        shares: 13_176,
        common_equity: 127_224,
        total_assets: 192_770,
        receivables: 3_596,
        inventory: 2_718,
        payables: 8_243,
      },
      {
        year: "2026-09-30",
        revenue: 14_575,
        gross_profit: 9_097,
        operating_income: 2_794,
        ebit: 4_689,
        net_income: 4_404,
        da: 3_644,
        capex: 19_603,
        ocf: 9_631,
        delta_nwc: -895,
        cash: 89_855,
        debt: 39_218,
        shares: 13_579,
        common_equity: 176_768,
        total_assets: 254_045,
        receivables: 4_772,
        inventory: 2_891,
        payables: 13_259,
      },
    ],
  };

  it("computes turnaround cash runway, current_multiples, ROE/ROIC, DSO/DIO/DPO, and inflection note from latest TTM/quarter instead of stale annuals", () => {
    const out = calculate(
      { industry: "Aerospace & Defense", currency: "USD" },
      spcxLikeFinancials,
      { price: 155.15, currency: "USD", date: "2026-12-24" },
      null,
      null,
      null,
      null,
    );

    expect(() => ValuationOutputSchema.parse(out)).not.toThrow();
    expect(out.metrics?.framework).toBe("turnaround");
    expect(out.as_of).toBe("2026-09-30");
    // TTM burn = 55,919 - 15,762 = 40,157; Q3 cash = 89,855 -> 26.85 months (not stale FY25 21.03 months)
    expectClose(out.metrics?.cash_runway_months ?? 0, (89_855 * 12) / 40_157, "TTM runway");
    expect(out.summary).toContain("滚动四季（截至 2026-09-30 TTM）现金净消耗");
    expect(out.summary).toContain("89,855.00");

    // current_multiples uses Q3 shares (13,579) and TTM revenue (32,043) -> 65.75x P/S (not stale 108.64x)
    const curMult = out.tables.find((t) => t.slot === "current_multiples")!;
    expect(curMult.title).toContain("滚动四季 TTM");
    expect(curMult.rows[1]![2]).toBe("2,106,781.85");
    expect(curMult.rows[1]![4]).toBe("65.75");

    // Inflection note + TTM capital/working-capital notes
    expect(out.notes).toContain("【盈利拐点提示】最新单季（2026-09-30）已实现经营盈利");
    expect(out.notes).toContain("资本回报参考：滚动四季（截至 2026-09-30 TTM）期末 ROE");
    expect(out.notes).toContain("254,045.00");
    expect(out.notes).toContain("营运资本基准：滚动四季（截至 2026-09-30 TTM）期末静态周转");
    expect(out.warning).toBeUndefined();
  });

  it("upgrades stale-annual turnaround to dcf framework when post-annual TTM EBIT turns positive", () => {
    const turningProfitable = {
      ...spcxLikeFinancials,
      quarters: spcxLikeFinancials.quarters.map((q) => ({
        ...q,
        ebit: 2_500,
        operating_income: 2_400,
        net_income: 2_000,
      })),
    };
    expect(framework({ industry: "Aerospace & Defense" }, turningProfitable, "2026-12-24")).toBe(
      "dcf",
    );
  });

  it("uses newest post-annual quarter equity & shares for financial P/B and checks staleness against latest quarter", () => {
    const bankFinancials = {
      currency: "USD",
      date: "2024-12-31",
      rows: [
        {
          year: "2024-12-31",
          revenue: 10_000,
          net_income: 2_000,
          ebit: 3_000,
          da: 100,
          capex: 100,
          ocf: 2_200,
          cash: 5_000,
          debt: 10_000,
          shares: 1_000,
          common_equity: 20_000,
        },
      ],
      quarters: [
        {
          year: "2026-09-30",
          revenue: 3_200,
          net_income: 750,
          ebit: 1_000,
          da: 30,
          capex: 30,
          ocf: 800,
          cash: 6_500,
          debt: 11_000,
          shares: 1_000,
          common_equity: 25_000,
        },
      ],
    };
    const out = calculate(
      { industry: "Banks - Regional", currency: "USD" },
      bankFinancials,
      // >550 days after 2024-12-31 annual, but only 85 days after 2026-09-30 quarter!
      { price: 50, currency: "USD", date: "2026-12-24" },
      null,
      null,
      null,
      null,
    );
    expect(out.metrics?.framework).toBe("financial");
    expect(out.as_of).toBe("2026-09-30");
    // Book per share = 25,000 / 1,000 = 25 -> P/B = 2.0 (not stale 20 -> 2.5)
    expectClose(out.metrics?.book_per_share ?? 0, 25, "Q3 book_per_share");
    expectClose(out.metrics?.pb_ratio ?? 0, 2, "Q3 pb_ratio");
    expect(out.warning).toBeUndefined();
  });
});
