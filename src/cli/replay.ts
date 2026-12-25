#!/usr/bin/env tsx
/**
 * Zero-cost offline replay CLI:
 *   pnpm replay <trace-or-pipeline.json> [--from valuation|report] [--export html|docx|md] [--out <path>] [--snapshot <index|name>]
 *
 * Recomputes deterministic valuation and/or ReportDoc in milliseconds with zero LLM or network calls,
 * compares against stored outputs, and optionally exports HTML / DOCX / Markdown.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { calculateValuationFromDeps, composeReport } from "../engine/index.js";
import type { ExportFormat } from "../shared/constants.js";
import type { JobRecord, ReportDoc, TraceBundle, ValuationOutput } from "../shared/contracts.js";
import { valuationNumbersEqual } from "../valuation/index.js";

export interface ReplayCliArgs {
  inputPath: string;
  from: "valuation" | "report";
  exportFormat?: ExportFormat;
  outPath?: string;
  snapshot?: string;
}

export interface ReplaySnapshotResult {
  label: string;
  symbol: string;
  valuationMs: number;
  reportMs: number;
  valuationMatch: boolean | null;
  valuation: ValuationOutput;
  report?: ReportDoc;
  sectionCount?: number;
  citationCount?: number;
  exportedBytes?: number;
  exportedPath?: string;
}

export function parseReplayArgs(argv: readonly string[]): ReplayCliArgs {
  let inputPath = "";
  let from: "valuation" | "report" = "valuation";
  let exportFormat: ExportFormat | undefined;
  let outPath: string | undefined;
  let snapshot: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--from") {
      const val = argv[++i];
      if (val !== "valuation" && val !== "report") {
        throw new Error(`Invalid --from value: ${val ?? ""} (expected valuation|report)`);
      }
      from = val;
    } else if (arg === "--export") {
      const val = argv[++i];
      if (val !== "html" && val !== "docx" && val !== "md") {
        throw new Error(`Invalid --export value: ${val ?? ""} (expected html|docx|md)`);
      }
      exportFormat = val;
    } else if (arg === "--out") {
      outPath = argv[++i];
      if (!outPath) throw new Error("--out requires a file path");
    } else if (arg === "--snapshot") {
      snapshot = argv[++i];
      if (!snapshot) throw new Error("--snapshot requires an index or name");
    } else if (!arg.startsWith("-")) {
      inputPath = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!inputPath) {
    throw new Error(
      "Usage: pnpm replay <trace-or-pipeline.json> [--from valuation|report] [--export html|docx|md] [--out <path>] [--snapshot <index|name>]",
    );
  }

  return { inputPath, from, exportFormat, outPath, snapshot };
}

interface NormalizedReplayCase {
  label: string;
  job: JobRecord;
  deps: Record<string, unknown>;
  storedValuation?: ValuationOutput;
}

function normalizeInputCases(raw: unknown, snapshotFilter?: string): NormalizedReplayCase[] {
  if (raw === null || typeof raw !== "object") {
    throw new Error("Input JSON must be an object");
  }
  const obj = raw as Record<string, unknown>;

  // Case 1: pipeline_oracle.json (`{ snapshots: [...] }`)
  if (Array.isArray(obj.snapshots)) {
    const snaps = obj.snapshots as Array<{
      id?: string;
      name?: string;
      job: JobRecord;
      d: Record<string, unknown>;
    }>;
    const allCases = snaps.map((s, idx) => ({
      label: s.id ?? s.name ?? `${idx}:${s.job.symbol}`,
      job: s.job,
      deps: s.d,
      storedValuation: s.d.valuation as ValuationOutput | undefined,
    }));
    if (snapshotFilter !== undefined) {
      const byIndex = /^\d+$/.test(snapshotFilter)
        ? allCases[Number.parseInt(snapshotFilter, 10)]
        : undefined;
      const byName = allCases.find(
        (c) =>
          c.label === snapshotFilter || c.job.symbol.toLowerCase() === snapshotFilter.toLowerCase(),
      );
      const selected = byIndex ?? byName;
      if (!selected) {
        throw new Error(`Snapshot '${snapshotFilter}' not found`);
      }
      return [selected];
    }
    return allCases;
  }

  // Case 2: TraceBundle (`{ entries: [...] }`)
  if (Array.isArray(obj.entries) && typeof obj.symbol === "string") {
    const bundle = obj as unknown as TraceBundle;
    const deps: Record<string, unknown> = {};
    const steps: JobRecord["steps"] = {};
    for (const entry of bundle.entries) {
      if (entry.output && typeof entry.output === "object" && !entry.error) {
        deps[entry.step] = entry.output;
        steps[entry.step] = {
          title: entry.step,
          role: "tool",
          actor: "tool",
          deps: [],
          status: "Completed",
          attempts: 1,
          result: entry.output as Record<string, unknown>,
        };
      }
    }
    const syntheticJob: JobRecord = {
      schemaVersion: 2,
      id: bundle.jobId,
      symbol: bundle.symbol,
      name: bundle.name,
      market: null,
      question: "",
      mock: false,
      status: "Completed",
      start: bundle.createdAt,
      steps,
      trace: bundle.entries,
    };
    return [
      {
        label: `${bundle.symbol} (${bundle.jobId})`,
        job: syntheticJob,
        deps,
        storedValuation: deps.valuation as ValuationOutput | undefined,
      },
    ];
  }

  // Case 3: JobRecord (`{ id, symbol, steps: { ... } }`)
  if (obj.steps && typeof obj.steps === "object" && typeof obj.symbol === "string") {
    const job = obj as unknown as JobRecord;
    const deps: Record<string, unknown> = {};
    for (const [k, s] of Object.entries(job.steps)) {
      if (s.result) {
        deps[k] = s.result;
      }
    }
    return [
      {
        label: `${job.symbol} (${job.id})`,
        job,
        deps,
        storedValuation: deps.valuation as ValuationOutput | undefined,
      },
    ];
  }

  throw new Error(
    "Unrecognized JSON format: expected a JobRecord, TraceBundle, or pipeline_oracle.json",
  );
}

export async function runReplay(args: ReplayCliArgs): Promise<ReplaySnapshotResult[]> {
  const fullPath = resolve(args.inputPath);
  const raw = JSON.parse(readFileSync(fullPath, "utf8")) as unknown;
  const cases = normalizeInputCases(raw, args.snapshot);
  const results: ReplaySnapshotResult[] = [];

  for (const item of cases) {
    const t0 = performance.now();
    const valuation =
      args.from === "valuation" || !item.storedValuation
        ? calculateValuationFromDeps(item.deps)
        : item.storedValuation;
    const valuationMs = Math.round((performance.now() - t0) * 100) / 100;

    const valuationMatch = item.storedValuation
      ? valuationNumbersEqual(valuation, item.storedValuation)
      : null;

    const replayDeps: Record<string, unknown> = {
      ...item.deps,
      valuation,
    };

    let report: ReportDoc | undefined;
    let reportMs = 0;
    if (replayDeps.business && replayDeps.industry && replayDeps.quality && replayDeps.review) {
      const t1 = performance.now();
      report = composeReport(item.job, replayDeps);
      reportMs = Math.round((performance.now() - t1) * 100) / 100;
    }

    let exportedBytes: number | undefined;
    let exportedPath: string | undefined;
    if (args.exportFormat && report) {
      const exporters = await import("../exporters/index.js");
      const bytes = await exporters.exportReport(report, args.exportFormat);
      exportedBytes = bytes.byteLength;
      if (args.outPath) {
        const target =
          cases.length === 1
            ? resolve(args.outPath)
            : resolve(args.outPath.replace(/(\.[^.]+)?$/, `_${item.job.symbol}$1`));
        writeFileSync(target, bytes);
        exportedPath = target;
      }
    }

    results.push({
      label: item.label,
      symbol: item.job.symbol,
      valuationMs,
      reportMs,
      valuationMatch,
      valuation,
      report,
      sectionCount: report?.sections.length,
      citationCount: report ? Object.keys(report.citations).length : undefined,
      exportedBytes,
      exportedPath,
    });
  }

  return results;
}

async function main(): Promise<void> {
  const args = parseReplayArgs(process.argv.slice(2));
  const results = await runReplay(args);
  for (const r of results) {
    const matchLabel =
      r.valuationMatch === null ? "n/a" : r.valuationMatch ? "EXACT MATCH" : "DIFF DETECTED";
    const summaryFirstLine = r.valuation.summary.split("\n")[0] ?? "";
    console.log(
      `[replay] ${r.label} (${r.symbol}) | valuation=${r.valuationMs}ms (${matchLabel}) | report=${r.reportMs}ms (${r.sectionCount ?? 0} sections, ${r.citationCount ?? 0} citations)`,
    );
    if (summaryFirstLine) {
      console.log(`  summary: ${summaryFirstLine}`);
    }
    if (r.exportedBytes !== undefined) {
      console.log(
        `  export: ${r.exportedBytes} bytes${r.exportedPath ? ` -> ${r.exportedPath}` : ""}`,
      );
    }
  }
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
