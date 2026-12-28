/**
 * Report compiler producing strongly-typed `ReportDoc` (`schemaVersion: 2`),
 * explicit section `kind` & table `slot` IDs, historical trend charts,
 * prioritized audit buckets (P1..P5 / T1..T5), citation renumbering,
 * optional 20-day candlesticks, and numeric valuation recomputation verification.
 */

import { type ClockPort, createSystemClock, formatBeijingIso } from "../ports/index.js";
import {
  canonicalizeCitationUrl,
  cleanCitationDisplayUrl,
  collapseDuplicateCitations,
  collectReferences,
} from "../shared/citations.js";
import { SOURCES } from "../shared/constants.js";
import type {
  ChartSpec,
  ConsensusEstimate,
  ConsensusSnapshot,
  CycleOutput,
  FinancialRow,
  FinancialSnapshot,
  JobRecord,
  MarketPrices,
  PeersSnapshot,
  ProfileSnapshot,
  ReportDoc,
  ReportSection,
  ReportSectionKind,
  Subsection,
  TableBlock,
  ValuationOutput,
} from "../shared/contracts.js";
import { SCOPES, type StepKey } from "../steps/index.js";
import { calculate, valuationNumbersEqual } from "../valuation/index.js";
import { cleanGapText, dedupeSemanticGaps, isFutureTrackingItem } from "./gaps.js";

const HISTORICAL_SLOTS = new Set(["history_profit", "history_cashflow", "history_balance"]);

export interface ValuationComputePort {
  calculate: typeof calculate;
  valuationNumbersEqual: typeof valuationNumbersEqual;
}

export const DEFAULT_VALUATION_COMPUTE: ValuationComputePort = {
  calculate,
  valuationNumbersEqual,
};

export function calculateValuationFromDeps(
  d: Record<string, unknown>,
  valuationPort: ValuationComputePort = DEFAULT_VALUATION_COMPUTE,
): ValuationOutput {
  const quality = d.quality as { assumptions?: unknown; method?: string | null };
  return valuationPort.calculate(
    d.profile as ProfileSnapshot,
    d.financials as FinancialSnapshot,
    d.prices as MarketPrices,
    (quality?.assumptions ?? null) as never,
    d.consensus as ConsensusSnapshot | undefined,
    d.peers as PeersSnapshot | undefined,
    quality?.method ?? undefined,
  );
}

function parseIsoDateUtcMs(iso: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return Date.parse(iso);
  return Date.UTC(
    Number.parseInt(match[1]!, 10),
    Number.parseInt(match[2]!, 10) - 1,
    Number.parseInt(match[3]!, 10),
  );
}

function daysBetween(isoLater: string, isoEarlier: string): number {
  return Math.round((parseIsoDateUtcMs(isoLater) - parseIsoDateUtcMs(isoEarlier)) / 86_400_000);
}

function roundTo(n: number, decimals: number): number {
  const factor = 10 ** decimals;
  const scaled = n * factor;
  const floored = Math.floor(scaled);
  const diff = scaled - floored;
  const eps = 1e-12;
  let rounded: number;
  if (Math.abs(diff - 0.5) <= eps) {
    rounded = floored % 2 === 0 ? floored : floored + 1;
  } else {
    rounded = Math.round(scaled);
  }
  const result = rounded / factor;
  return Object.is(result, -0) ? 0 : result;
}

function formatComma2(n: number): string {
  const clean = Object.is(n, -0) || Math.abs(n) < 1e-12 ? 0 : n;
  return clean.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatPct1(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatSignedPct1(ratio: number): string {
  const pct = ratio * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function quarterlyTrend(rows: readonly FinancialRow[], currency: string): ChartSpec | null {
  const history: FinancialRow[] = [];
  const slice = rows.slice(-12);
  for (let i = slice.length - 1; i >= 0; i--) {
    const row = slice[i]!;
    if (row.revenue === null || row.revenue === undefined) break;
    if (history.length > 0) {
      const days = daysBetween(history[history.length - 1]!.year, row.year);
      if (days < 75 || days > 107) break;
    }
    history.push(row);
  }
  if (history.length < 2) return null;
  history.reverse();

  const chart: ChartSpec = {
    labels: history.map((q) => q.year.slice(0, 7)),
    name: "收入",
    values: history.map((q) => q.revenue as number),
    title: `单季收入走势（百万 ${currency}）`,
  };

  if (history.every((q) => q.net_income !== null && q.net_income !== undefined)) {
    chart.title = `单季收入与净利润（百万 ${currency}）`;
    chart.series = [{ name: "净利润", values: history.map((q) => q.net_income as number) }];
  } else if (
    (history[0]!.revenue ?? 0) > 0 &&
    (history[0]!.eps ?? 0) > 0 &&
    history.every((q) => q.eps !== null && q.eps !== undefined)
  ) {
    const baseRev = history[0]!.revenue!;
    const baseEps = history[0]!.eps!;
    chart.title = "单季收入与摊薄 EPS 走势（首季＝100）";
    chart.values = history.map((q) => roundTo(((q.revenue ?? 0) / baseRev) * 100, 1));
    chart.series = [
      {
        name: "摊薄 EPS",
        values: history.map((q) => roundTo(((q.eps ?? 0) / baseEps) * 100, 1)),
      },
    ];
  }
  return chart;
}

export function quarterlyResults(
  fin: Partial<FinancialSnapshot>,
  date: string,
  supplement?: FinancialRow | null,
): [TableBlock[], ChartSpec | null] {
  const rows = (fin.quarters ?? []).filter((q) => q.year <= date).map((q) => ({ ...q }));
  if (rows.length === 0) return [[], null];
  if (supplement && supplement.year === rows[rows.length - 1]!.year) {
    rows[rows.length - 1] = { ...supplement };
  }

  const latest = rows[rows.length - 1]!;
  const findPrior = (days: number): Partial<FinancialRow> => {
    for (let i = rows.length - 1; i >= 0; i--) {
      const q = rows[i]!;
      if (Math.abs(daysBetween(latest.year, q.year) - days) <= 16) {
        return q;
      }
    }
    return {};
  };

  const prev = findPrior(91);
  const year = findPrior(365);

  const table: string[][] = [
    [
      "指标",
      latest.year + (latest.source ?? ""),
      prev.year ?? "上季",
      "环比",
      year.year ?? "上年同期",
      "同比",
    ],
  ];

  const hasOpInc = typeof latest.operating_income === "number";
  const hasEbit = typeof latest.ebit === "number";
  const ebitOpGap =
    hasOpInc && hasEbit ? (latest.operating_income as number) - (latest.ebit as number) : 0;
  const ebitDiverges =
    hasOpInc &&
    hasEbit &&
    Math.abs(ebitOpGap) >
      0.02 *
        Math.max(Math.abs(latest.operating_income as number), Math.abs(latest.ebit as number), 1);

  const metrics: readonly (readonly [keyof FinancialRow, string])[] = [
    ["revenue", "收入"],
    ["gross_profit", "毛利润"],
    ...(hasOpInc ? ([["operating_income", "营业利润（GAAP）"]] as const) : []),
    ["ebit", ebitDiverges ? "EBIT（数据商口径）" : "EBIT"],
    ["net_income", "净利润"],
    ["eps", "摊薄 EPS"],
    ["ocf", "经营现金流"],
    ["capex", "资本开支"],
  ];

  for (const [key, name] of metrics) {
    const current = latest[key];
    if (typeof current !== "number") continue;
    const row = [name, formatComma2(current)];
    for (const q of [prev, year]) {
      const x = q[key];
      if (typeof x === "number") {
        row.push(formatComma2(x), x > 0 ? formatSignedPct1(current / x - 1) : "—");
      } else {
        row.push("—", "—");
      }
    }
    table.push(row);

    if ((key === "gross_profit" || key === "operating_income") && (latest.revenue ?? 0) > 0) {
      const margin = current / latest.revenue!;
      const marginLabel = key === "gross_profit" ? "毛利率" : "GAAP 营业利润率";
      const mRow = [marginLabel, formatPct1(margin)];
      for (const q of [prev, year]) {
        const qVal = q[key];
        if (typeof qVal !== "number" || typeof q.revenue !== "number" || q.revenue <= 0) {
          mRow.push("—", "—");
        } else {
          const old = qVal / q.revenue;
          const diff = (margin - old) * 100;
          mRow.push(formatPct1(old), `${diff >= 0 ? "+" : ""}${diff.toFixed(1)} 个百分点`);
        }
      }
      table.push(mRow);
    }
  }

  const noteParts = ["缺少可比季度或基数非正时不计算增速。"];
  if (ebitDiverges) {
    noteParts.push(
      `最新单季 GAAP 营业利润（${formatComma2(latest.operating_income as number)}）与数据商 EBIT（${formatComma2(latest.ebit as number)}）相差 ${formatComma2(ebitOpGap)} 百万（数据商 EBIT 含非经营损益/公允价值变动等，经营趋势须以 GAAP 营业利润为准）。`,
    );
  }
  if (hasOpInc) {
    noteParts.push("季度日期为数据商归集标签，52/53 周财制公司的实际财季期末可能相差数日。");
  }

  const currency = fin.currency || "币种未知";
  return [
    [
      {
        slot: "quarterly_results",
        title: `单季业绩（百万 ${currency}，每股除外）`,
        rows: table,
        note: noteParts.join(""),
      },
    ],
    quarterlyTrend(rows, currency),
  ];
}

function leadSentence(text: string): string {
  const clean = text.replace(/\[[^\]]+\]/g, "");
  const first = (clean.split(/[。！？\n]/, 1)[0] ?? "").trim().replace(/^结论：/, "");
  return first.length >= 5 && first.length <= 40 ? first : "";
}

const LEADING_CITATIONS_RE = /^(?:\s*\[[^\]]+\])+/;

function bodyAfter(title: string, text: string): string {
  if (!title) return text;
  const prefix = `${title}。`;
  if (!text.startsWith(prefix)) return text;
  let rest = text.slice(prefix.length);
  const citeMatch = LEADING_CITATIONS_RE.exec(rest);
  const leadCites = citeMatch ? [...citeMatch[0].matchAll(/\[[^\]]+\]/g)].map((m) => m[0]) : [];
  if (citeMatch) {
    rest = rest.slice(citeMatch[0].length);
  }
  rest = rest.trim();
  if (!rest) return text;
  // Only strip a cited lead sentence when every citation on it is already grounded in `rest`
  // so citations are never orphaned or misattributed to an unrelated paragraph.
  if (leadCites.some((c) => !rest.includes(c))) {
    return text;
  }
  return rest;
}

