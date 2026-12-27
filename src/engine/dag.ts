/**
 * 12-node concurrent DAG workflow executor built on explicit Ports
 * (`market`, `llm`, `clock`, optional `valuation`) with zero monkeypatching,
 * snapshot validation, optional source graceful degradation, and trace capture.
 */

import {
  type ClockPort,
  LlmHttpError,
  type LlmPort,
  LlmTransportError,
  type MarketDataKind,
  type MarketDataPort,
  ResearchError,
} from "../ports/index.js";
import {
  DONE_STATUSES,
  OPTIONAL_SOURCES,
  PIPELINE_SPECS,
  ROLES,
  SOURCES,
} from "../shared/constants.js";
import type { JobRecord, StepState, TraceEntry } from "../shared/contracts.js";
import { DEFAULT_VALUATION_HOOKS, type StepKey, type StepValuationHooks } from "../steps/index.js";
import {
  calculateValuationFromDeps,
  composeReport,
  DEFAULT_VALUATION_COMPUTE,
  type ValuationComputePort,
} from "./report.js";
import { analyzeStep } from "./runner.js";

const DONE_SET = new Set<string>(DONE_STATUSES);
const OPTIONAL_SET = new Set<string>(OPTIONAL_SOURCES);
const SOURCE_KEYS = new Set<string>(Object.keys(SOURCES));

export interface WorkflowValuationPort extends StepValuationHooks, ValuationComputePort {}

export interface WorkflowPorts {
  market: MarketDataPort;
  llm: LlmPort;
  clock: ClockPort;
  valuation?: Partial<WorkflowValuationPort>;
}

export interface RunWorkflowOptions {
  signal?: AbortSignal;
  maxRequests?: number;
}

export function createInitialSteps(): Record<string, StepState> {
  const steps: Record<string, StepState> = {};
  for (const spec of PIPELINE_SPECS) {
    steps[spec.key] = {
      title: spec.title,
      role: ROLES[spec.actor],
      actor: spec.actor,
      deps: [...spec.deps],
      status: "Pending",
      attempts: 0,
    };
  }
  return steps;
}

export function ancestors(
  steps: Readonly<Record<string, Pick<StepState, "deps">>>,
  key: string,
): Set<string> {
  const seen = new Set<string>();
  const visit = (k: string) => {
    const step = steps[k];
    if (!step) return;
    for (const dep of step.deps) {
      if (!seen.has(dep)) {
        seen.add(dep);
        visit(dep);
      }
    }
  };
  visit(key);
  return seen;
}

export function checkSnapshot(kind: string, result: unknown): void {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("缺少来源或日期");
  }
  const obj = result as Record<string, unknown>;
  if (
    typeof obj.source !== "string" ||
    !obj.source.trim() ||
    typeof obj.date !== "string" ||
    !obj.date.trim()
  ) {
    throw new Error("缺少来源或日期");
  }

  if (kind === "financials") {
    const rows = obj.rows;
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error("年度财报为空或格式异常");
    }
    for (const row of rows) {
      if (row === null || typeof row !== "object" || Array.isArray(row)) {
        throw new Error("年度财报为空或格式异常");
      }
      const r = row as Record<string, unknown>;
      if (typeof r.year !== "string" || !r.year.trim()) {
        throw new Error("年度财报为空或格式异常");
      }
      const hasRev = r.revenue !== null && r.revenue !== undefined;
      const hasNi = r.net_income !== null && r.net_income !== undefined;
      if (!hasRev && !hasNi) {
        throw new Error("年度财报为空或格式异常");
      }
      if (hasRev && (typeof r.revenue !== "number" || !Number.isFinite(r.revenue))) {
        throw new Error("年度财报为空或格式异常");
      }
      if (hasNi && (typeof r.net_income !== "number" || !Number.isFinite(r.net_income))) {
        throw new Error("年度财报为空或格式异常");
      }
    }
    const lastRow = rows[rows.length - 1] as Record<string, unknown>;
    if (lastRow.year !== obj.date) {
      throw new Error("年度财报为空或格式异常");
    }
  }

  if (kind === "prices") {
    const history = obj.history;
    if (
      !Array.isArray(history) ||
      history.length === 0 ||
      typeof obj.price !== "number" ||
      !Number.isFinite(obj.price)
    ) {
      throw new Error("收盘价与日线不一致");
    }
    for (const entry of history) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string" ||
        typeof entry[1] !== "number" ||
        !Number.isFinite(entry[1]) ||
        entry[1] <= 0
      ) {
        throw new Error("收盘价与日线不一致");
      }
    }
    const last = history[history.length - 1] as [string, number];
    if (last[0] !== obj.date || last[1] !== obj.price) {
      throw new Error("收盘价与日线不一致");
    }
  }
}

