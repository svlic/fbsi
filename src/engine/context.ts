/**
 * Token-efficient LLM context assembly, material pruning, slot-based valuation
 * table extraction, fiscal-calendar hints, and consistent 600-char note truncation.
 */

import { collectReferences } from "../shared/citations.js";
import type {
  FinancialRow,
  FinancialSnapshot,
  JobRecord,
  ResearchUnit,
  TableBlock,
  ValuationOutput,
} from "../shared/contracts.js";
import {
  DEFAULT_VALUATION_HOOKS,
  dataSources,
  methodFor,
  methodOptions,
  type PlanTopic,
  type StepKey,
  type StepValuationHooks,
} from "../steps/index.js";
import { latestQuarterlyTtm } from "../valuation/index.js";

/** Single-source note truncation limit (Fixes Drift #3). */
export const NOTE_TRUNCATE_LIMIT = 600;

const STRIP_MATERIAL_FIELDS = new Set(["history", "tables", "recent", "monthly_volume"]);
const DEEP_PRUNE_UPSTREAM = ["business", "product", "industry", "quality"] as const;
const DEEP_PRUNE_TABLES = [
  "segments",
  "customers",
  "roadmap",
  "comparison",
  "capacity",
  "balance",
  "drivers",
  "reconciliation",
  "cycles",
] as const;

const CITATION_REF_RE = /\[([a-z]+:\d+)\]/g;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function isoDayDiff(a: string, b: string): number {
  const ta = Date.parse(`${a}T00:00:00Z`);
  const tb = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return Number.NaN;
  return Math.round((ta - tb) / 86_400_000);
}

function pickFiniteFields(
  row: FinancialRow,
  keys: readonly (keyof FinancialRow)[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of keys) {
    const val = row[k];
    if (typeof val === "number" && Number.isFinite(val)) {
      out[k] = round2(val);
    }
  }
  return out;
}

/**
 * Build a compact, deterministic quarterly + TTM baseline summary so every LLM step
 * anchors on the freshest post-annual disclosures rather than stale annual filings.
 */
function buildLatestFinancialSnapshot(
  fin: Partial<FinancialSnapshot>,
  quoteIso?: string | null,
): Record<string, unknown> | null {
  const snap = latestQuarterlyTtm(fin, quoteIso);
  if (!snap.latestQuarter) return null;

  const annualRows = Array.isArray(fin.rows) ? fin.rows : [];
  const latestAnnual = annualRows.length > 0 ? annualRows[annualRows.length - 1] : null;
  const annualYear = typeof latestAnnual?.year === "string" ? latestAnnual.year : (fin.date ?? "—");
  const latestQ = snap.latestQuarter;

  const quarters = (Array.isArray(fin.quarters) ? fin.quarters : [])
    .filter((q) => q && typeof q.year === "string" && (!quoteIso || q.year <= quoteIso))
    .sort((a, b) => (a.year < b.year ? -1 : a.year > b.year ? 1 : 0));
  const findPrior = (days: number): FinancialRow | null => {
    for (let i = quarters.length - 1; i >= 0; i--) {
      const q = quarters[i]!;
      const diff = isoDayDiff(latestQ.year, q.year);
      if (Math.abs(diff - days) <= 16) return q;
    }
    return null;
  };
  const prevQ = findPrior(91);
  const yoyQ = findPrior(365);

  const qMetrics: Record<string, unknown> = {
    date: latestQ.year,
    ...pickFiniteFields(latestQ, [
      "revenue",
      "gross_profit",
      "operating_income",
      "ebit",
      "net_income",
      "eps",
      "ocf",
      "capex",
      "cash",
      "debt",
      "shares",
    ]),
  };
  if (typeof latestQ.ocf === "number" && typeof latestQ.capex === "number") {
    qMetrics.fcf = round2(latestQ.ocf - latestQ.capex);
  }
  if (typeof latestQ.cash === "number" && typeof latestQ.debt === "number") {
    qMetrics.net_debt = round2(latestQ.debt - latestQ.cash);
  }
  if (typeof latestQ.revenue === "number" && latestQ.revenue > 0) {
    qMetrics.annualized_revenue = round2(latestQ.revenue * 4);
    if (typeof prevQ?.revenue === "number" && prevQ.revenue > 0) {
      qMetrics.revenue_qoq_pct = `${((latestQ.revenue / prevQ.revenue - 1) * 100).toFixed(1)}%`;
    }
    if (typeof yoyQ?.revenue === "number" && yoyQ.revenue > 0) {
      qMetrics.revenue_yoy_pct = `${((latestQ.revenue / yoyQ.revenue - 1) * 100).toFixed(1)}%`;
    }
  }

  const out: Record<string, unknown> = {
    priority_rule: `最新季报（${latestQ.year}）新于最近年报（${annualYear}）：经营规模、盈利质量、现金流、资本结构（现金/债务/股本）及估值基期须优先采用最新单季与滚动四季（TTM）口径，年报仅作历史趋势对照。`,
    latest_quarter: qMetrics,
  };

  if (snap.ttm) {
    const ttmObj: Record<string, unknown> = {
      as_of: snap.ttm.year,
      ...pickFiniteFields(snap.ttm, [
        "revenue",
        "gross_profit",
        "operating_income",
        "ebit",
        "net_income",
        "da",
        "capex",
        "ocf",
        "delta_nwc",
        "cash",
        "debt",
        "shares",
        "common_equity",
        "total_assets",
      ]),
    };
    if (typeof snap.ttm.ocf === "number" && typeof snap.ttm.capex === "number") {
      ttmObj.fcf = round2(snap.ttm.ocf - snap.ttm.capex);
    }
    if (typeof snap.ttm.cash === "number" && typeof snap.ttm.debt === "number") {
      ttmObj.net_debt = round2(snap.ttm.debt - snap.ttm.cash);
    }
    if (
      typeof snap.ttm.revenue === "number" &&
      typeof latestAnnual?.revenue === "number" &&
      latestAnnual.revenue > 0
    ) {
      ttmObj.vs_latest_annual_revenue_pct = `${((snap.ttm.revenue / latestAnnual.revenue - 1) * 100).toFixed(1)}%`;
    }
    out.ttm = ttmObj;
  }

  return out;
}

