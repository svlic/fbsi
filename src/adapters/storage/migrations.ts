/**
 * Legacy-to-v2 read-time migrations for SQLite job records and report documents.
 *
 * Reads all historical v1/v2 records cleanly (v1 reports without
 * `headline`, jobs with a `news` step, legacy non-`outlook` cycle assumptions,
 * `Partial` jobs with `previous_report` and pending `response_id`, and modern
 * v2 jobs) without data loss while preserving legacy inspection flags.
 */

import {
  type JobRecord,
  JobRecordSchema,
  type PreviousReport,
  PreviousReportSchema,
  type ReportDoc,
  ReportDocSchema,
  type ReportSection,
  type StepState,
  StepStateSchema,
  StoredSettingsSchema,
  type TableBlock,
} from "../../shared/contracts.js";

export interface LegacyJobFlags {
  /** Job originated from the legacy v1 pipeline that included a `news` step. */
  legacyNews: boolean;
  /** Job carries legacy non-`outlook` cycle DCF assumptions (`terminal_maintenance`/`terminal_da`/`capital_turnover`). */
  legacyCycle: boolean;
  /** Report document is legacy v1 format (lacks `headline`). */
  legacyReport: boolean;
  /** Job retains a `previous_report` snapshot from an in-progress/failed refresh. */
  hasPreviousReport: boolean;
  /** Pending background Responses API IDs present on any step unit. */
  pendingResponseIds: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTable(raw: unknown): TableBlock {
  if (!isRecord(raw)) {
    throw new TypeError("Invalid table block in report");
  }
  const table: Record<string, unknown> = {
    title: typeof raw.title === "string" ? raw.title : "",
    rows: Array.isArray(raw.rows) ? raw.rows : [],
  };
  if (typeof raw.id === "string") table.id = raw.id;
  if (typeof raw.slot === "string") table.slot = raw.slot;
  if (typeof raw.narrative === "boolean") table.narrative = raw.narrative;
  if (typeof raw.heatmap === "boolean") table.heatmap = raw.heatmap;
  if (typeof raw.note === "string") table.note = raw.note;
  if (typeof raw.after === "string") table.after = raw.after;
  if (isRecord(raw.chart)) table.chart = raw.chart;
  if (Array.isArray(raw.charts)) table.charts = raw.charts;
  return table as TableBlock;
}

function normalizeSection(raw: unknown): ReportSection {
  if (!isRecord(raw)) {
    throw new TypeError("Invalid section in report");
  }
  const section: Record<string, unknown> = {
    title: typeof raw.title === "string" ? raw.title : "",
    text: typeof raw.text === "string" ? raw.text : "",
    tables: Array.isArray(raw.tables) ? raw.tables.map(normalizeTable) : [],
  };
  if (typeof raw.id === "string") section.id = raw.id;
  if (typeof raw.kind === "string") section.kind = raw.kind;
  if (typeof raw.kicker === "string") section.kicker = raw.kicker;
  if (Array.isArray(raw.subsections)) section.subsections = raw.subsections;
  if (isRecord(raw.chart)) section.chart = raw.chart;
  if (Array.isArray(raw.charts)) section.charts = raw.charts;
  return section as ReportSection;
}

/**
 * Migrate a legacy v1 or modern v2 report payload into a validated `ReportDoc`.
 *
 * Intentionally does NOT fabricate `headline` when absent so legacy v1 reports
 * keep their original layout behavior across Web UI and exports.
 */
export function migrateReport(raw: unknown): ReportDoc {
  if (!isRecord(raw)) {
    throw new TypeError("Invalid report document: expected object");
  }
  const citations: Record<string, string> = {};
  if (isRecord(raw.citations)) {
    for (const [key, value] of Object.entries(raw.citations)) {
      if (typeof value === "string") {
        citations[key] = value;
      }
    }
  }
  const candidate: Record<string, unknown> = {
    schemaVersion: 2,
    title: typeof raw.title === "string" ? raw.title : "",
    subtitle: typeof raw.subtitle === "string" ? raw.subtitle : "",
    mock: Boolean(raw.mock),
    sections: Array.isArray(raw.sections) ? raw.sections.map(normalizeSection) : [],
    citations,
  };
  if (typeof raw.headline === "string" && raw.headline.length > 0) {
    candidate.headline = raw.headline;
  }
  return ReportDocSchema.parse(candidate);
}

function normalizeStep(stepKey: string, raw: unknown): StepState {
  if (!isRecord(raw)) {
    throw new TypeError(`Invalid step state for '${stepKey}'`);
  }
  const step: Record<string, unknown> = {
    title: typeof raw.title === "string" ? raw.title : stepKey,
    role: typeof raw.role === "string" ? raw.role : "",
    actor: typeof raw.actor === "string" ? raw.actor : "tool",
    deps: Array.isArray(raw.deps) ? raw.deps.filter((d): d is string => typeof d === "string") : [],
    status: typeof raw.status === "string" ? raw.status : "Pending",
    attempts: typeof raw.attempts === "number" && Number.isFinite(raw.attempts) ? raw.attempts : 0,
  };
  if (raw.start !== undefined) step.start = raw.start;
  if (raw.end !== undefined) step.end = raw.end;
  if (typeof raw.error === "string") step.error = raw.error;
  if (Array.isArray(raw.sources)) step.sources = raw.sources;
  if (Array.isArray(raw.units)) {
    step.units = raw.units.map((u) => {
      if (!isRecord(u)) return u;
      const unit: Record<string, unknown> = { ...u };
      if (unit.error === null) delete unit.error;
      if (unit.feedback === null) delete unit.feedback;
      if (unit.response_id === null) delete unit.response_id;
      if (unit.notes === null) delete unit.notes;
      return unit;
    });
  }
  if (Array.isArray(raw.rounds)) step.rounds = raw.rounds;
  if (Array.isArray(raw.events)) step.events = raw.events;
  if (Array.isArray(raw.advisories)) step.advisories = raw.advisories;
  if (typeof raw.requests === "number") step.requests = raw.requests;
  if (isRecord(raw.draft)) step.draft = raw.draft;
  if (Array.isArray(raw.unresolved)) step.unresolved = raw.unresolved;
  if (isRecord(raw.result)) {
    step.result =
      stepKey === "report"
        ? (migrateReport(raw.result) as unknown as Record<string, unknown>)
        : raw.result;
  }
  return StepStateSchema.parse(step);
}

function normalizePreviousReport(raw: unknown): PreviousReport | undefined {
  if (!isRecord(raw) || !isRecord(raw.result)) {
    return undefined;
  }
  const references: Record<string, { url: string; title: string }> = {};
  if (isRecord(raw.references)) {
    for (const [key, value] of Object.entries(raw.references)) {
      if (isRecord(value) && typeof value.url === "string" && typeof value.title === "string") {
        references[key] = { url: value.url, title: value.title };
      }
    }
  }
  return PreviousReportSchema.parse({
    result: migrateReport(raw.result),
    references,
  });
}

/**
 * Migrate any legacy v1 or modern v2 job JSON into a validated `JobRecord`.
 *
 * Preserves:
 * - Legacy `steps.news` step and its `result` intact so UI (`[news]` citations,
 *   recovery warning) and retry logic remain consistent across schema versions.
 * - Legacy v1 reports without `headline`.
 * - Legacy non-`outlook` cycle assumptions inside `steps.quality.result.assumptions.cycle`.
 * - `Partial` jobs with `previous_report` and pending `response_id` on units.
 * - Legacy `config` objects missing newer fields (`max_depth`, `search_budgets`, `include_candles`).
 */
export function migrateJob(raw: unknown): JobRecord {
  if (!isRecord(raw)) {
    throw new TypeError("Invalid job record: expected object");
  }

  const steps: Record<string, StepState> = {};
  if (isRecord(raw.steps)) {
    for (const [stepKey, stepVal] of Object.entries(raw.steps)) {
      steps[stepKey] = normalizeStep(stepKey, stepVal);
    }
  }

  const candidate: Record<string, unknown> = {
    schemaVersion: 2,
    id: typeof raw.id === "string" ? raw.id : "",
    symbol: typeof raw.symbol === "string" ? raw.symbol : "",
    name: typeof raw.name === "string" ? raw.name : "",
    market: typeof raw.market === "string" ? raw.market : null,
    question: typeof raw.question === "string" ? raw.question : "",
    mock: Boolean(raw.mock),
    status: raw.status,
    start: typeof raw.start === "string" ? raw.start : "",
    steps,
  };

  if (raw.end !== undefined) {
    candidate.end = raw.end;
  }
  if (typeof raw.error === "string") {
    candidate.error = raw.error;
  }
  if (isRecord(raw.config)) {
    candidate.config = StoredSettingsSchema.parse(raw.config);
  }
  if (typeof raw.strategy_id === "string" && raw.strategy_id.length > 0) {
    candidate.strategy_id = raw.strategy_id;
  }
  if (typeof raw.strategy_name === "string" && raw.strategy_name.length > 0) {
    candidate.strategy_name = raw.strategy_name;
  }
  if (isRecord(raw.prompts)) {
    const prompts: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.prompts)) {
      if (typeof v === "string") {
        prompts[k] = v;
      }
    }
    candidate.prompts = prompts;
  }
  if (raw.previous_report !== undefined && raw.previous_report !== null) {
    const migratedPrev = normalizePreviousReport(raw.previous_report);
    if (migratedPrev) {
      candidate.previous_report = migratedPrev;
    }
  }
  if (Array.isArray(raw.trace)) {
    candidate.trace = raw.trace;
  }

  return JobRecordSchema.parse(candidate);
}