function assertJsonSafe(value: unknown, depth = 0): void {
  if (depth > 64) throw new Error("Max nesting depth exceeded");
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error("Non-finite number in result");
  }
  if (Array.isArray(value)) {
    for (const item of value) assertJsonSafe(item, depth + 1);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) assertJsonSafe(v, depth + 1);
  }
}

class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.queue.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  release(): void {
    this.active -= 1;
    const next = this.queue.shift();
    if (next) next();
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  clock: ClockPort,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const timerAbort = new AbortController();
  const onExternalAbort = () => timerAbort.abort(signal?.reason);
  signal?.addEventListener("abort", onExternalAbort, { once: true });

  let timedOut = false;
  const timeoutPromise = clock.sleep(timeoutMs, timerAbort.signal).then(() => {
    timedOut = true;
    throw new LlmTransportError("deadline", "请求超时");
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } catch (err) {
    if (signal?.aborted && !timedOut) {
      throw signal.reason ?? err;
    }
    throw err;
  } finally {
    timerAbort.abort();
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

function isAbortError(exc: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return exc instanceof DOMException && exc.name === "AbortError";
}

function appendTrace(job: JobRecord, entry: TraceEntry): void {
  job.trace ??= [];
  job.trace.push(entry);
}

async function fetchMarketKind(
  market: MarketDataPort,
  kind: MarketDataKind,
  symbol: string,
  selection?: readonly string[],
): Promise<Record<string, unknown>> {
  switch (kind) {
    case "profile":
      return (await market.fetchProfile(symbol)) as unknown as Record<string, unknown>;
    case "financials":
      return (await market.fetchFinancials(symbol)) as unknown as Record<string, unknown>;
    case "prices":
      return (await market.fetchPrices(symbol)) as unknown as Record<string, unknown>;
    case "peers":
      return (await market.fetchPeers(symbol, selection)) as unknown as Record<string, unknown>;
    case "consensus":
      return (await market.fetchConsensus(symbol)) as unknown as Record<string, unknown>;
  }
}

export { calculateValuationFromDeps };

export async function runWorkflow(
  job: JobRecord,
  apiKey: string,
  ports: WorkflowPorts,
  save: (job: JobRecord) => void | Promise<void>,
  options?: RunWorkflowOptions,
): Promise<void> {
  const cfg = job.config;
  const concurrency = Math.max(1, cfg?.concurrency ?? 3);
  const timeoutSec = cfg?.timeout ?? 300;
  const sourceRetries = cfg?.retries ?? 1;
  const steps = job.steps;
  const signal = options?.signal;

  const valHooks: WorkflowValuationPort = {
    ...DEFAULT_VALUATION_HOOKS,
    ...DEFAULT_VALUATION_COMPUTE,
    ...(ports.valuation ?? {}),
  };

  const semaphore = new Semaphore(concurrency);
  const schedule = <T>(fn: () => Promise<T>): Promise<T> => semaphore.run(fn);
  job.status = "Running";
  job.end = null;
  await save(job);

  const execute = async (k: string): Promise<void> => {
    const s = steps[k]!;
    const depSet = ancestors(steps, k);
    const d: Record<string, unknown> = {};
    for (const [name, step] of Object.entries(steps)) {
      if (depSet.has(name) && step.result !== undefined) {
        d[name] = step.result;
      }
    }
    s.sources = Object.values(d)
      .map((v) =>
        v !== null &&
        typeof v === "object" &&
        typeof (v as { source?: unknown }).source === "string"
          ? ((v as { source: string }).source as string)
          : null,
      )
      .filter((x): x is string => Boolean(x));

    const perform = async (): Promise<Record<string, unknown>> => {
      const startMs = ports.clock.monotonicMs();
      if (SOURCE_KEYS.has(k)) {
        const plan = d.plan as { comparables?: Record<string, string> } | undefined;
        const selection =
          k === "peers" && plan?.comparables ? Object.keys(plan.comparables) : undefined;
        const res = await schedule(() =>
          withTimeout(
            fetchMarketKind(ports.market, k as MarketDataKind, job.symbol, selection),
            timeoutSec * 1000,
            ports.clock,
            signal,
          ),
        );
        appendTrace(job, {
          timestamp: ports.clock.nowIso(),
          step: k,
          kind: "market_data",
          input: { kind: k, symbol: job.symbol, ...(selection ? { selection } : {}) },
          output: res,
          duration_ms: Math.max(0, Math.round(ports.clock.monotonicMs() - startMs)),
        });
        return res;
      }
      if (k === "valuation") {
        const res = calculateValuationFromDeps(d, valHooks) as unknown as Record<string, unknown>;
        appendTrace(job, {
          timestamp: ports.clock.nowIso(),
          step: k,
          kind: "valuation",
          input: {
            symbol: job.symbol,
            method: (d.quality as { method?: string } | undefined)?.method ?? null,
            assumptions: (d.quality as { assumptions?: unknown } | undefined)?.assumptions ?? null,
          },
          output: res,
          duration_ms: Math.max(0, Math.round(ports.clock.monotonicMs() - startMs)),
        });
        return res;
      }
      if (k === "report") {
        const res = composeReport(job, d, {
          clock: ports.clock,
          valuation: valHooks,
        }) as unknown as Record<string, unknown>;
        appendTrace(job, {
          timestamp: ports.clock.nowIso(),
          step: k,
          kind: "report",
          input: { symbol: job.symbol },
          output: { title: res.title, headline: res.headline, subtitle: res.subtitle },
          duration_ms: Math.max(0, Math.round(ports.clock.monotonicMs() - startMs)),
        });
        return res;
      }
      return analyzeStep(
        k as StepKey,
        job,
        d,
        apiKey,
        { llm: ports.llm, clock: ports.clock, valuation: valHooks },
        save,
        { signal, maxRequests: options?.maxRequests, schedule },
      );
    };

    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    s.start = ports.clock.nowIso();
    const retries = SOURCE_KEYS.has(k) ? sourceRetries : 0;

    for (let n = 0; n <= retries; n++) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      s.status = n === 0 ? "Running" : "Retrying";
      s.attempts += 1;
      await save(job);

      if (n > 0) {
        await ports.clock.sleep(2 ** (n - 1) * 1000, signal);
      }

      let result: Record<string, unknown>;
      try {
        result = await perform();
        if (SOURCE_KEYS.has(k)) {
          checkSnapshot(k, result);
        }
        assertJsonSafe(result);
        JSON.stringify(result);
      } catch (exc) {
        if (isAbortError(exc, signal)) {
          throw exc;
        }

        let error =
          k === "valuation"
            ? "估值计算失败，请核对财报、行情和假设"
            : k === "report"
              ? "报告编制或估值复核失败，未发布本次结果"
              : "数据缺失或返回格式异常";

        if (exc instanceof ResearchError) {
          error = exc.message;
        } else if (
          exc instanceof LlmTransportError &&
          (exc.code === "read_timeout" || exc.code === "deadline")
        ) {
          error = "请求超时";
        } else if (exc instanceof LlmHttpError) {
          error = `服务返回 HTTP ${exc.status}`;
        } else if (exc instanceof LlmTransportError) {
          error = "无法连接服务";
        }

        s.error = error;
        if (n < retries && !(exc instanceof ResearchError)) {
          continue;
        }
        if (!OPTIONAL_SET.has(k)) {
          s.status = "Failed";
          s.end = ports.clock.nowIso();
          await save(job);
          return;
        }
        result = { warning: error, source: "未获取", date: ports.clock.today() };
      }

      if (!result.warning) {
        delete s.error;
      }
      if (Array.isArray(result.advisories) && result.advisories.length > 0) {
        s.advisories = result.advisories.filter(
          (x): x is string => typeof x === "string" && x.trim().length > 0,
        );
      } else {
        delete s.advisories;
      }
      if (SOURCE_KEYS.has(k) && typeof result.source === "string") {
        s.sources = [result.source];
      }
      delete s.draft;
      s.status = result.warning ? "Partial" : "Completed";
      s.end = ports.clock.nowIso();
      s.result = result;
      await save(job);
      return;
    }
  };

  const running = new Map<string, Promise<string>>();

  try {
    while (true) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }

      for (const [k, s] of Object.entries(steps)) {
        if (
          !running.has(k) &&
          s.status === "Pending" &&
          s.deps.every((dep) => {
            const depStep = steps[dep];
            return depStep !== undefined && DONE_SET.has(depStep.status);
          })
        ) {
          const p = execute(k).then(() => k);
          running.set(k, p);
        }
      }

      if (running.size === 0) break;

      const finishedKey = await Promise.race(running.values());
      running.delete(finishedKey);
    }
  } catch (err) {
    await Promise.allSettled(running.values());
    throw err;
  }

  const statuses = new Set(Object.values(steps).map((s) => s.status));
  if (steps.report && DONE_SET.has(steps.report.status)) {
    delete job.previous_report;
  }
  job.status = statuses.has("Failed")
    ? "Failed"
    : statuses.has("Partial")
      ? "Partial"
      : "Completed";
  job.end = ports.clock.nowIso();
  await save(job);
}