/** Provide an explicit fiscal-to-calendar hint when fiscal year-end is not Dec 31. */
export function fiscalCalendarHint(data: Record<string, unknown>): string | null {
  const fin = data.financials as Partial<FinancialSnapshot> | undefined;
  if (!fin || typeof fin !== "object") return null;
  const fyEnd = fin.date;
  if (typeof fyEnd !== "string" || fyEnd.length < 10) return null;
  const monthStr = fyEnd.slice(5, 7);
  if (monthStr === "12") return null;
  const monthNum = Number.parseInt(monthStr, 10);
  if (!Number.isFinite(monthNum) || monthNum < 1 || monthNum > 12) return null;
  return (
    `公司财年末为每年 ${monthNum} 月（最近年报 ${fyEnd}，非自然年），` +
    "首次提及财年/财季编号（如 FY27Q3）时须括号注明对应公历月份或期末。"
  );
}

/** Strip raw URLs from LLM context to save ~25% input tokens without losing citation IDs. */
export function compactRefs(
  refs: Readonly<Record<string, { url?: string; title?: string } | string>>,
  limit = 60,
): Record<string, string> {
  const compact: Record<string, string> = {};
  for (const [ref, link] of Object.entries(refs)) {
    if (link !== null && typeof link === "object") {
      const title = (link.title ?? "").trim();
      compact[ref] = title ? title.slice(0, limit) : ref;
    } else {
      compact[ref] = String(link).slice(0, limit);
    }
  }
  return compact;
}

function isReviewScenarioTable(table: TableBlock): boolean {
  if (table.slot) return table.slot === "dcf_scenarios" || table.slot === "forward_scenarios";
  return table.title.startsWith("收入增速情景") || table.title.includes("情景分析");
}

function isReviewCoreValuationTable(table: TableBlock): boolean {
  if (table.slot) {
    return (
      table.slot === "dcf_bridge" ||
      table.slot === "dcf_sensitivity" ||
      table.slot === "trailing_pe" ||
      table.slot === "current_multiples" ||
      table.slot === "relative_valuation" ||
      table.slot === "forward_valuation" ||
      table.slot === "forward_sensitivity" ||
      table.slot === "forward_crosscheck"
    );
  }
  return (
    table.title.startsWith("基准估值") ||
    table.title.startsWith("每股价值敏感性") ||
    table.title.startsWith("滚动盈利") ||
    table.title.startsWith("现价倍数") ||
    table.title.startsWith("同业") ||
    table.title.includes("估值桥") ||
    table.title.includes("敏感性矩阵") ||
    table.title.includes("多维度交叉验证")
  );
}