/** Whether a job contains the legacy v1 `news` step (requires full re-run on recovery). */
export function hasLegacyNews(job: JobRecord): boolean {
  return Object.hasOwn(job.steps, "news");
}

/** Whether a job's quality step uses legacy non-`outlook` cycle DCF assumptions. */
export function hasLegacyCycle(job: JobRecord): boolean {
  const result = job.steps.quality?.result;
  if (!isRecord(result) || !isRecord(result.assumptions)) {
    return false;
  }
  const cycle = result.assumptions.cycle;
  if (!isRecord(cycle)) {
    return false;
  }
  return cycle.outlook == null;
}

/** Whether a report document is legacy v1 format (no `headline`). */
export function isLegacyV1Report(report: ReportDoc | undefined | null): boolean {
  return Boolean(report && !report.headline);
}

/** Extract all pending background `response_id` values across all step units. */
export function getPendingResponseIds(job: JobRecord): string[] {
  const ids: string[] = [];
  for (const step of Object.values(job.steps)) {
    for (const unit of step.units ?? []) {
      if (typeof unit.response_id === "string" && unit.response_id.length > 0) {
        ids.push(unit.response_id);
      }
    }
  }
  return ids;
}

/** Inspect legacy/compatibility flags on a migrated `JobRecord` for UI and retry logic. */
export function inspectLegacyJob(job: JobRecord): LegacyJobFlags {
  const reportResult = job.steps.report?.result;
  const legacyReport = isRecord(reportResult)
    ? typeof reportResult.headline !== "string" || reportResult.headline.length === 0
    : false;
  return {
    legacyNews: hasLegacyNews(job),
    legacyCycle: hasLegacyCycle(job),
    legacyReport,
    hasPreviousReport: Boolean(job.previous_report),
    pendingResponseIds: getPendingResponseIds(job),
  };
}
