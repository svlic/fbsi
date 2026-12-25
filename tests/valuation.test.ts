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

describe("Python Golden Oracle — 82 Exact Cases", () => {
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

        // Python uses empty `{}` (falsy) when cycle fails/null; TS omits `cycle` so `if (v.cycle)` stays falsy & schema-valid.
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
