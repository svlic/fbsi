/**
 * Hono HTTP & SSE API server for FBSI (FBSuperintelligence).
 * Built around explicit Hexagonal Port injection (`AppDeps`) so the entire API
 * can be exercised in-memory via `app.request(...)` with zero monkeypatching.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { ancestors, createInitialSteps, extractTraceBundle, runWorkflow } from "../engine/index.js";
import { exportReport } from "../exporters/index.js";
import {
  type ClockPort,
  type LlmPort,
  type MarketDataPort,
  type SearchResult,
  StoreError,
  type StorePort,
} from "../ports/index.js";
import { collectReferences } from "../shared/citations.js";
import {
  ACTIVE_STATUSES,
  BRAND_SHORT,
  DONE_STATUSES,
  EXPORT_FORMATS,
  type ExportFormat,
} from "../shared/constants.js";
import {
  JobQuerySchema,
  type JobRecord,
  type PromptStrategy,
  PromptStrategyCreateSchema,
  type PromptStrategySummary,
  PromptStrategyUpdateSchema,
  PromptUpdateSchema,
  type ReportDoc,
  SettingsUpdateSchema,
} from "../shared/contracts.js";
import {
  DEFAULT_PROMPTS,
  getPresetDefaultPrompts,
  listPromptSpecs,
  PROMPT_INDEX,
} from "../steps/index.js";

const ACTIVE_SET = new Set<string>(ACTIVE_STATUSES);
const DONE_SET = new Set<string>(DONE_STATUSES);
const EXPORT_FORMAT_SET = new Set<string>(EXPORT_FORMATS);

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const EXPORT_MIME_TYPES: Readonly<Record<ExportFormat, string>> = {
  html: "text/html; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

export interface AppDeps {
  store: StorePort;
  market: MarketDataPort;
  llm: LlmPort;
  clock: ClockPort;
  staticDir?: string;
  /** Optional workflow runner override for custom pipelines or tests. */
  workflowRunner?: typeof runWorkflow;
  /** Optional SSE heartbeat interval in ms (default 15_000). */
  ssePingMs?: number;
  /** Optional market search timeout in ms (default 15_000). */
  searchTimeoutMs?: number;
}

interface WorkerEntry {
  controller: AbortController;
  promise: Promise<void>;
}

interface SseListener {
  latest: { body: string; status: string } | null;
  notify: (() => void) | null;
}

export interface AppRuntime {
  app: Hono;
  /** Mark any persisted Pending/Running/Retrying jobs as Failed after a server restart. */
  markStaleActiveJobs(): number;
  /** Abort and await all active background workflow workers cleanly. */
  shutdown(): Promise<void>;
}

function resolveDefaultStaticDir(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, "../web"),
    path.resolve(moduleDir, "../../dist/web"),
    path.resolve(process.cwd(), "dist/web"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return path.resolve(process.cwd(), "dist/web");
}

function resolveStaticFile(staticDir: string, relativePath: string): string | null {
  const cleaned = relativePath.replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\\")) {
    return null;
  }
  const normalized = path.posix.normalize(cleaned);
  if (normalized.startsWith("..") || path.isAbsolute(normalized)) {
    return null;
  }

  const roots = [
    staticDir,
    path.join(staticDir, "assets"),
    path.resolve(process.cwd(), "src/web/assets"),
  ];
  for (const root of roots) {
    const resolvedRoot = path.resolve(root);
    const full = path.resolve(resolvedRoot, normalized);
    if (!full.startsWith(resolvedRoot + path.sep) && full !== resolvedRoot) {
      continue;
    }
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      return full;
    }
  }
  return null;
}