/**
 * Strip a verbatim duplicate lead sentence for cover/banner sections (`abstract`, `technicals`),
 * preserving any unique citations on the stripped lead by attaching them to the first remaining paragraph.
 */
function stripDuplicateLead(title: string, text: string): string {
  if (!title) return text;
  const prefix = `${title}。`;
  if (!text.startsWith(prefix)) return text;
  let rest = text.slice(prefix.length);
  const citeMatch = LEADING_CITATIONS_RE.exec(rest);
  const leadCites = citeMatch ? [...citeMatch[0].matchAll(/\[[^\]]+\]/g)].map((m) => m[0]) : [];
  if (citeMatch) {
    rest = rest.slice(citeMatch[0].length);
  }
  rest = rest.trim();
  if (!rest) return text;
  const missing = leadCites.filter((c) => !rest.includes(c));
  if (missing.length === 0) return rest;
  const newlineIdx = rest.indexOf("\n");
  if (newlineIdx === -1) {
    return `${rest}${missing.join("")}`;
  }
  return `${rest.slice(0, newlineIdx)}${missing.join("")}${rest.slice(newlineIdx)}`;
}

function buildExhibit(
  d: Record<string, unknown>,
  step: StepKey,
  field: string,
  title: string,
  headersOverride?: readonly string[],
): TableBlock[] {
  const stepData = d[step] as Record<string, unknown> | undefined;
  const rows = stepData?.[field];
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const rawSpec = headersOverride ?? SCOPES[step]?.[field] ?? SCOPES.product?.[field];
  let headers = Array.isArray(rawSpec) ? [...rawSpec] : [];
  const firstRow = rows[0] as unknown[];
  const width = Array.isArray(firstRow) ? firstRow.length : 0;
  if (width < headers.length) {
    headers = headers.slice(0, width);
  } else if (width > headers.length) {
    for (let n = headers.length + 1; n <= width; n++) {
      headers.push(`列${n}`);
    }
  }
  return [
    {
      slot: "exhibit",
      title,
      rows: [headers, ...(rows as string[][]).map((r) => [...r])],
      narrative: true,
    },
  ];
}

const SKIP_SNAPSHOT_KEYS = new Set([
  "date",
  "source",
  "warning",
  "advisories",
  "estimates",
  "multiples",
]);

function buildSnapshot(
  d: Record<string, unknown>,
  key: string,
  title: string,
  headers: readonly string[],
): TableBlock[] {
  const obj = d[key] as Record<string, unknown> | undefined;
  if (!obj || typeof obj !== "object") return [];
  const rows: string[][] = [];
  for (const [name, value] of Object.entries(obj)) {
    if (
      SKIP_SNAPSHOT_KEYS.has(name) ||
      (key === "peers" && name === "currency") ||
      value === null ||
      value === undefined
    ) {
      continue;
    }
    const formatted =
      typeof value === "number"
        ? Number.isInteger(value)
          ? String(value)
          : formatComma2(value)
        : String(value);
    rows.push([name, formatted]);
  }
  let note: string | undefined;
  if (key === "consensus" && Array.isArray(obj.estimates) && obj.estimates.length > 0) {
    const estimates = obj.estimates as ConsensusEstimate[];
    const hasSummaryEps = "远期 EPS" in obj || "本财年预期 EPS" in obj;
    const estSummaries: string[] = [];
    for (const est of estimates) {
      if (!est || typeof est !== "object") continue;
      const parts: string[] = [];
      if (typeof est.eps === "number") {
        let epsStr = `EPS ${formatComma2(est.eps)} ${est.currency}`;
        if (typeof est.eps_low === "number" && typeof est.eps_high === "number") {
          epsStr += `（区间 ${formatComma2(est.eps_low)}–${formatComma2(est.eps_high)}）`;
        }
        parts.push(epsStr);
      }
      if (typeof est.revenue === "number") {
        parts.push(`收入 ${formatComma2(est.revenue)} 百万 ${est.currency}`);
      }
      if (parts.length > 0) {
        const line = `${parts.join("；")} · ${est.basis}`;
        estSummaries.push(`FY${est.year}：${line}`);
        if (hasSummaryEps) {
          rows.push([`FY${est.year} 年度一致预期`, line]);
        }
      }
    }
    note = hasSummaryEps
      ? "摘要行「远期 EPS」取自 Yahoo 报价摘要，年度行取自 earningsTrend 分析师预测明细，两者在更新时点或样本口径上可能存在微小差异；比较自主预测须以明确标注财年与口径的年度行为准。"
      : `年度一致预期明细：${estSummaries.join("；")}。`;
  }
  return rows.length > 0
    ? [
        {
          slot: "snapshot",
          title,
          rows: [[...headers], ...rows],
          narrative: true,
          ...(note ? { note } : {}),
        },
      ]
    : [];
}

