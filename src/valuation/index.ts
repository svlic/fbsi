/**
 * Public API surface for the pure TypeScript valuation engine.
 */

export {
  anchor,
  buildActualsTable,
  type CycleAnchor,
  type CycleProjection,
  type CycleRunOutcome,
  type CycleYearProjection,
  type DiscountRates,
  disclosed,
  holdingValue,
  impliedAsp,
  project,
  runCycle,
} from "./cycle.js";
export {
  calculateDcf,
  computeDcfModel,
  type DCFResult,
  type DcfComputation,
  type DcfRunOutcome,
  type DcfScenarioPoint,
  presentDcf,
  runDcf,
  scenarioPrice,
  solveForImpliedGrowth,
  ttmBase,
} from "./dcf.js";
export { calculate, valuationNumbersEqual } from "./engine.js";
export {
  APPLICABLE,
  BOUNDS,
  type FrameworkCategory,
  framework,
  latestQuarterlyTtm,
  METHOD_NAMES,
  type QuarterlyTtmSnapshot,
} from "./format.js";
export {
  computeForwardMultiple,
  computeRelative,
  type ForwardInputEntry,
  type ForwardMethodKey,
  type ForwardMultipleComputation,
  type ForwardMultipleRunOutcome,
  type ForwardScenarioPoint,
  forwardRelativeInputs,
  presentForwardMultiple,
  presentRelative,
  type RelativeComputation,
  type RelativeInputEntry,
  type RelativeMethodKey,
  type RelativeRunOutcome,
  relativeInputs,
  runForwardMultiple,
  runRelative,
} from "./relative.js";