function normalizeUnitNotes(notes: ResearchUnit["notes"]): string {
  if (!notes) return "";
  return Array.isArray(notes) ? notes.join("\n") : notes;
}

export function contextFor(
  step: StepKey,
  job: Pick<JobRecord, "start" | "symbol" | "name" | "question" | "steps">,
  data: Record<string, unknown>,
  current: ResearchUnit,
  valuationHooks: StepValuationHooks = DEFAULT_VALUATION_HOOKS,
  verificationTargets?: readonly { sourceStep: string; kind: string; question: string }[],
): Record<string, unknown> {
  const state = job.steps[step]!;
  const isSearch = current.kind === "search";
  const depth = current.depth;

  const materials: Record<string, Record<string, unknown>> = {};
  for (const [k, item] of Object.entries(data)) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const pruned: Record<string, unknown> = {};
    for (const [field, val] of Object.entries(item as Record<string, unknown>)) {
      if (!STRIP_MATERIAL_FIELDS.has(field)) {
        pruned[field] = val;
      }
    }
    materials[k] = pruned;
  }

  // Attach pre-computed latest-quarter + TTM snapshot BEFORE any quarterly pruning
  // so every LLM step anchors on the freshest quarterly/TTM baseline instead of stale annuals.
  if (materials.financials && data.financials && typeof data.financials === "object") {
    const pricesObj = data.prices as { date?: unknown } | undefined;
    const quoteIso = typeof pricesObj?.date === "string" ? pricesObj.date : null;
    const latestSnap = buildLatestFinancialSnapshot(
      data.financials as Partial<FinancialSnapshot>,
      quoteIso,
    );
    if (latestSnap) {
      materials.financials.latest_snapshot = latestSnap;
    }
  }

  // Prune profile.summary aggressively: only plan depth=0 search needs an 800-char overview.
  if (materials.profile && typeof materials.profile.summary === "string") {
    if (step === "plan" && isSearch && depth === 0) {
      materials.profile.summary = materials.profile.summary.slice(0, 800);
    } else {
      delete materials.profile.summary;
    }
  }

  // Route valuation tables by explicit `slot` (with title prefix fallback for legacy fixtures).
  if (step === "review" && data.valuation && materials.valuation) {
    const val = data.valuation as ValuationOutput;
    if (val.cycle) {
      const prunedCycle: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val.cycle)) {
        if (k !== "charts" && k !== "bridge_chart" && k !== "inputs") {
          prunedCycle[k] = v;
        }
      }
      materials.valuation.cycle = prunedCycle;
    }
    for (const table of val.tables ?? []) {
      if (isReviewScenarioTable(table)) {
        materials.valuation.scenarios = table.rows;
      } else if (isReviewCoreValuationTable(table)) {
        materials.valuation[table.title] = table.rows;
      }
    }
  }

  if (step === "verify") {
    // Keep verify context lean: latest fiscal year, peers/consensus/valuation summary,
    // and prune verbose upstream tables to save tokens.
    if (materials.financials && Array.isArray(materials.financials.rows)) {
      materials.financials.rows = materials.financials.rows.slice(-1);
    }
    if (materials.financials && Array.isArray(materials.financials.quarters)) {
      materials.financials.quarters = materials.financials.quarters.slice(-4);
    }
    for (const upstream of DEEP_PRUNE_UPSTREAM) {
      const upObj = materials[upstream];
      if (!upObj) continue;
      for (const tblKey of DEEP_PRUNE_TABLES) {
        delete upObj[tblKey];
      }
    }
  } else if (isSearch || depth > 0) {
    if (step === "review") {
      if (materials.financials && Array.isArray(materials.financials.rows)) {
        materials.financials.rows = materials.financials.rows.slice(-1);
      }
      if (depth > 0) {
        delete materials.peers;
      }
    } else if (isSearch && depth > 0 && materials.financials) {
      if (Array.isArray(materials.financials.rows)) {
        materials.financials.rows = materials.financials.rows.slice(-1);
      }
      if (Array.isArray(materials.financials.quarters)) {
        materials.financials.quarters = materials.financials.quarters.slice(-5);
      }
      for (const upstream of DEEP_PRUNE_UPSTREAM) {
        const upObj = materials[upstream];
        if (!upObj) continue;
        for (const tblKey of DEEP_PRUNE_TABLES) {
          delete upObj[tblKey];
        }
      }
    }
  }

  const shared = collectReferences(job.steps, Object.keys(data));
  const used = new Set<string>();
  const serializedMaterials = JSON.stringify(materials);
  for (const match of serializedMaterials.matchAll(CITATION_REF_RE)) {
    if (match[1]) used.add(match[1]);
  }
  const refs: Record<string, { url: string; title: string }> = {};
  for (const [ref, link] of Object.entries(shared)) {
    if (used.has(ref)) {
      refs[ref] = link;
    }
  }
  Object.assign(refs, collectReferences(job.steps, [step]));

  const context: Record<string, unknown> = {
    date: job.start.slice(0, 10),
    symbol: job.symbol,
    company: job.name,
    question: job.question,
    materials,
    references: compactRefs(refs, isSearch ? 40 : 60),
  };

  if (step === "verify" && verificationTargets && verificationTargets.length > 0) {
    context.verification_targets = verificationTargets.map((t) => ({
      source: t.sourceStep,
      kind: t.kind,
      question: t.question,
    }));
  }

  const cal = fiscalCalendarHint(data);
  if (cal) {
    context.fiscal_calendar = cal;
  }

  const plan = data.plan as { topics?: PlanTopic[] } | undefined;
  const topics = Array.isArray(plan?.topics) ? plan.topics : [];

  if (step === "industry" && "financials" in data) {
    context.method_options = methodOptions(data, valuationHooks);
  } else if (step === "quality") {
    context.valuation_method = methodFor(data, valuationHooks);
  } else if (step === "review") {
    const quality = data.quality as { method?: string } | undefined;
    context.valuation_method = quality?.method || methodFor(data, valuationHooks);
  }

  if (current.topic) {
    const matched = topics.find((t) => t.title === current.topic);
    if (matched) {
      context.assignment = matched;
    }
  }

  if (current.fields && "findings" in current.fields) {
    const topicSources: Record<string, string[]> = {};
    for (const t of topics) {
      if (t.owner !== step) continue;
      const seen = new Set<string>();
      for (const round of state.rounds ?? []) {
        if (round.assignment !== t.title) continue;
        for (const ref of Object.keys(round.citations)) {
          seen.add(ref);
        }
      }
      topicSources[t.title] = [...seen];
    }
    context.topic_sources = topicSources;
  }

  if (state.rounds && state.rounds.length > 0) {
    let notes = (state.units ?? [])
      .map((u) => normalizeUnitNotes(u.notes))
      .filter((n) => n.length > 0);
    if (isSearch) {
      notes = notes.map((n) =>
        n.length <= NOTE_TRUNCATE_LIMIT ? n : `${n.slice(0, NOTE_TRUNCATE_LIMIT)}…（节选）`,
      );
    } else if (depth > 0) {
      const edge = Math.max(1, Math.floor(NOTE_TRUNCATE_LIMIT / depth));
      notes = notes.map((n) =>
        n.length <= 2 * edge ? n : `${n.slice(0, edge)}\n（中间已省略）\n${n.slice(-edge)}`,
      );
    }
    context.notes = notes.join("\n\n");
    context.evidence = state.rounds.map((t) => ({
      topic: t.topic,
      refs: Object.keys(t.citations),
    }));
  }

  if (isSearch) {
    if (depth > 0 || current.dedicated) {
      context.follow_up = current.title;
    }
    context.pending = (state.units ?? [])
      .filter((u) => u !== current && u.status === "Pending")
      .map((u) => u.title);
  } else {
    context.data_sources = dataSources(materials);
  }

  if (state.draft && Object.keys(state.draft).length > 0) {
    context.completed_fields = state.draft;
  }
  if (state.unresolved && state.unresolved.length > 0) {
    context.unresolved = state.unresolved;
  }

  return context;
}