interface TopicLike {
  title: string;
  owner: string;
  question: string;
  metric?: string;
}

function formatChapter(
  d: Record<string, unknown>,
  topics: readonly TopicLike[],
  owner: StepKey,
  defaultTitle: string,
  ...paragraphs: Array<string | null | undefined>
): [string, string, Subsection[]] {
  const stepData = (d[owner] ?? {}) as { findings?: string[][] };
  const findings = new Map<string, string[]>();
  for (const row of stepData.findings ?? []) {
    if (Array.isArray(row) && row.length >= 5) {
      findings.set(row[0]!, row.slice(1));
    }
  }
  const mainText = paragraphs.filter((p): p is string => Boolean(p));
  let heading = mainText.length > 0 ? leadSentence(mainText[0]!) : "";
  const subsections: Subsection[] = [];

  for (const topic of topics) {
    if (topic.owner !== owner || !findings.has(topic.title)) continue;
    const [answer, evidence, counter, impact] = findings.get(topic.title)!;
    if (!heading && answer) {
      heading = leadSentence(answer);
    }
    const body = [answer, evidence, counter, impact]
      .filter((part): part is string => Boolean(part?.trim()))
      .map((part) => part.trim())
      .join("\n");
    subsections.push({ title: topic.title, text: body });
  }
  return [heading || defaultTitle, mainText.join("\n"), subsections];
}