function resolveIndexHtml(staticDir: string): string | null {
  const candidates = [
    path.join(staticDir, "index.html"),
    path.resolve(process.cwd(), "src/web/index.html"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function firstZodField(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>): string {
  const first = issues[0];
  if (!first || first.path.length === 0) return "请求参数";
  return String(first.path[first.path.length - 1]);
}

function safeFilenamePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

function toStrategySummary(strategy: PromptStrategy, activeId: string): PromptStrategySummary {
  const baseline = getPresetDefaultPrompts(strategy.id);
  let customizedCount = 0;
  for (const key of Object.keys(DEFAULT_PROMPTS)) {
    const effective = strategy.overrides[key] ?? DEFAULT_PROMPTS[key];
    if (effective !== baseline[key]) {
      customizedCount += 1;
    }
  }
  return {
    id: strategy.id,
    name: strategy.name,
    description: strategy.description,
    builtin: strategy.builtin,
    active: strategy.id === activeId,
    customized_count: customizedCount,
    created_at: strategy.created_at,
    updated_at: strategy.updated_at,
  };
}

function storeErrorStatus(err: unknown): 404 | 409 | 422 {
  if (err instanceof StoreError) {
    if (err.code === "NOT_FOUND") return 404;
    if (err.code === "CONFLICT") return 409;
  }
  return 422;
}

async function parseJsonBody(req: Request): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    const data = await req.json();
    return { ok: true, data };
  } catch {
    return { ok: false };
  }
}

/**
 * Create a Hono application along with lifecycle hooks (`markStaleActiveJobs`, `shutdown`).
 */
export function createAppRuntime(deps: AppDeps): AppRuntime {
  const app = new Hono();
  const staticDir = deps.staticDir ?? resolveDefaultStaticDir();
  const workflowRunner = deps.workflowRunner ?? runWorkflow;
  const ssePingMs = deps.ssePingMs ?? 15_000;
  const searchTimeoutMs = deps.searchTimeoutMs ?? 15_000;

  const workers = new Map<string, WorkerEntry>();
  const listeners = new Map<string, Set<SseListener>>();

  const save = (job: JobRecord): void => {
    const body = deps.store.saveJob(job);
    const subs = listeners.get(job.id);
    if (!subs) return;
    for (const sub of subs) {
      sub.latest = { body, status: job.status };
      if (sub.notify) {
        const wake = sub.notify;
        sub.notify = null;
        wake();
      }
    }
  };

  const stop = (job: JobRecord, state: "Failed" | "Cancelled", reason: string): void => {
    const nowIso = deps.clock.nowIso();
    for (const step of Object.values(job.steps)) {
      if (ACTIVE_SET.has(step.status)) {
        for (const unit of step.units ?? []) {
          if (unit.status === "Running" || unit.status === "Retrying") {
            unit.status = state;
            unit.error = reason;
            step.events = step.events ?? [];
            step.events.push(reason);
          }
        }
        step.status = step.status === "Pending" ? "Cancelled" : state;
        step.error = reason;
        step.end = nowIso;
      }
    }
    job.status = state;
    job.end = nowIso;
    job.error = reason;
    save(job);
  };

  const searchWithTimeout = async (rawQuery: string): Promise<SearchResult[]> => {
    const q = rawQuery.trim().slice(0, 80);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        deps.market.search(q),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("search timeout")), searchTimeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const launch = (
    job: JobRecord,
    strategyId?: string,
  ): { ok: true; id: string } | { ok: false; status: 400 | 404 | 409; detail: string } => {
    const { config: cfg, secret: key } = deps.store.loadSettings();
    if (!(cfg.base && cfg.model && key)) {
      return {
        ok: false,
        status: 400,
        detail: "请先在设置中填写 Base URL、模型名称和 API Key",
      };
    }
    const id = job.id;
    if (workers.has(id)) {
      return { ok: false, status: 409, detail: "任务执行中" };
    }
    const hasPendingResponseId = Object.values(job.steps).some((s) =>
      (s.units ?? []).some((u) => Boolean(u.response_id)),
    );
    if (
      hasPendingResponseId &&
      job.config &&
      (cfg.base !== job.config.base || cfg.model !== job.config.model)
    ) {
      return {
        ok: false,
        status: 409,
        detail: "后台请求尚未取回，请恢复原模型和接口地址后继续",
      };
    }

    const strategy = strategyId
      ? deps.store.getPromptStrategy(strategyId)
      : deps.store.getActivePromptStrategy();
    if (!strategy) {
      return { ok: false, status: 404, detail: "Prompt 策略不存在" };
    }
    const overrides = strategy.overrides;
    job.config = cfg;
    job.strategy_id = strategy.id;
    job.strategy_name = strategy.name;
    job.status = "Pending";
    job.end = null;
    delete job.error;
    if (Object.keys(overrides).length > 0) {
      job.prompts = { ...overrides };
    } else {
      delete job.prompts;
    }
    save(job);

    const controller = new AbortController();
    const entry: WorkerEntry = {
      controller,
      promise: Promise.resolve(),
    };

    const run = async () => {
      try {
        await workflowRunner(
          job,
          key,
          { market: deps.market, llm: deps.llm, clock: deps.clock },
          save,
          { signal: controller.signal },
        );
      } catch (err) {
        if (controller.signal.aborted) {
          return;
        }
        if (err instanceof TypeError || err instanceof RangeError) {
          const latest = deps.store.getJob(id) ?? job;
          stop(latest, "Failed", "结果格式异常，已保留最近一次检查点");
        } else {
          stop(job, "Failed", "工作流异常，请重试");
        }
      } finally {
        if (workers.get(id) === entry) {
          workers.delete(id);
        }
      }
    };

    entry.promise = run();
    workers.set(id, entry);
    return { ok: true, id };
  };

  // Healthcheck
  app.get("/healthz", (c) => c.json({ ok: true, brand: BRAND_SHORT }));

  // Static index & assets
  app.get("/", (c) => {
    const indexPath = resolveIndexHtml(staticDir);
    if (!indexPath) {
      return c.text("Index page not found", 404);
    }
    const html = fs.readFileSync(indexPath, "utf-8");
    return c.html(html);
  });

  app.get("/settings", (c) => c.redirect("/#settings"));

  app.get("/static/*", (c) => {
    const prefix = "/static/";
    const reqPath = c.req.path;
    const rel = reqPath.startsWith(prefix) ? reqPath.slice(prefix.length) : "";
    const resolved = resolveStaticFile(staticDir, rel);
    if (!resolved) {
      return c.json({ detail: "资源不存在" }, 404);
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = MIME_TYPES[ext] ?? "application/octet-stream";
    const data = fs.readFileSync(resolved);
    return new Response(data, {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Cache-Control": ext === ".woff2" ? "public, max-age=31536000, immutable" : "no-cache",
      },
    });
  });

  // Settings
  app.get("/api/settings", (c) => {
    const { config, secret } = deps.store.loadSettings();
    return c.json({ ...config, configured: Boolean(secret) });
  });

  app.put("/api/settings", async (c) => {
    const parsedBody = await parseJsonBody(c.req.raw);
    if (!parsedBody.ok) {
      return c.json({ detail: "请检查输入：JSON" }, 422);
    }
    const parsed = SettingsUpdateSchema.safeParse(parsedBody.data);
    if (!parsed.success) {
      return c.json({ detail: `请检查输入：${firstZodField(parsed.error.issues)}` }, 422);
    }
    const { config: oldCfg, secret: oldSecret } = deps.store.loadSettings();
    const { key, clear, ...cfg } = parsed.data;
    let secret = oldCfg.base !== cfg.base || clear ? "" : oldSecret;
    const trimmedKey = key.trim();
    if (trimmedKey) secret = trimmedKey;
    cfg.model = cfg.model.trim();
    if (secret && !(cfg.base && cfg.model)) {
      return c.json({ detail: "请填写 Base URL 和模型名称" }, 422);
    }
    deps.store.saveSettings(cfg, secret);
    const latest = deps.store.loadSettings();
    return c.json({ ...latest.config, configured: Boolean(latest.secret) });
  });

  const buildStrategyDetail = (strategy: PromptStrategy) => {
    const activeId = deps.store.getActivePromptStrategyId();
    return {
      active_id: activeId,
      strategy: toStrategySummary(strategy, activeId),
      items: listPromptSpecs(strategy.overrides, getPresetDefaultPrompts(strategy.id)),
    };
  };

  // Prompt Strategies CRUD & switching
  app.get("/api/prompt-strategies", (c) => {
    const activeId = deps.store.getActivePromptStrategyId();
    const items = deps.store
      .listPromptStrategies()
      .map((strategy) => toStrategySummary(strategy, activeId));
    return c.json({ active_id: activeId, items });
  });

  app.get("/api/prompt-strategies/:id", (c) => {
    const strategy = deps.store.getPromptStrategy(c.req.param("id"));
    if (!strategy) {
      return c.json({ detail: "Prompt 策略不存在" }, 404);
    }
    return c.json(buildStrategyDetail(strategy));
  });

  app.post("/api/prompt-strategies", async (c) => {
    const parsedBody = await parseJsonBody(c.req.raw);
    if (!parsedBody.ok) {
      return c.json({ detail: "请检查输入：JSON" }, 422);
    }
    const parsed = PromptStrategyCreateSchema.safeParse(parsedBody.data);
    if (!parsed.success) {
      return c.json({ detail: `请检查输入：${firstZodField(parsed.error.issues)}` }, 422);
    }
    try {
      const created = deps.store.createPromptStrategy({
        name: parsed.data.name,
        description: parsed.data.description,
        cloneFrom: parsed.data.clone_from,
        overrides: parsed.data.overrides,
        activate: parsed.data.activate,
      });
      return c.json(buildStrategyDetail(created), 201);
    } catch (err) {
      return c.json(
        { detail: err instanceof Error ? err.message : "策略参数无效" },
        storeErrorStatus(err),
      );
    }
  });

  app.put("/api/prompt-strategies/:id", async (c) => {
    const parsedBody = await parseJsonBody(c.req.raw);
    if (!parsedBody.ok) {
      return c.json({ detail: "请检查输入：JSON" }, 422);
    }
    const parsed = PromptStrategyUpdateSchema.safeParse(parsedBody.data);
    if (!parsed.success) {
      return c.json({ detail: `请检查输入：${firstZodField(parsed.error.issues)}` }, 422);
    }
    try {
      const updated = deps.store.updatePromptStrategy(c.req.param("id"), {
        name: parsed.data.name,
        description: parsed.data.description,
        overrides: parsed.data.overrides,
      });
      return c.json(buildStrategyDetail(updated));
    } catch (err) {
      return c.json(
        { detail: err instanceof Error ? err.message : "策略参数无效" },
        storeErrorStatus(err),
      );
    }
  });

  app.post("/api/prompt-strategies/:id/activate", (c) => {
    try {
      const active = deps.store.setActivePromptStrategy(c.req.param("id"));
      return c.json(buildStrategyDetail(active));
    } catch (err) {
      return c.json(
        { detail: err instanceof Error ? err.message : "切换策略失败" },
        storeErrorStatus(err),
      );
    }
  });

  app.delete("/api/prompt-strategies/:id", (c) => {
    try {
      const { activeStrategyId } = deps.store.deletePromptStrategy(c.req.param("id"));
      const items = deps.store
        .listPromptStrategies()
        .map((strategy) => toStrategySummary(strategy, activeStrategyId));
      return c.json({ active_id: activeStrategyId, items });
    } catch (err) {
      return c.json(
        { detail: err instanceof Error ? err.message : "删除策略失败" },
        storeErrorStatus(err),
      );
    }
  });

  app.delete("/api/prompt-strategies/:id/prompts", (c) => {
    try {
      const updated = deps.store.resetPromptStrategyPrompts(c.req.param("id"));
      return c.json(buildStrategyDetail(updated));
    } catch (err) {
      return c.json(
        { detail: err instanceof Error ? err.message : "重置策略 Prompt 失败" },
        storeErrorStatus(err),
      );
    }
  });

  app.delete("/api/prompt-strategies/:id/prompts/:key{.*}", (c) => {
    const rawKey = c.req.param("key");
    let key: string;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      key = rawKey;
    }
    if (!Object.hasOwn(PROMPT_INDEX, key)) {
      return c.json({ detail: "Prompt 配置项不存在" }, 404);
    }
    try {
      const updated = deps.store.resetPromptStrategyPrompts(c.req.param("id"), key);
      return c.json(buildStrategyDetail(updated));
    } catch (err) {
      return c.json(
        { detail: err instanceof Error ? err.message : "重置策略 Prompt 失败" },
        storeErrorStatus(err),
      );
    }
  });

  // Prompts CRUD (operates on ?strategy=<id> or currently active strategy)
  app.get("/api/prompts", (c) => {
    const strategyParam = c.req.query("strategy");
    const strategy = strategyParam
      ? deps.store.getPromptStrategy(strategyParam)
      : deps.store.getActivePromptStrategy();
    if (!strategy) {
      return c.json({ detail: "Prompt 策略不存在" }, 404);
    }
    return c.json(buildStrategyDetail(strategy));
  });

  app.put("/api/prompts", async (c) => {
    const parsedBody = await parseJsonBody(c.req.raw);
    if (!parsedBody.ok) {
      return c.json({ detail: "请检查输入：JSON" }, 422);
    }
    const parsed = PromptUpdateSchema.safeParse(parsedBody.data);
    if (!parsed.success) {
      return c.json({ detail: `请检查输入：${firstZodField(parsed.error.issues)}` }, 422);
    }
    const strategyParam = c.req.query("strategy");
    const targetId = strategyParam || deps.store.getActivePromptStrategyId();
    try {
      const updated = deps.store.updatePromptStrategy(targetId, {
        overrides: parsed.data.overrides,
      });
      return c.json(buildStrategyDetail(updated));
    } catch (err) {
      return c.json(
        { detail: err instanceof Error ? err.message : "Prompt 参数无效" },
        storeErrorStatus(err),
      );
    }
  });

  app.delete("/api/prompts", (c) => {
    const strategyParam = c.req.query("strategy");
    const targetId = strategyParam || deps.store.getActivePromptStrategyId();
    try {
      const updated = deps.store.resetPromptStrategyPrompts(targetId);
      return c.json(buildStrategyDetail(updated));
    } catch (err) {
      return c.json(
        { detail: err instanceof Error ? err.message : "重置 Prompt 失败" },
        storeErrorStatus(err),
      );
    }
  });

  app.delete("/api/prompts/:key{.*}", (c) => {
    const rawKey = c.req.param("key");
    let key: string;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      key = rawKey;
    }
    if (!Object.hasOwn(PROMPT_INDEX, key)) {
      return c.json({ detail: "Prompt 配置项不存在" }, 404);
    }
    const strategyParam = c.req.query("strategy");
    const targetId = strategyParam || deps.store.getActivePromptStrategyId();
    try {
      const updated = deps.store.resetPromptStrategyPrompts(targetId, key);
      return c.json(buildStrategyDetail(updated));
    } catch (err) {
      return c.json(
        { detail: err instanceof Error ? err.message : "重置 Prompt 失败" },
        storeErrorStatus(err),
      );
    }
  });

  // Market symbol search
  app.get("/api/search", async (c) => {
    const q = c.req.query("q");
    if (q === undefined) {
      return c.json({ detail: "请检查输入：q" }, 422);
    }
    try {
      const results = await searchWithTimeout(q);
      return c.json(results);
    } catch {
      return c.json({ detail: "证券查询失败，请检查数据源" }, 502);
    }
  });

  // Jobs CRUD & lifecycle
  app.get("/api/jobs", (c) => c.json(deps.store.listJobs()));

  app.get("/api/jobs/:id", (c) => {
    const job = deps.store.getJob(c.req.param("id"));
    if (!job) {
      return c.json({ detail: "研究记录不存在" }, 404);
    }
    return c.json(job);
  });

  app.post("/api/jobs", async (c) => {
    const parsedBody = await parseJsonBody(c.req.raw);
    if (!parsedBody.ok) {
      return c.json({ detail: "请检查输入：JSON" }, 422);
    }
    const parsed = JobQuerySchema.safeParse(parsedBody.data);
    if (!parsed.success) {
      return c.json({ detail: `请检查输入：${firstZodField(parsed.error.issues)}` }, 422);
    }
    const query = parsed.data;
    let options: SearchResult[];
    try {
      options = await searchWithTimeout(query.symbol);
    } catch {
      return c.json({ detail: "证券查询失败，请检查数据源" }, 502);
    }
    const target = query.symbol.toUpperCase();
    const matches = options.filter((x) => x.symbol.toUpperCase() === target);
    if (matches.length !== 1) {
      return c.json({ detail: "请从搜索结果确认证券" }, 400);
    }
    const item = matches[0];
    const job: JobRecord = {
      schemaVersion: 2,
      id: crypto.randomUUID().replaceAll("-", ""),
      symbol: item.symbol,
      name: item.name,
      market: item.market,
      question: query.question,
      mock: false,
      status: "Pending",
      start: deps.clock.nowIso(),
      steps: createInitialSteps(),
    };
    const launched = launch(job, query.strategy_id);
    if (!launched.ok) {
      return c.json({ detail: launched.detail }, launched.status);
    }
    return c.json({ id: launched.id });
  });

  app.post("/api/jobs/:id/retry", (c) => {
    const id = c.req.param("id");
    const job = deps.store.getJob(id);
    if (!job) {
      return c.json({ detail: "研究记录不存在" }, 404);
    }
    if (job.mock || !["Failed", "Partial", "Cancelled"].includes(job.status)) {
      return c.json({ detail: "该研究无法恢复，请新建研究" }, 409);
    }
    const stepParam = c.req.query("step") ?? "";
    const steps = job.steps;
    if (stepParam && !["Failed", "Cancelled", "Partial"].includes(steps[stepParam]?.status ?? "")) {
      return c.json({ detail: "不可重试此步骤" }, 400);
    }

    const retryStrategyId =
      job.strategy_id && deps.store.getPromptStrategy(job.strategy_id)
        ? job.strategy_id
        : undefined;

    const fresh = createInitialSteps();
    if ("news" in steps) {
      job.steps = fresh;
      const launched = launch(job, retryStrategyId);
      if (!launched.ok) {
        return c.json({ detail: launched.detail }, launched.status);
      }
      return c.json({ id: launched.id });
    }

    const targets = new Set<string>(stepParam ? [stepParam] : []);
    if (!stepParam && job.status === "Partial") {
      for (const [k, s] of Object.entries(steps)) {
        if (s.status === "Partial") targets.add(k);
      }
    }

    // Identify all steps to reset and check pending response_id BEFORE mutating anything
    const toReset = new Set<string>();
    for (const [k, s] of Object.entries(steps)) {
      const anc = ancestors(steps, k);
      let hasTargetedAncestor = false;
      for (const t of targets) {
        if (anc.has(t)) {
          hasTargetedAncestor = true;
          break;
        }
      }
      if (hasTargetedAncestor || (targets.has(k) && s.status === "Partial")) {
        if ((s.units ?? []).some((u) => Boolean(u.response_id))) {
          return c.json({ detail: "下游有未取回的后台请求，请先恢复研究再刷新数据" }, 409);
        }
        toReset.add(k);
      }
    }

    if (job.status === "Partial" && steps.report?.result) {
      job.previous_report = {
        result: steps.report.result as ReportDoc,
        references: collectReferences(steps),
      };
    }

    for (const [k, s] of Object.entries(steps)) {
      if (toReset.has(k)) {
        if (fresh[k]) {
          steps[k] = fresh[k];
        }
      } else if (!DONE_SET.has(s.status)) {
        s.status = "Pending";
        s.end = null;
        delete s.error;
      }
    }

    const launched = launch(job, retryStrategyId);
    if (!launched.ok) {
      return c.json({ detail: launched.detail }, launched.status);
    }
    return c.json({ id: launched.id });
  });

  app.post("/api/jobs/:id/cancel", async (c) => {
    const id = c.req.param("id");
    const entry = workers.get(id);
    if (!entry) {
      return c.json({ detail: "任务已结束" }, 409);
    }
    entry.controller.abort(new Error("用户取消"));
    await entry.promise.catch(() => undefined);
    const latest = deps.store.getJob(id);
    if (latest) {
      stop(latest, "Cancelled", "用户取消");
    }
    return c.json({ id });
  });

  app.delete("/api/jobs/:id", (c) => {
    const id = c.req.param("id");
    if (workers.has(id)) {
      return c.json({ detail: "请先取消任务" }, 409);
    }
    deps.store.deleteJob(id);
    return c.json({ id });
  });

  // Server-Sent Events (immediate snapshot, latest-only backpressure, 15s ping)
  app.get("/api/jobs/:id/events", (c) => {
    const id = c.req.param("id");
    const initial = deps.store.getJob(id);
    if (!initial) {
      return c.json({ detail: "研究记录不存在" }, 404);
    }

    const response = streamSSE(c, async (stream) => {
      const listener: SseListener = { latest: null, notify: null };
      let set = listeners.get(id);
      if (!set) {
        set = new Set();
        listeners.set(id, set);
      }
      set.add(listener);

      let closed = false;
      const wake = () => {
        if (listener.notify) {
          const fn = listener.notify;
          listener.notify = null;
          fn();
        }
      };
      stream.onAbort(() => {
        closed = true;
        wake();
      });

      try {
        const snapshot = deps.store.getJob(id) ?? initial;
        let body = JSON.stringify(snapshot);
        let status: string = snapshot.status;

        while (!closed) {
          await stream.writeSSE({ data: body });
          if (!ACTIVE_SET.has(status)) {
            return;
          }

          while (!closed) {
            if (listener.latest) {
              const next = listener.latest;
              listener.latest = null;
              body = next.body;
              status = next.status;
              break;
            }
            const timedOut = await new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => {
                if (listener.notify === onUpdate) listener.notify = null;
                resolve(true);
              }, ssePingMs);
              const onUpdate = () => {
                clearTimeout(timer);
                resolve(false);
              };
              listener.notify = onUpdate;
            });
            if (closed) return;
            if (timedOut && !listener.latest) {
              await stream.writeSSE({ event: "ping", data: "{}" });
            }
          }
        }
      } finally {
        const bucket = listeners.get(id);
        if (bucket) {
          bucket.delete(listener);
          if (bucket.size === 0) listeners.delete(id);
        }
      }
    });

    response.headers.set("X-Accel-Buffering", "no");
    response.headers.set("Cache-Control", "no-store");
    return response;
  });

  // Report export (html | docx | md only — server-side PDF intentionally removed)
  app.get("/api/jobs/:id/export/:fmt", async (c) => {
    const id = c.req.param("id");
    const fmt = c.req.param("fmt");
    if (!EXPORT_FORMAT_SET.has(fmt)) {
      return c.json({ detail: "请检查输入：fmt（仅支持 html、docx、md）" }, 422);
    }
    const format = fmt as ExportFormat;
    const job = deps.store.getJob(id);
    if (!job) {
      return c.json({ detail: "研究记录不存在" }, 404);
    }
    const previousParam = c.req.query("previous");
    const previous = previousParam === "true" || previousParam === "1";

    let report: ReportDoc;
    if (previous) {
      if (!job.previous_report) {
        return c.json({ detail: "刷新前的报告已被替换，请重新打开研究记录" }, 409);
      }
      report = job.previous_report.result;
    } else if (DONE_SET.has(job.status) && job.steps.report?.result) {
      report = job.steps.report.result as ReportDoc;
    } else {
      return c.json({ detail: "报告尚未生成" }, 409);
    }

    const bytes = await exportReport(report, format);
    const filename = `${safeFilenamePart(job.symbol)}-${safeFilenamePart(id)}${previous ? "-previous" : ""}.${format}`;
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": EXPORT_MIME_TYPES[format],
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  });

  // Offline replay TraceBundle download
  app.get("/api/jobs/:id/trace", (c) => {
    const id = c.req.param("id");
    const job = deps.store.getJob(id);
    if (!job) {
      return c.json({ detail: "研究记录不存在" }, 404);
    }
    const { secret } = deps.store.loadSettings();
    const bundle = extractTraceBundle(job, {
      secrets: secret ? [secret] : [],
      clock: deps.clock,
    });
    const filename = `${safeFilenamePart(job.symbol)}-${safeFilenamePart(id)}-trace.json`;
    return new Response(JSON.stringify(bundle, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  });

  return {
    app,
    markStaleActiveJobs() {
      const stale = deps.store.activeJobs();
      for (const job of stale) {
        stop(job, "Failed", "服务中断，请确认后重试未完成任务");
      }
      return stale.length;
    },
    async shutdown() {
      const active = Array.from(workers.values());
      for (const entry of active) {
        entry.controller.abort(new Error("服务关闭"));
      }
      await Promise.allSettled(active.map((e) => e.promise));
    },
  };
}

/**
 * Create a standalone Hono application for in-memory testing (`app.request(...)`)
 * or direct embedding.
 */
export function createApp(deps: AppDeps): Hono {
  return createAppRuntime(deps).app;
}