function attachHistoricalCharts(
  historicalTables: readonly TableBlock[],
  fin: FinancialSnapshot,
): TableBlock[] {
  const tables = historicalTables.map((t) => ({ ...t }));
  const rows = fin.rows ?? [];
  const currency = fin.currency || "币种未知";

  const findTable = (slot: string, fallbackIndex: number): TableBlock | undefined => {
    const bySlot = tables.find((t) => t.slot === slot);
    if (bySlot) return bySlot;
    return tables[fallbackIndex];
  };

  // history_profit -> revenue & net income + margin trends
  const profitTable = findTable("history_profit", 0);
  if (profitTable) {
    const series = rows.filter((x) => typeof x.revenue === "number");
    const profitCharts: ChartSpec[] = [];
    if (series.length > 0) {
      const revChart: ChartSpec = {
        title: `历年收入（百万 ${currency}）`,
        labels: series.map((x) => x.year),
        name: "收入",
        values: series.map((x) => x.revenue as number),
      };
      if (series.length >= 2 && series.every((x) => typeof x.net_income === "number")) {
        revChart.title = `历年收入与净利润走势（百万 ${currency}）`;
        revChart.series = [{ name: "净利润", values: series.map((x) => x.net_income as number) }];
      }
      profitCharts.push(revChart);

      const marginRows = series.filter((x) => (x.revenue ?? 0) > 0);
      if (marginRows.length > 0) {
        const useOpInc = marginRows.every((x) => typeof x.operating_income === "number");
        const marginSpecs: readonly [string, keyof FinancialRow][] = [
          ["毛利率", "gross_profit"],
          [useOpInc ? "GAAP 营业利润率" : "营业利润率", useOpInc ? "operating_income" : "ebit"],
          ["净利率", "net_income"],
        ];
        const available: Array<[string, number[]]> = [];
        for (const [name, key] of marginSpecs) {
          if (
            marginRows.every((x) => typeof x[key] === "number") &&
            (key === "gross_profit" || marginRows.length >= 2)
          ) {
            available.push([
              name,
              marginRows.map((x) => roundTo((100 * (x[key] as number)) / x.revenue!, 2)),
            ]);
          }
        }
        if (available.length > 0) {
          const [firstName, firstVals] = available[0]!;
          const marginChart: ChartSpec = {
            title: available.length > 1 ? "历年盈利能力走势（%）" : `历年${firstName}（%）`,
            labels: marginRows.map((x) => x.year),
            name: firstName,
            values: firstVals,
          };
          if (available.length > 1) {
            marginChart.series = available.slice(1).map(([name, values]) => ({ name, values }));
          }
          profitCharts.push(marginChart);
        }
      }
    }
    if (profitCharts.length > 0) {
      profitTable.charts = profitCharts;
    }
  }

  // history_cashflow & history_balance -> paired 3-series charts
  const tripleSpecs: readonly {
    slot: string;
    fallbackIndex: number;
    title: string;
    k1: keyof FinancialRow;
    n1: string;
    k2: keyof FinancialRow;
    n2: string;
    nDiff: string;
    a: keyof FinancialRow;
    b: keyof FinancialRow;
  }[] = [
    {
      slot: "history_cashflow",
      fallbackIndex: 1,
      title: "历年现金流与资本开支走势",
      k1: "ocf",
      n1: "经营现金流",
      k2: "capex",
      n2: "资本开支",
      nDiff: "自由现金流",
      a: "ocf",
      b: "capex",
    },
    {
      slot: "history_balance",
      fallbackIndex: 2,
      title: "历年现金、总债务与净负债走势",
      k1: "cash",
      n1: "现金",
      k2: "debt",
      n2: "总债务",
      nDiff: "净负债",
      a: "debt",
      b: "cash",
    },
  ];

  for (const spec of tripleSpecs) {
    const target = findTable(spec.slot, spec.fallbackIndex);
    if (!target) continue;
    const valid = rows.filter(
      (x) => typeof x[spec.k1] === "number" && typeof x[spec.k2] === "number",
    );
    if (valid.length >= 2) {
      target.charts = [
        {
          title: `${spec.title}（百万 ${currency}）`,
          labels: valid.map((x) => x.year),
          name: spec.n1,
          values: valid.map((x) => roundTo(x[spec.k1] as number, 2)),
          series: [
            { name: spec.n2, values: valid.map((x) => roundTo(x[spec.k2] as number, 2)) },
            {
              name: spec.nDiff,
              values: valid.map((x) => roundTo((x[spec.a] as number) - (x[spec.b] as number), 2)),
            },
          ],
        },
      ];
    }
  }

  return tables;
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function buildAuditLines(
  job: Pick<JobRecord, "question" | "steps">,
  topics: readonly TopicLike[],
  maxPerBucket = 5,
  verifyResult?: Record<string, unknown> | null,
): string[] {
  const audit: string[] = [];
  if (job.question) {
    audit.push(`【研究要求】${job.question}`);
  }
  if (topics.length > 0) {
    audit.push("【核心研究议题】");
    for (let i = 0; i < topics.length; i++) {
      const topic = topics[i]!;
      audit.push(`${i + 1}. ${topic.title}：${topic.question}`);
    }
  }

  const verify =
    verifyResult ?? (job.steps.verify?.result as Record<string, unknown> | undefined) ?? null;
  const verifySummary = verify && typeof verify.summary === "string" ? verify.summary.trim() : "";
  const verifyResolved =
    verify && Array.isArray(verify.resolved) ? (verify.resolved as string[][]) : [];
  const verifyRemaining =
    verify && Array.isArray(verify.remaining_gaps) ? (verify.remaining_gaps as string[][]) : [];
  const hasVerifyClosure =
    verify !== null && (verifyResolved.length > 0 || verifyRemaining.length > 0);

  if (verifySummary && hasVerifyClosure) {
    audit.push(`缺口补查与核验结论：${verifySummary}`);
  }

  const priorityOrder = hasVerifyClosure
    ? (["review"] as const)
    : (["review", "quality", "business", "product", "industry"] as const);
  const steps = job.steps;
  const rawCandidates: string[] = [];
  for (const key of priorityOrder) {
    const step = steps[key];
    if (!step) continue;
    const deferred = (step.units ?? []).filter((u) => u.deferred).map((u) => u.title);
    rawCandidates.push(...dedupeStrings([...deferred, ...(step.unresolved ?? [])]));
  }
  if (steps.plan) {
    const planStep = steps.plan;
    const planDeferred = (planStep.units ?? []).filter((u) => u.deferred).map((u) => u.title);
    const planItems =
      topics.length > 0
        ? planDeferred
        : dedupeStrings([...planDeferred, ...(planStep.unresolved ?? [])]);
    rawCandidates.push(...planItems);
  }

  // Also include future-tracking items from upstream steps even when verify closed current gaps.
  if (hasVerifyClosure) {
    for (const key of ["quality", "business", "product", "industry"] as const) {
      const step = steps[key];
      if (!step) continue;
      for (const raw of step.unresolved ?? []) {
        if (isFutureTrackingItem(raw)) {
          rawCandidates.push(raw);
        }
      }
    }
  }

  const verifiedRemainingLines = verifyRemaining
    .filter((row) => Array.isArray(row) && row.length >= 3 && row[0]?.trim())
    .map((row) => `${row[0]!.trim()}（影响：${row[1]!.trim()}；${row[2]!.trim()}）`);

  const dedupedRaw = dedupeSemanticGaps(rawCandidates);
  const currentFromSteps: string[] = [];
  const futureItems: string[] = [];
  for (const item of dedupedRaw) {
    const clean = cleanGapText(item);
    if (!clean) continue;
    if (isFutureTrackingItem(clean)) {
      futureItems.push(clean);
    } else {
      currentFromSteps.push(clean);
    }
  }

  const currentGaps = dedupeSemanticGaps([...verifiedRemainingLines, ...currentFromSteps]);

  if (currentGaps.length > 0) {
    audit.push("【当前公开披露缺口（按影响优先级排序）】");
    currentGaps.slice(0, maxPerBucket).forEach((q, idx) => {
      audit.push(`P${idx + 1} 待核实：${q}`);
    });
    if (currentGaps.length > maxPerBucket) {
      audit.push(
        `（其余 ${currentGaps.length - maxPerBucket} 项次要公开披露缺口已归档于研究过程记录）`,
      );
    }
  }
  if (futureItems.length > 0) {
    audit.push("【未来财报与事件待跟踪（按时间与重要性排序）】");
    futureItems.slice(0, maxPerBucket).forEach((q, idx) => {
      audit.push(`T${idx + 1} 待跟踪：${q}`);
    });
    if (futureItems.length > maxPerBucket) {
      audit.push(`（其余 ${futureItems.length - maxPerBucket} 项远期跟踪项已归档于研究过程记录）`);
    }
  }
  return audit;
}

function cloneChartWithFootnotes(
  chart: ChartSpec | undefined,
  footnotes: (text: string) => string,
): ChartSpec | undefined {
  if (!chart) return undefined;
  return {
    ...chart,
    labels: chart.labels.map(footnotes),
  };
}

function linkQualityScore(url: string): number {
  let score = 0;
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "www.sec.gov" || parsed.hostname === "sec.gov") score += 4;
    if (!parsed.pathname.toLowerCase().endsWith(".pdf")) score += 2;
    if (!parsed.hash) score += 1;
  } catch {
    // ignore
  }
  return score;
}

function renumberCitations(
  sections: ReportSection[],
  job: Pick<JobRecord, "steps">,
  d: Record<string, unknown>,
): Record<string, string> {
  const refs = collectReferences(job.steps, Object.keys(d));
  const body = JSON.stringify(sections);
  const canonical = new Map<string, string>();
  const preferredLink = new Map<string, { url: string; title: string }>();
  const aliases = new Map<string, string>();

  for (const [key, link] of Object.entries(refs)) {
    if (body.includes(`[${key}]`)) {
      const canonicalUrl = canonicalizeCitationUrl(link.url);
      let target = canonical.get(canonicalUrl);
      if (!target) {
        target = key;
        canonical.set(canonicalUrl, target);
        preferredLink.set(target, link);
      } else {
        const current = preferredLink.get(target)!;
        if (linkQualityScore(link.url) > linkQualityScore(current.url)) {
          preferredLink.set(target, link);
        }
      }
      aliases.set(key, target);
    }
  }

  const sourceKeys = Object.keys(SOURCES) as Array<keyof typeof SOURCES>;
  const sourceLines = sourceKeys.map((k) => {
    const item = d[k] as { date?: string; source?: string } | undefined;
    return `[${k}] ${SOURCES[k]} · ${item?.date ?? ""} · ${item?.source ?? ""}`;
  });
  const canonicalKeys = [...canonical.values()];
  const webLines = canonicalKeys.map((ref) => {
    const link = preferredLink.get(ref) ?? refs[ref]!;
    return `[${ref}] ${link.title} · ${cleanCitationDisplayUrl(link.url)}`;
  });
  const sourcesText = [
    ...sourceLines,
    "[valuation] 程序复算 · 见盈利预测与估值情景及附录",
    ...webLines,
    "仅供研究，不构成投资建议。",
  ].join("\n");

  sections.push({
    kind: "sources",
    title: "数据来源",
    text: sourcesText,
    tables: [],
  });

  const orderedKeys = [...sourceKeys, "valuation", ...canonicalKeys];
  const numbers = new Map<string, string>();
  orderedKeys.forEach((key, idx) => {
    numbers.set(key, String(idx + 1));
  });

  const footnotes = (text: string): string =>
    collapseDuplicateCitations(
      text.replace(/\[([a-z]+(?::\d+)?)\]/g, (_match, rawKey: string) => {
        const resolved = aliases.get(rawKey) ?? rawKey;
        const num = numbers.get(resolved) ?? rawKey;
        return `[${num}]`;
      }),
    );

  for (const section of sections) {
    section.text = footnotes(section.text);
    if (section.subsections) {
      section.subsections = section.subsections.map((sub) => ({
        title: footnotes(sub.title),
        text: footnotes(sub.text),
      }));
    }
    if (section.chart) {
      section.chart = cloneChartWithFootnotes(section.chart, footnotes);
    }
    if (section.charts) {
      section.charts = section.charts.map((c) => cloneChartWithFootnotes(c, footnotes)!);
    }
    section.tables = section.tables.map((table) => {
      const updated: TableBlock = {
        ...table,
        rows: table.rows.map((row) => row.map(footnotes)),
      };
      if (updated.chart) {
        updated.chart = cloneChartWithFootnotes(updated.chart, footnotes);
      }
      if (updated.charts) {
        updated.charts = updated.charts.map((c) => cloneChartWithFootnotes(c, footnotes)!);
      }
      return updated;
    });
  }

  const citations: Record<string, string> = {};
  for (const [key, num] of numbers.entries()) {
    citations[num] = key;
  }
  return citations;
}

interface AcronymSpec {
  readonly key: string;
  readonly pattern: RegExp;
  readonly label: string;
  readonly alreadyDefinedRe: RegExp;
}

const ACRONYM_GLOSSARY: readonly AcronymSpec[] = [
  {
    key: "Owner FCF",
    pattern: /(?<![A-Za-z0-9_/.-])Owner FCF(?![A-Za-z0-9_/.-])/,
    label: "所有者自由现金流",
    alreadyDefinedRe: /(?:所有者自由现金流|扣\s*SBC\s*后?自由现金流)\s*[（(]?\s*$/,
  },
  {
    key: "FCFF",
    pattern: /(?<![A-Za-z0-9_/.-])FCFF(?![A-Za-z0-9_/.-])/,
    label: "企业自由现金流",
    alreadyDefinedRe: /(?:企业自由现金流|自由现金流)\s*[（(]?\s*$/,
  },
  {
    key: "EPS",
    pattern: /(?<![A-Za-z0-9_/.-])EPS(?![A-Za-z0-9_/.-])/,
    label: "每股收益",
    alreadyDefinedRe: /(?:每股收益|每股盈利)\s*[（(]?\s*$/,
  },
  {
    key: "FCF",
    pattern: /(?<![A-Za-z0-9_/.-])FCF(?![A-Za-z0-9_/.-])/,
    label: "自由现金流",
    alreadyDefinedRe: /(?:自由现金流|Owner\s+)\s*[（(]?\s*$/,
  },
  {
    key: "ROIC",
    pattern: /(?<![A-Za-z0-9_/.-])ROIC(?![A-Za-z0-9_/.-])/,
    label: "投入资本回报率",
    alreadyDefinedRe: /(?:投入资本回报率|资本回报率)\s*[（(]?\s*$/,
  },
  {
    key: "ROE",
    pattern: /(?<![A-Za-z0-9_/.-])ROE(?![A-Za-z0-9_/.-])/,
    label: "净资产收益率",
    alreadyDefinedRe: /(?:净资产收益率|股东权益回报率)\s*[（(]?\s*$/,
  },
  {
    key: "OCF",
    pattern: /(?<![A-Za-z0-9_/.-])OCF(?![A-Za-z0-9_/.-])/,
    label: "经营现金流",
    alreadyDefinedRe: /经营性?现金流\s*[（(]?\s*$/,
  },
  {
    key: "CapEx",
    pattern: /(?<![A-Za-z0-9_/.-])(?:CapEx|CAPEX)(?![A-Za-z0-9_/.-])/,
    label: "资本开支",
    alreadyDefinedRe: /(?:资本开支|资本支出)\s*[（(]?\s*$/,
  },
  {
    key: "RPO",
    pattern: /(?<![A-Za-z0-9_/.-])RPO(?![A-Za-z0-9_/.-])/,
    label: "剩余履约义务",
    alreadyDefinedRe: /剩余履约义务\s*[（(]?\s*$/,
  },
  {
    key: "SBC",
    pattern: /(?<![A-Za-z0-9_/.-])SBC(?![A-Za-z0-9_/.-])/,
    label: "股权激励",
    alreadyDefinedRe: /(?:股权激励|股份支付)\s*[（(]?\s*$/,
  },
  {
    key: "WACC",
    pattern: /(?<![A-Za-z0-9_/.-])WACC(?![A-Za-z0-9_/.-])/,
    label: "加权平均资本成本",
    alreadyDefinedRe: /(?:加权平均资本成本|资本成本)\s*[（(]?\s*$/,
  },
  {
    key: "TCO",
    pattern: /(?<![A-Za-z0-9_/.-])TCO(?![A-Za-z0-9_/.-])/,
    label: "总拥有成本",
    alreadyDefinedRe: /总(?:体)?拥有成本\s*[（(]?\s*$/,
  },
  {
    key: "TAM",
    pattern: /(?<![A-Za-z0-9_/.-])TAM(?![A-Za-z0-9_/.-])/,
    label: "潜在总市场规模",
    alreadyDefinedRe: /(?:潜在总?市场规模|总市场空间)\s*[（(]?\s*$/,
  },
  {
    key: "SAM",
    pattern: /(?<![A-Za-z0-9_/.-])SAM(?![A-Za-z0-9_/.-])/,
    label: "可服务市场规模",
    alreadyDefinedRe: /可服务市场(?:规模|空间)\s*[（(]?\s*$/,
  },
  {
    key: "SOM",
    pattern: /(?<![A-Za-z0-9_/.-])SOM(?![A-Za-z0-9_/.-])/,
    label: "可获取市场规模",
    alreadyDefinedRe: /可获取市场(?:规模|空间)\s*[（(]?\s*$/,
  },
  {
    key: "ASP",
    pattern: /(?<![A-Za-z0-9_/.-])ASP(?![A-Za-z0-9_/.-])/,
    label: "平均售价",
    alreadyDefinedRe: /(?:平均售价|平均单价|均价)\s*[（(]?\s*$/,
  },
  {
    key: "PEG",
    pattern: /(?<![A-Za-z0-9_/.-])PEG(?![A-Za-z0-9_/.-])/,
    label: "市盈率相对盈利增长比率",
    alreadyDefinedRe: /市盈率相对盈利增长比率\s*[（(]?\s*$/,
  },
  {
    key: "DSO",
    pattern: /(?<![A-Za-z0-9_/.-])DSO(?![A-Za-z0-9_/.-])/,
    label: "应收账款周转天数",
    alreadyDefinedRe: /应收账款周转天数\s*[（(]?\s*$/,
  },
  {
    key: "DIO",
    pattern: /(?<![A-Za-z0-9_/.-])DIO(?![A-Za-z0-9_/.-])/,
    label: "存货周转天数",
    alreadyDefinedRe: /存货周转天数\s*[（(]?\s*$/,
  },
  {
    key: "DPO",
    pattern: /(?<![A-Za-z0-9_/.-])DPO(?![A-Za-z0-9_/.-])/,
    label: "应付账款周转天数",
    alreadyDefinedRe: /应付账款周转天数\s*[（(]?\s*$/,
  },
];

function annotateAcronymsInText(text: string, seen: Set<string>): string {
  let out = text;
  for (const spec of ACRONYM_GLOSSARY) {
    if (seen.has(spec.key)) continue;
    const match = spec.pattern.exec(out);
    if (!match || match.index === undefined) continue;
    const start = match.index;
    const token = match[0];
    const end = start + token.length;
    const before = out.slice(Math.max(0, start - 20), start);
    const prevChar = start > 0 ? out[start - 1] : "";
    const nextChar = end < out.length ? out[end] : "";
    const insideParens =
      (prevChar === "(" || prevChar === "（") && (nextChar === ")" || nextChar === "）");
    // Skip matches inside an already-expanded parenthetical like `（Owner FCF）`
    const trailingParen =
      (nextChar === ")" || nextChar === "）") && /[（(][^）)]{0,16}$/.test(before);
    if (insideParens || trailingParen || spec.alreadyDefinedRe.test(before)) {
      seen.add(spec.key);
      continue;
    }
    const trimLeadSpace =
      start >= 2 && out[start - 1] === " " && /[\u4e00-\u9fff]/.test(out[start - 2]!);
    const prefixEnd = trimLeadSpace ? start - 1 : start;
    out = `${out.slice(0, prefixEnd)}${spec.label}（${token}）${out.slice(end)}`;
    seen.add(spec.key);
  }
  return out;
}

/**
 * Deterministically ensure core financial acronyms (EPS, FCF, ROIC, etc.) include
 * their full Chinese name on first appearance across report prose sections.
 */
export function annotateFirstAcronyms(sections: ReportSection[]): void {
  const seen = new Set<string>();
  for (const section of sections) {
    if (section.kind === "sources" || section.kind === "appendix") continue;
    section.text = annotateAcronymsInText(section.text, seen);
    if (section.subsections) {
      section.subsections = section.subsections.map((sub) => ({
        ...sub,
        text: annotateAcronymsInText(sub.text, seen),
      }));
    }
  }
}

function classifyValuationTable(
  table: TableBlock,
): "trailing_pe" | "core" | "relative" | "scenarios" | "workings" {
  if (table.slot) {
    if (table.slot === "trailing_pe") return "trailing_pe";
    if (
      table.slot === "dcf_forecast" ||
      table.slot === "dcf_bridge" ||
      table.slot === "forward_valuation"
    ) {
      return "core";
    }
    if (table.slot === "relative_valuation") return "relative";
    if (
      table.slot === "dcf_scenarios" ||
      table.slot === "forward_scenarios" ||
      table.slot === "forward_sensitivity" ||
      table.slot === "forward_crosscheck" ||
      table.slot === "current_multiples" ||
      table.slot === "dcf_sensitivity"
    ) {
      return "scenarios";
    }
    return "workings";
  }
  if (table.title.startsWith("滚动盈利")) return "trailing_pe";
  if (
    table.title.startsWith("自主预测") ||
    table.title.startsWith("基准估值") ||
    table.title.includes("估值桥")
  ) {
    return "core";
  }
  if (table.title.startsWith("同业")) return "relative";
  if (
    table.title.startsWith("收入增速情景") ||
    table.title.includes("情景分析") ||
    table.title.startsWith("现价倍数") ||
    table.title.startsWith("每股价值敏感性")
  ) {
    return "scenarios";
  }
  return "workings";
}

function pickCycleTables(
  cycle: CycleOutput,
): [TableBlock, TableBlock, TableBlock, TableBlock, TableBlock, TableBlock] {
  const tables = cycle.tables;
  const pick = (slot: string, fallbackIndex: number): TableBlock =>
    tables.find((t) => t.slot === slot) ?? tables[fallbackIndex]!;
  return [
    pick("cycle_forecast", 0),
    pick("cycle_paths", 1),
    pick("cycle_drivers", 2),
    pick("cycle_bridge", 3),
    pick("cycle_sensitivity", 4),
    pick("cycle_limits", 5),
  ];
}

export interface ComposeReportOptions {
  clock?: ClockPort;
  valuation?: ValuationComputePort;
}

export function composeReport(
  job: Pick<JobRecord, "symbol" | "name" | "mock" | "question" | "config" | "steps">,
  d: Record<string, unknown>,
  options?: ComposeReportOptions,
): ReportDoc {
  const clock = options?.clock ?? createSystemClock();
  const valPort = options?.valuation ?? DEFAULT_VALUATION_COMPUTE;

  const fin = d.financials as FinancialSnapshot;
  const market = d.prices as MarketPrices;
  const v = d.valuation as ValuationOutput;

  const recomputed = calculateValuationFromDeps(d, valPort);
  if (!valPort.valuationNumbersEqual(recomputed, v)) {
    throw new Error("估值复算结果不一致");
  }

  const sections: ReportSection[] = [];
  const add = (
    title: string,
    text: string,
    tables: TableBlock[] = [],
    topic?: string | null,
    subsections?: Subsection[],
    kind: ReportSectionKind = "content",
  ) => {
    const section: ReportSection = {
      kind,
      title,
      text: bodyAfter(title, text),
      tables,
    };
    if (subsections && subsections.length > 0) {
      section.subsections = subsections;
    }
    if (topic) {
      section.kicker = `${String(sections.length + 1).padStart(2, "0")}\u3000${topic}`;
    }
    sections.push(section);
  };

  const warnings = Object.entries(d)
    .filter(([k, x]) => {
      if (k === "peers" || !x || typeof x !== "object") return false;
      return Boolean((x as { warning?: string }).warning);
    })
    .map(
      ([k, x]) =>
        `${(SOURCES as Record<string, string>)[k] ?? "估值"}：${(x as { warning: string }).warning}`,
    )
    .join("；");

  const b = d.business as Record<string, string | undefined>;
  const ind = d.industry as Record<string, unknown>;
  const q = d.quality as Record<string, string | undefined>;
  const r = d.review as Record<string, string | undefined>;
  const plan = d.plan as { topics?: TopicLike[]; comparables?: Record<string, string> };
  const topics = plan.topics ?? [];
  const cycle = v.cycle;
  const timed = cycle?.as_of;

  const headline = leadSentence(r.abstract ?? "");
  const abstract = stripDuplicateLead(headline, r.abstract ?? "");
  const strategy = buildExhibit(d, "review", "strategy", "交易情景与风险控制");
  const overview: TableBlock[] = cycle
    ? [
        {
          slot: "cycle_scenarios",
          title: timed
            ? "三种经营情景下的每股价值"
            : "周期估值情景 · 自主假设，未赋概率（EPS 为经营近似值）",
          note: cycle.note ?? "",
          rows: cycle.scenarios.map((row) => [...row]),
        },
      ]
    : [];

  add(
    "执行摘要与仓位策略",
    `${abstract}\n${v.summary}[valuation]${warnings ? `\n数据局限：${warnings}` : ""}`,
    timed ? overview : [...overview, ...strategy],
    timed ? "投资判断" : null,
    undefined,
    "summary",
  );

  // --- Business model vs quarterly performance & medium/long-term outlook ---
  const prod = d.product as Record<string, unknown> | undefined;
  const hasProductStep = Boolean(prod && typeof prod === "object");
  const latestQSupp = v.latest_quarter ?? cycle?.latest_quarter ?? null;
  const [quarterly, trend] = quarterlyResults(fin, market.date, latestQSupp);
  const segments = buildExhibit(
    d,
    "business",
    "segments",
    hasProductStep ? "分部业务拆解与盈利驱动" : "业务拆解与跟踪指标",
    hasProductStep
      ? undefined
      : ["业务或产品", "谁付费、如何收费", "最新报告期表现与同比", "跟踪指标"],
  );
  const customers = buildExhibit(d, "business", "customers", "核心客户订单与回款跟踪");
  const updates = [b.growth, b.events].filter(Boolean).join("\n");

  if (trend) {
    const [bizTitle, bizText, bizSubs] = formatChapter(
      d,
      topics,
      "business",
      "业务模式与盈利结构",
      b.company,
    );
    add(bizTitle, bizText, [...segments, ...customers], "业务模式", bizSubs);
    add("单季业绩与中长期展望", updates, quarterly, "业绩展望");
    sections[sections.length - 1]!.chart = trend;
  } else {
    const [bizTitle, bizText, bizSubs] = formatChapter(
      d,
      topics,
      "business",
      "业务模式与业绩展望",
      b.company,
      updates,
    );
    add(bizTitle, bizText, [...segments, ...customers, ...quarterly], "业务与业绩", bizSubs);
  }

  // --- Product portfolio & technical competitiveness (dedicated pillar on v2.1+ jobs) ---
  if (hasProductStep) {
    const [prodTitle, prodText, prodSubs] = formatChapter(
      d,
      topics,
      "product",
      "产品矩阵与技术竞争力",
      prod?.product as string | undefined,
    );
    add(
      prodTitle,
      prodText,
      [
        ...buildExhibit(d, "product", "roadmap", "核心业务产品路线图与代际竞争力"),
        ...buildExhibit(d, "product", "comparison", "核心产品与竞品对标"),
      ],
      "产品竞争力",
      prodSubs,
    );
  }

  // --- Industry supply/demand & peer landscape ---
  const peers = buildSnapshot(d, "peers", "上市同业估值", ["代码", "日期与市盈率口径"]);
  const peersObj = d.peers as { warning?: string; advisories?: string[] } | undefined;
  const peerAdvisoryText = Array.isArray(peersObj?.advisories)
    ? peersObj.advisories.filter((x) => typeof x === "string" && x.trim()).join("；")
    : "";
  let peerNote = [peersObj?.warning, peerAdvisoryText].filter(Boolean).join("；");
  if (peers.length > 0) {
    const table = peers[0]!;
    if (plan.comparables && Object.keys(plan.comparables).length > 0) {
      table.rows[0]!.splice(1, 0, "可比业务与边界");
      for (const row of table.rows.slice(1)) {
        row.splice(1, 0, plan.comparables[row[0]!] ?? "");
      }
    }
    table.note = `市盈率采用公司整体盈利，不代表单项业务。${peerNote ? ` ${peerNote}` : ""}`;
  } else {
    peerNote = peerNote || "未选出有充分依据的上市同业，不作倍数对照。";
  }

  const [indTitle, indText, indSubs] = formatChapter(
    d,
    topics,
    "industry",
    hasProductStep ? "行业供需与市场空间" : "行业供需与竞争对照",
    ind.industry as string | undefined,
    hasProductStep ? null : (ind.competition as string | undefined),
    peers.length === 0 ? peerNote : null,
  );
  const legacyProductTables = hasProductStep
    ? []
    : [
        ...buildExhibit(d, "industry", "roadmap", "核心业务产品路线图与代际竞争力"),
        ...buildExhibit(d, "industry", "comparison", "核心竞争对手", [
          "可比公司或产品",
          "同期经营或产品证据",
          "可比边界和竞争影响",
        ]),
      ];
  add(
    indTitle,
    indText,
    [
      ...legacyProductTables,
      ...buildExhibit(
        d,
        "industry",
        "capacity",
        "产能释放与供需时间线",
        hasProductStep
          ? undefined
          : ["投产或认证窗口", "厂商与项目", "有效供给及需求对照", "对价格和销量假设的影响"],
      ),
      ...buildExhibit(d, "industry", "balance", "同口径供需增速"),
      ...peers,
    ],
    hasProductStep ? "行业供需" : "供需与竞争",
    indSubs,
  );

  const balance = ind.balance as string[][] | undefined;
  if (Array.isArray(balance) && balance.length >= 2) {
    sections[sections.length - 1]!.chart = {
      title: "行业供需增速对照（%）",
      labels: balance.map((x) => x[0]!),
      name: "有效供给",
      values: balance.map((x) => Number.parseFloat(x[1]!.slice(0, -1))),
      series: [{ name: "需求", values: balance.map((x) => Number.parseFloat(x[2]!.slice(0, -1))) }],
    };
  }

  // --- Financial quality: split historical vs valuation tables using slot (fallback index) ---
  const hasExplicitSlots = v.tables.some((t) => t.slot !== undefined);
  const rawHistorical = hasExplicitSlots
    ? v.tables.filter((t) => t.slot !== undefined && HISTORICAL_SLOTS.has(t.slot))
    : v.tables.slice(0, 3);
  const remainingValuationTables = hasExplicitSlots
    ? v.tables.filter((t) => t.slot === undefined || !HISTORICAL_SLOTS.has(t.slot))
    : v.tables.slice(3);

  const historicalTables = attachHistoricalCharts(rawHistorical, fin);
  const [qualTitle, qualText, qualSubs] = formatChapter(
    d,
    topics,
    "quality",
    "盈利质量与资本结构",
    q.quality,
  );
  add(
    qualTitle,
    qualText,
    [
      ...buildExhibit(d, "quality", "reconciliation", "会计口径、股本与收入桥调节表"),
      ...buildExhibit(d, "quality", "cycles", "历史周期与本轮对照"),
      ...buildExhibit(d, "quality", "drivers", "利润与现金流的关键变化"),
      ...historicalTables,
    ],
    "盈利质量",
    qualSubs,
  );

  // --- Valuation tables routing ---
  const coreValuation: TableBlock[] = [];
  const scenarios: TableBlock[] = [];
  const workings: TableBlock[] = [];
  const qualitySection = sections[sections.length - 1]!;

  for (const table of remainingValuationTables) {
    const bucket = classifyValuationTable(table);
    if (bucket === "trailing_pe") {
      qualitySection.tables.unshift(table);
    } else if (bucket === "core") {
      coreValuation.push(table);
    } else if (bucket === "relative") {
      scenarios.unshift(table);
    } else if (bucket === "scenarios") {
      scenarios.push(table);
    } else {
      workings.push(table);
    }
  }

  const methodRationale = ind.method_rationale as string | undefined;
  const methodBenchmark = buildExhibit(
    d,
    "industry",
    "method_benchmark",
    "估值方法论证：券商做法与行业同业对照",
  );
  if (timed && cycle) {
    const [forecast, paths, drivers, bridge, grid, limits] = pickCycleTables(cycle);
    const actualsAndGuidance: TableBlock[] = [];
    if (cycle.actuals) actualsAndGuidance.push(cycle.actuals);
    if (cycle.guidance) actualsAndGuidance.push(cycle.guidance);

    add(
      leadSentence(q.forecast ?? "") || "从已披露业绩推算全年盈利",
      [methodRationale, q.forecast].filter(Boolean).join("\n"),
      [...methodBenchmark, ...actualsAndGuidance, forecast],
      "盈利预测",
    );
    if (cycle.bridge_chart) {
      sections[sections.length - 1]!.chart = cycle.bridge_chart;
    }

    add(
      "三种经营路径如何改变现金流",
      paths.note ?? "",
      [{ ...paths, note: "" }, drivers],
      "经营情景",
    );
    if (cycle.charts) {
      sections[sections.length - 1]!.charts = cycle.charts;
    }

    add(
      leadSentence(r.pricing ?? "") || "现价要求怎样的长期盈利能力",
      r.pricing ?? "",
      [bridge, grid],
      "反向估值",
    );

    add(
      "长期买入上限随盈利能力变化",
      `${v.summary}[valuation]`,
      [limits, ...strategy],
      "短线交易与长期建仓",
    );

    if (cycle.inputs) workings.push(cycle.inputs);
    workings.push(...scenarios);
  } else {
    add(
      "盈利预测与估值情景",
      [methodRationale, q.forecast, r.pricing].filter(Boolean).join("\n"),
      [...methodBenchmark, ...(cycle?.tables ?? []), ...coreValuation, ...scenarios],
      "估值分析",
    );
    if (cycle?.charts) {
      sections[sections.length - 1]!.charts = cycle.charts;
    }
  }

  // --- Market expectations ---
  const gaps = cycle?.gaps ?? [];
  const gapTables: TableBlock[] =
    gaps.length > 1
      ? [
          {
            slot: "gaps",
            title: `同财年预期差（${fin.currency ?? "币种未知"}，经营EPS与券商口径可能不同）`,
            rows: gaps.map((row) => [...row]),
          },
        ]
      : [];

  add(
    leadSentence(r.gap ?? "") || "券商评级与市场预期差",
    (r.gap ?? "") +
      (gaps.length === 1 ? "\n缺少可匹配的同财年同币种预期，不用远期或跨周期盈利替代。" : ""),
    [
      ...gapTables,
      ...buildExhibit(d, "review", "brokers", "公开评级与目标价"),
      ...buildSnapshot(d, "consensus", "市场一致预期快照", ["指标", "数值"]),
    ],
    "市场预期",
  );

  // --- Technicals & volume/price (candlesticks optional, default off) ---
  const currency = market.currency || "币种未知";
  const technicals = market.technicals;
  const techLead = leadSentence(r.technicals ?? "");
  const techBody = r.technicals ? stripDuplicateLead(techLead, r.technicals) : "";
  add(
    techLead || "技术面与量价验证",
    `${market.date} 收盘 ${formatComma2(market.price)} ${currency}。[prices]${
      market.early_close_note ? `\n交易时段提示：${market.early_close_note}[prices]` : ""
    }${techBody ? `\n${techBody}` : ""}`,
    technicals && technicals.length > 0
      ? [
          {
            slot: "technicals",
            title: `已收盘日线（${currency}）`,
            rows: technicals.map((row) => [...row]),
            ...(market.early_close_note ? { note: market.early_close_note } : {}),
          },
        ]
      : [],
    "量价验证",
  );

  const techSection = sections[sections.length - 1]!;
  const monthly = new Map<string, [string, number]>();
  for (const [day, price] of market.history) {
    monthly.set(day.slice(0, 7), [day, price]);
  }
  if (monthly.size >= 2) {
    const entries = [...monthly.values()];
    techSection.chart = {
      title: `各月末次可用收盘价（${currency}）`,
      labels: entries.map(([day]) => day),
      values: entries.map(([, price]) => roundTo(price, 2)),
    };
  }

  const volume = market.monthly_volume;
  if (volume && Object.keys(volume).length >= 2) {
    techSection.charts = [
      {
        title: "各月有效交易日日均成交量（万股）",
        labels: Object.keys(volume),
        values: Object.values(volume).map((vol) => roundTo(vol / 10_000, 2)),
      },
    ];
  }

  const bars = market.recent;
  if (bars && bars.length > 0 && job.config?.include_candles) {
    techSection.charts ??= [];
    techSection.charts.push({
      title: `近期已收盘日K（${currency}）`,
      kind: "candles",
      labels: bars.map((bar) => bar.date.slice(5)),
      name: "收盘",
      values: bars.map((bar) => bar.Close),
      series: [
        { name: "开盘", values: bars.map((bar) => bar.Open ?? bar.Close) },
        { name: "最高", values: bars.map((bar) => bar.High ?? bar.Close) },
        { name: "最低", values: bars.map((bar) => bar.Low ?? bar.Close) },
      ],
    });
  }

  // --- Risks & catalysts ---
  add(
    "判断失效条件与未来四季催化剂",
    `${r.risk ?? ""}\n${r.judgement ?? ""}`,
    [
      ...buildExhibit(d, "review", "checkpoints", "下期财报验证清单"),
      ...buildExhibit(d, "review", "calendar", "未来四季度验证时间线"),
    ],
    "风险与跟踪",
  );

  // --- Structured appendix: methodology + prioritized audit ---
  const verifyResult =
    d.verify && typeof d.verify === "object" ? (d.verify as Record<string, unknown>) : null;
  const verifyTables = verifyResult
    ? buildExhibit(d, "verify", "resolved", "缺口补查与交叉核验已闭环事项")
    : [];
  const auditText = buildAuditLines(job, topics, 5, verifyResult).join("\n");
  const finAdvisories = Array.isArray(fin.advisories)
    ? fin.advisories.filter((x) => typeof x === "string" && x.trim())
    : [];
  const finAdvisoryLine =
    finAdvisories.length > 0 ? `【历年财报提示】${finAdvisories.join("；")}` : "";
  add(
    "附录：估值口径与研究审计",
    [v.notes, finAdvisoryLine, auditText].filter(Boolean).join("\n"),
    [...verifyTables, ...workings],
    null,
    undefined,
    "appendix",
  );

  const citations = renumberCitations(sections, job, d);
  if (hasProductStep) {
    annotateFirstAcronyms(sections);
  }
  const asOf = v.as_of || timed || fin.date;
  const generatedAt = formatBeijingIso(clock.now()).slice(0, 16).replace("T", " ");

  return {
    schemaVersion: 2,
    title: `${job.name}（${job.symbol}）投资研究报告`,
    headline,
    subtitle: `行情截至 ${market.date} · 估值基期截至 ${asOf} · 生成于 ${generatedAt}`,
    mock: job.mock,
    sections,
    citations,
  };
}
