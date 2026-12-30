import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";
import { openSqliteStore } from "../src/adapters/storage/index.js";
import type {
  ClockPort,
  LlmPort,
  LlmRequest,
  LlmResponse,
  MarketDataPort,
  SearchResult,
  StorePort,
} from "../src/ports/index.js";
import { createSystemClock, ResearchError } from "../src/ports/index.js";
import { createApp, createAppRuntime } from "../src/server/app.js";
import type {
  ConsensusSnapshot,
  FinancialSnapshot,
  JobRecord,
  MarketPrices,
  PeersSnapshot,
  ProfileSnapshot,
  TraceBundle,
} from "../src/shared/contracts.js";
import {
  BUILTIN_STRATEGY_PRESETS,
  DEFAULT_PROMPTS,
  QUALITY_COMPOUNDER_STRATEGY_ID,
  SCOPES,
  type StepKey,
  VALUE_REVERSION_STRATEGY_ID,
} from "../src/steps/index.js";

const tempDirs: string[] = [];

function createTempStore(clock: ClockPort): StorePort {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fbsi-app-test-"));
  tempDirs.push(dir);
  return openSqliteStore(dir, clock, {
    defaultPrompts: DEFAULT_PROMPTS,
    builtinStrategies: BUILTIN_STRATEGY_PRESETS,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeMarket(overrides?: Partial<MarketDataPort>): MarketDataPort {
  const baseRow = {
    year: "2025-12-31",
    revenue: 80000,
    net_income: 28800,
    ebit: 36000,
    da: 1200,
    capex: 2200,
    ocf: 29700,
    delta_nwc: 300,
    cash: 10000,
    debt: 6000,
    shares: 20000,
  };

  const defaultMarket: MarketDataPort = {
    async search(query: string): Promise<SearchResult[]> {
      const q = query.trim().toUpperCase();
      if (q === "NVDA" || q === "英伟达") {
        return [{ symbol: "NVDA", name: "英伟达 NVIDIA", market: "NASDAQ" }];
      }
      if (q === "AAPL") {
        return [{ symbol: "AAPL", name: "苹果 Apple", market: "NASDAQ" }];
      }
      return [];
    },
    async fetchProfile(symbol: string): Promise<ProfileSnapshot> {
      return {
        name: `${symbol} Corp`,
        market: "NASDAQ",
        industry: "半导体",
        currency: "USD",
        summary: "AI 算力龙头",
        peers: ["AMD"],
        date: baseRow.year,
        source: symbol,
      };
    },
    async fetchFinancials(symbol: string): Promise<FinancialSnapshot> {
      return {
        rows: [{ ...baseRow, year: "2024-12-31", revenue: 60000 }, baseRow],
        currency: "USD",
        date: baseRow.year,
        source: symbol,
      };
    },
    async fetchPrices(symbol: string): Promise<MarketPrices> {
      return {
        price: 52,
        currency: "USD",
        date: baseRow.year,
        source: symbol,
        history: [[baseRow.year, 52]],
      };
    },
    async fetchPeers(symbol: string): Promise<PeersSnapshot> {
      return {
        source: symbol,
        date: baseRow.year,
        multiples: { AMD: { date: baseRow.year, pe: 21 } },
        AMD: "21",
      };
    },
    async fetchConsensus(symbol: string): Promise<ConsensusSnapshot> {
      return {
        source: symbol,
        date: baseRow.year,
        平均目标价: 56,
      };
    },
  };

  return { ...defaultMarket, ...overrides };
}

function detectStepFromRequest(req: LlmRequest): StepKey {
  for (const step of Object.keys(SCOPES) as StepKey[]) {
    const scope = SCOPES[step];
    const keys = Object.keys(scope);
    if (req.schemaName?.includes(step)) return step;
    if (keys.every((k) => req.instructions.includes(`"${k}"`))) {
      return step;
    }
  }
  // Fallback for split format units: inspect evidence refs in context
  const evidence = req.context.evidence as Array<{ refs?: string[] }> | undefined;
  const firstRef = evidence?.[0]?.refs?.[0];
  if (firstRef) {
    const prefix = firstRef.split(":")[0] as StepKey;
    if (prefix in SCOPES) return prefix;
  }
  return "plan";
}

function buildStepPayload(step: StepKey): Record<string, unknown> {
  const scope = SCOPES[step];
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(scope)) {
    const text = `${key} [${step}:1]`;
    out[key] = Array.isArray(spec)
      ? Array.from({ length: 3 }, () => Array(spec.length).fill(text))
      : text;
  }
  if ("topics" in scope) {
    out.topics = [["回款与账期", "quality", "回款是否放缓？", "应收账期", "应收增加 [plan:1]"]];
  }
  if ("comparables" in scope) {
    out.comparables = [];
  }
  if ("calendar" in scope) {
    out.calendar = [1, 2, 3, 4].map((n) => [
      `Q+${n}`,
      "季报 [review:1]",
      "应收变化",
      "调整营运资金",
    ]);
  }
  if ("cycles" in scope) {
    out.cycles = [];
  }
  if ("industry" in scope) {
    out.method = "dcf";
    out.method_rationale = "自由现金流稳定，采用五年 DCF [industry:1]";
  }
  if ("balance" in scope) {
    out.balance = [["产品A", "-3%", "7.5%", "同期 [industry:1]"]];
  }
  if ("findings" in scope) {
    out.findings =
      step === "quality"
        ? [["回款与账期", "账期延长", "应收增加 [quality:1]", "交付时点变化", "调高营运资金占用"]]
        : [];
  }
  if ("brokers" in scope) {
    out.brokers = [];
  }
  if ("checkpoints" in scope) {
    out.checkpoints = [
      ["应收账期", "本期 [review:1]", "验证", "影响"],
      ["毛利率", "本期 [review:1]", "验证", "影响"],
    ];
  }
  if (step === "quality") {
    out.assumptions = {
      growth: 0.12,
      wacc: 0.1,
      terminal_growth: 0.025,
      tax_rate: 0.2,
    };
  }
  return out;
}

function createFakeLlm(
  onCall?: (req: LlmRequest, step: StepKey) => Promise<LlmResponse | null> | LlmResponse | null,
): LlmPort {
  return {
    async respond(req: LlmRequest): Promise<LlmResponse> {
      const step = detectStepFromRequest(req);
      if (onCall) {
        const custom = await onCall(req, step);
        if (custom) return custom;
      }
      if (req.search) {
        return {
          text: `${step} 核查记录`,
          calls: [{ status: "completed", type: "search", queries: [`${step} 财报`] }],
          links: { [`https://example.org/${step}/ir`]: `${step} 官方公告` },
        };
      }
      return {
        text: JSON.stringify(buildStepPayload(step)),
        calls: [],
        links: {},
      };
    },
  };
}

async function configureApp(
  app: ReturnType<typeof createApp>,
  overrides: Record<string, unknown> = {},
) {
  const res = await app.request("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      base: "https://model.example/v1",
      model: "test-model",
      key: "sk-secret-test-key-123456",
      retries: 0,
      ...overrides,
    }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

async function readFinalSseJob(
  app: ReturnType<typeof createApp>,
  jobId: string,
): Promise<{ job: JobRecord; response: Response }> {
  const response = await app.request(`/api/jobs/${jobId}/events`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-accel-buffering")).toBe("no");
  const text = await response.text();
  const dataLines = text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: {}");
  expect(dataLines.length).toBeGreaterThan(0);
  const lastJson = dataLines[dataLines.length - 1].slice("data: ".length);
  return { job: JSON.parse(lastJson) as JobRecord, response };
}

describe("FBSI Hono API", () => {
  it("serves /healthz, index.html, and static assets while blocking path traversal", async () => {
    const clock = createSystemClock();
    const store = createTempStore(clock);
    const app = createApp({ store, market: createFakeMarket(), llm: createFakeLlm(), clock });

    const health = await app.request("/healthz");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, brand: "FBSI" });

    const index = await app.request("/");
    expect(index.status).toBe(200);
    const indexHtml = await index.text();
    expect(indexHtml).toContain("FBSI · 股票深度研究");
    expect(indexHtml).not.toContain("FBS AI Bot");

    const settingsRedirect = await app.request("/settings");
    expect(settingsRedirect.status).toBe(302);
    expect(settingsRedirect.headers.get("location")).toBe("/#settings");

    const logo = await app.request("/static/logo.svg");
    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toContain("image/svg+xml");

    const traversal = await app.request("/static/../package.json");
    expect(traversal.status).toBe(404);
    store.close();
  });

  it("validates settings, secret clearing, and prompts CRUD", async () => {
    const clock = createSystemClock();
    const store = createTempStore(clock);
    const app = createApp({ store, market: createFakeMarket(), llm: createFakeLlm(), clock });

    // Initial settings
    const initial = await (await app.request("/api/settings")).json();
    expect(initial.configured).toBe(false);

    // Key without base/model -> 422
    const badKey = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "sk-only" }),
    });
    expect(badKey.status).toBe(422);

    // Unknown field -> 422
    const badExtra = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        base: "https://model.example/v1",
        model: "test",
        key: "sk-valid",
        provider: "legacy",
      }),
    });
    expect(badExtra.status).toBe(422);

    // Save valid settings; secret is never echoed back
    const saved = await configureApp(app);
    expect(saved.configured).toBe(true);
    expect(JSON.stringify(saved)).not.toContain("sk-secret-test-key");

    // Changing base clears stored secret
    const changedBase = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base: "https://other.example/v1", model: "test-model" }),
    });
    expect(changedBase.status).toBe(200);
    expect((await changedBase.json()).configured).toBe(false);

    // Prompts CRUD
    const promptsRes = await app.request("/api/prompts");
    expect(promptsRes.status).toBe(200);
    const promptsJson = (await promptsRes.json()) as {
      items: Array<{ key: string; customized: boolean; value: string }>;
    };
    expect(promptsJson.items.length).toBe(28);

    const updatedPrompts = await app.request("/api/prompts", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ overrides: { "rules.shared": "自定义共享规则" } }),
    });
    expect(updatedPrompts.status).toBe(200);
    const afterUpdate = (await updatedPrompts.json()) as {
      items: Array<{ key: string; customized: boolean; value: string }>;
    };
    const sharedRule = afterUpdate.items.find((i) => i.key === "rules.shared");
    expect(sharedRule?.customized).toBe(true);
    expect(sharedRule?.value).toBe("自定义共享规则");

    // Unknown prompt key rejected
    expect(
      (
        await app.request("/api/prompts", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ overrides: { "unknown.key": "x" } }),
        })
      ).status,
    ).toBe(422);
    expect((await app.request("/api/prompts/unknown.key", { method: "DELETE" })).status).toBe(404);

    // Reset single prompt
    const resetOne = await app.request("/api/prompts/rules.shared", { method: "DELETE" });
    expect(resetOne.status).toBe(200);
    const afterResetOne = (await resetOne.json()) as {
      items: Array<{ key: string; customized: boolean }>;
    };
    expect(afterResetOne.items.find((i) => i.key === "rules.shared")?.customized).toBe(false);

    // Reset all prompts
    await app.request("/api/prompts", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ overrides: { "step.plan.focus": "自定义规划焦点" } }),
    });
    const resetAll = await app.request("/api/prompts", { method: "DELETE" });
    expect(resetAll.status).toBe(200);
    const afterResetAll = (await resetAll.json()) as {
      items: Array<{ key: string; customized: boolean }>;
    };
    expect(afterResetAll.items.every((i) => !i.customized)).toBe(true);

    store.close();
  });

  it("handles search errors safely and rejects unconfigured or mock job creation", async () => {
    const clock = createSystemClock();
    const store = createTempStore(clock);
    const failingMarket = createFakeMarket({
      async search(q) {
        if (q === "BOOM") throw new Error("secret vendor error stack");
        return createFakeMarket().search(q);
      },
    });
    const app = createApp({ store, market: failingMarket, llm: createFakeLlm(), clock });

    const okSearch = await app.request("/api/search?q=AAPL");
    expect(okSearch.status).toBe(200);
    expect(((await okSearch.json()) as SearchResult[])[0].symbol).toBe("AAPL");

    const boomSearch = await app.request("/api/search?q=BOOM");
    expect(boomSearch.status).toBe(502);
    const boomBody = await boomSearch.text();
    expect(boomBody).toContain("证券查询失败");
    expect(boomBody).not.toContain("secret vendor error");

    // Unconfigured cannot start job
    const noKey = await app.request("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: "NVDA" }),
    });
    expect(noKey.status).toBe(400);
    expect(await noKey.text()).toContain("API Key");
    expect(await (await app.request("/api/jobs")).json()).toEqual([]);

    // Legacy Mock source rejected with 422
    await configureApp(app);
    const mockReq = await app.request("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: "NVDA", source: "Mock" }),
    });
    expect(mockReq.status).toBe(422);

    // Persisted mock job cannot be retried -> 409
    store.saveJob({
      schemaVersion: 2,
      id: "0123456789abcdef0123456789abcdef",
      symbol: "NVDA",
      name: "NVDA",
      market: "NASDAQ",
      question: "",
      mock: true,
      status: "Failed",
      start: clock.nowIso(),
      steps: {},
    });
    expect(
      (
        await app.request("/api/jobs/0123456789abcdef0123456789abcdef/retry", {
          method: "POST",
        })
      ).status,
    ).toBe(409);

    store.close();
  });

  it("runs a full research job via SSE, exports html/docx/md (rejects pdf), downloads sanitized trace, and deletes cleanly", async () => {
    const clock = createSystemClock();
    const store = createTempStore(clock);
    const app = createApp({ store, market: createFakeMarket(), llm: createFakeLlm(), clock });
    await configureApp(app);

    const created = await app.request("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: "NVDA", question: "现金流？" }),
    });
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };
    expect(id).toMatch(/^[a-f0-9]{32}$/);

    const { job } = await readFinalSseJob(app, id);
    expect(job.status).toBe("Completed");

    // Exports: HTML, MD, DOCX succeed; PDF rejected with 422
    const mdRes = await app.request(`/api/jobs/${id}/export/md`);
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-disposition")).toContain(`NVDA-${id}.md`);
    const mdText = await mdRes.text();
    expect(mdText).toContain("28.97");

    const htmlRes = await app.request(`/api/jobs/${id}/export/html`);
    expect(htmlRes.status).toBe(200);
    const htmlText = await htmlRes.text();
    expect(htmlText).toContain("FBSI");
    expect(htmlText).not.toContain("FBS AI Bot");
    expect(htmlText).toContain("@media print");

    const docxRes = await app.request(`/api/jobs/${id}/export/docx`);
    expect(docxRes.status).toBe(200);
    const docxBytes = new Uint8Array(await docxRes.arrayBuffer());
    const zip = await JSZip.loadAsync(docxBytes);
    expect(zip.file("word/document.xml")).toBeTruthy();

    const pdfRes = await app.request(`/api/jobs/${id}/export/pdf`);
    expect(pdfRes.status).toBe(422);

    // Trace download with secret redaction
    const traceRes = await app.request(`/api/jobs/${id}/trace`);
    expect(traceRes.status).toBe(200);
    expect(traceRes.headers.get("content-disposition")).toContain(`NVDA-${id}-trace.json`);
    const traceRaw = await traceRes.text();
    expect(traceRaw).not.toContain("sk-secret-test-key");
    const traceBundle = JSON.parse(traceRaw) as TraceBundle;
    expect(traceBundle.schemaVersion).toBe(2);
    expect(traceBundle.jobId).toBe(id);
    expect(traceBundle.entries.length).toBeGreaterThan(0);

    // History & Delete
    const list = (await (await app.request("/api/jobs")).json()) as Array<{ id: string }>;
    expect(list.length).toBe(1);
    expect((await app.request(`/api/jobs/${id}`, { method: "DELETE" })).status).toBe(200);
    expect((await app.request(`/api/jobs/${id}`)).status).toBe(404);

    store.close();
  });

  it("cancels an active worker cleanly and resumes reusing completed plan step", async () => {
    const clock = createSystemClock();
    const store = createTempStore(clock);

    let blockFinancials = true;
    let notifyStarted!: () => void;
    const financialsStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    let releaseBlocked!: () => void;
    const blockedGate = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });

    const baseMarket = createFakeMarket();
    const market = createFakeMarket({
      async fetchFinancials(symbol) {
        if (blockFinancials) {
          notifyStarted();
          await blockedGate;
          throw new Error("aborted");
        }
        return baseMarket.fetchFinancials(symbol);
      },
    });

    const app = createApp({ store, market, llm: createFakeLlm(), clock });
    await configureApp(app);

    const { id } = (await (
      await app.request("/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol: "NVDA", question: "取消测试" }),
      })
    ).json()) as { id: string };

    await financialsStarted;

    // Cannot delete while running
    expect((await app.request(`/api/jobs/${id}`, { method: "DELETE" })).status).toBe(409);

    // Cancel active worker
    releaseBlocked();
    const cancelRes = await app.request(`/api/jobs/${id}/cancel`, { method: "POST" });
    expect(cancelRes.status).toBe(200);

    const { job: cancelled } = await readFinalSseJob(app, id);
    expect(cancelled.status).toBe("Cancelled");

    // Resume and verify plan step was reused
    blockFinancials = false;
    const retryRes = await app.request(`/api/jobs/${id}/retry`, { method: "POST" });
    expect(retryRes.status).toBe(200);

    const { job: completed } = await readFinalSseJob(app, id);
    expect(completed.status).toBe("Completed");
    expect(completed.steps.plan).toEqual(cancelled.steps.plan);

    store.close();
  });

  it("preserves previous_report on Partial retry, serves ?previous=true export, and protects pending response_id", async () => {
    const clock = createSystemClock();
    const store = createTempStore(clock);

    let failPeers = true;
    let failReview = false;
    const baseMarket = createFakeMarket();
    const market = createFakeMarket({
      async fetchPeers(symbol) {
        if (failPeers) {
          throw new Error("peers offline");
        }
        return baseMarket.fetchPeers(symbol);
      },
    });
    const llm = createFakeLlm(async (req, step) => {
      if (step === "review" && failReview) {
        throw new ResearchError("终审中断", { terminal: true });
      }
      if (step === "review" && req.search) {
        return {
          text: "旧版终审核查",
          calls: [{ status: "completed", type: "search", queries: ["终审"] }],
          links: { "https://example.org/old-review": "旧版来源" },
        };
      }
      return null;
    });

    const app = createApp({ store, market, llm, clock });
    await configureApp(app);

    const { id } = (await (
      await app.request("/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol: "NVDA" }),
      })
    ).json()) as { id: string };

    const { job: partial } = await readFinalSseJob(app, id);
    expect(partial.status).toBe("Partial");
    expect(partial.steps.peers.status).toBe("Partial");
    const oldMd = await (await app.request(`/api/jobs/${id}/export/md`)).text();
    expect(oldMd).toContain("https://example.org/old-review");

    // Retry peers while review fails -> previous_report must remain downloadable via ?previous=true
    failPeers = false;
    failReview = true;
    expect((await app.request(`/api/jobs/${id}/retry?step=peers`, { method: "POST" })).status).toBe(
      200,
    );
    const { job: failed } = await readFinalSseJob(app, id);
    expect(failed.status).toBe("Failed");
    expect(failed.previous_report?.references["review:1"]?.title).toBe("旧版来源");
    expect((await app.request(`/api/jobs/${id}/export/md`)).status).toBe(409);

    const prevDownload = await app.request(`/api/jobs/${id}/export/md?previous=true`);
    expect(prevDownload.status).toBe(200);
    expect(prevDownload.headers.get("content-disposition")).toContain("-previous.md");
    expect(await prevDownload.text()).toBe(oldMd);

    // Inject a pending response_id on review unit to test 409 guards
    const persisted = store.getJob(id)!;
    persisted.steps.review.units = [
      {
        title: "终审检索",
        depth: 0,
        kind: "search",
        status: "Failed",
        attempts: 1,
        response_id: "resp_pending_999",
      },
    ];
    persisted.steps.profile.status = "Partial";
    store.saveJob(persisted);

    // Targeted retry of upstream `profile` must be rejected with 409 because downstream `review` has pending response_id
    const blockedUpstream = await app.request(`/api/jobs/${id}/retry?step=profile`, {
      method: "POST",
    });
    expect(blockedUpstream.status).toBe(409);
    expect(store.getJob(id)?.steps.review.units?.[0]?.response_id).toBe("resp_pending_999");

    // Changing model config while pending response_id exists -> 409 on retry
    await configureApp(app, { model: "different-model" });
    expect((await app.request(`/api/jobs/${id}/retry`, { method: "POST" })).status).toBe(409);

    // Restore model & clear pending response_id, then finish cleanly
    await configureApp(app, { model: "test-model" });
    const cleaned = store.getJob(id)!;
    delete cleaned.steps.review.units?.[0]?.response_id;
    cleaned.steps.profile.status = "Completed";
    store.saveJob(cleaned);

    failReview = false;
    expect((await app.request(`/api/jobs/${id}/retry`, { method: "POST" })).status).toBe(200);
    const { job: finalJob } = await readFinalSseJob(app, id);
    expect(finalJob.status).toBe("Completed");
    expect(finalJob.previous_report).toBeUndefined();
    expect((await app.request(`/api/jobs/${id}/export/md?previous=true`)).status).toBe(409);

    store.close();
  });

  it("marks stale active jobs as Failed on startup via markStaleActiveJobs", () => {
    const clock = createSystemClock();
    const store = createTempStore(clock);
    const runtime = createAppRuntime({
      store,
      market: createFakeMarket(),
      llm: createFakeLlm(),
      clock,
    });

    store.saveJob({
      schemaVersion: 2,
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      symbol: "NVDA",
      name: "NVDA",
      market: "NASDAQ",
      question: "",
      mock: false,
      status: "Running",
      start: clock.nowIso(),
      steps: {
        profile: {
          title: "确认公司与行业",
          role: "计算工具",
          actor: "tool",
          deps: [],
          status: "Completed",
          attempts: 1,
        },
        plan: {
          title: "制定研究计划",
          role: "研究主管",
          actor: "lead",
          deps: ["profile"],
          status: "Running",
          attempts: 1,
          units: [
            {
              title: "初步规划",
              depth: 0,
              kind: "search",
              status: "Running",
              attempts: 1,
            },
          ],
          events: [],
        },
      },
    });

    expect(runtime.markStaleActiveJobs()).toBe(1);
    const recovered = store.getJob("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(recovered?.status).toBe("Failed");
    expect(recovered?.error).toContain("服务中断");
    expect(recovered?.steps.plan.status).toBe("Failed");
    expect(recovered?.steps.plan.units?.[0]?.status).toBe("Failed");

    store.close();
  });

  it("resets legacy news jobs to fresh 12-node steps on retry and emits SSE ping heartbeats", async () => {
    const clock = createSystemClock();
    const store = createTempStore(clock);
    const app = createApp({
      store,
      market: createFakeMarket(),
      llm: createFakeLlm(),
      clock,
      ssePingMs: 25,
    });
    await configureApp(app);

    const legacyId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    store.saveJob({
      schemaVersion: 2,
      id: legacyId,
      symbol: "NVDA",
      name: "英伟达 NVIDIA",
      market: "NASDAQ",
      question: "旧版复跑",
      mock: false,
      status: "Failed",
      start: clock.nowIso(),
      steps: {
        news: {
          title: "旧版新闻搜索",
          role: "研究主管",
          actor: "lead",
          deps: [],
          status: "Failed",
          attempts: 1,
          error: "旧版中断",
        },
      },
    });

    const retryRes = await app.request(`/api/jobs/${legacyId}/retry`, { method: "POST" });
    expect(retryRes.status).toBe(200);
    const { job: completed } = await readFinalSseJob(app, legacyId);
    expect(completed.status).toBe("Completed");
    expect("news" in completed.steps).toBe(false);
    expect(Object.keys(completed.steps).length).toBe(14);

    // Verify SSE ping heartbeat on an active job that hasn't emitted yet
    const pingJobId = "cccccccccccccccccccccccccccccccc";
    store.saveJob({
      schemaVersion: 2,
      id: pingJobId,
      symbol: "NVDA",
      name: "NVDA",
      market: "NASDAQ",
      question: "",
      mock: false,
      status: "Running",
      start: clock.nowIso(),
      steps: {},
    });
    const controller = new AbortController();
    const ssePromise = app.request(`/api/jobs/${pingJobId}/events`, {
      signal: controller.signal,
    });
    const sseRes = await ssePromise;
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let seenPing = false;
    let combined = "";
    for (let i = 0; i < 6; i++) {
      const { value, done } = await reader.read();
      if (done) break;
      combined += decoder.decode(value, { stream: true });
      if (combined.includes("event: ping")) {
        seenPing = true;
        break;
      }
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);
    expect(seenPing).toBe(true);

    store.close();
  });

  it("supports prompt strategy CRUD, switching, cloning, and injects the active strategy into research jobs", async () => {
    const clock = createSystemClock();
    const store = createTempStore(clock);
    const observedInstructions: string[] = [];

    const app = createApp({
      store,
      market: createFakeMarket(),
      llm: createFakeLlm((req) => {
        observedInstructions.push(req.instructions);
        return null;
      }),
      clock,
    });
    await configureApp(app);

    // 1. List initial strategies -> 3 built-in strategies (default + 2 presets), default is active
    const listRes = await app.request("/api/prompt-strategies");
    expect(listRes.status).toBe(200);
    const initialList = (await listRes.json()) as {
      active_id: string;
      items: Array<{
        id: string;
        name: string;
        builtin: boolean;
        active: boolean;
        customized_count: number;
      }>;
    };
    expect(initialList.active_id).toBe("default");
    expect(initialList.items.map((s) => s.id)).toEqual([
      "default",
      QUALITY_COMPOUNDER_STRATEGY_ID,
      VALUE_REVERSION_STRATEGY_ID,
    ]);
    expect(initialList.items.every((s) => s.builtin && s.customized_count === 0)).toBe(true);
    expect(initialList.items[0]?.active).toBe(true);

    // Preset prompts are populated & resetting restores preset baseline (customized_count stays 0)
    const qcEditRes = await app.request(
      `/api/prompt-strategies/${QUALITY_COMPOUNDER_STRATEGY_ID}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ overrides: { "rules.shared": "微调 Quality Compounder 规则" } }),
      },
    );
    expect(qcEditRes.status).toBe(200);
    const qcEdited = (await qcEditRes.json()) as {
      strategy: { customized_count: number };
      items: Array<{ key: string; customized: boolean; value: string }>;
    };
    expect(qcEdited.strategy.customized_count).toBe(1);
    expect(qcEdited.items.find((i) => i.key === "rules.shared")?.customized).toBe(true);

    const qcResetRes = await app.request(
      `/api/prompt-strategies/${QUALITY_COMPOUNDER_STRATEGY_ID}/prompts/rules.shared`,
      { method: "DELETE" },
    );
    expect(qcResetRes.status).toBe(200);
    const qcReset = (await qcResetRes.json()) as {
      strategy: { customized_count: number };
      items: Array<{ key: string; customized: boolean; value: string }>;
    };
    expect(qcReset.strategy.customized_count).toBe(0);
    expect(qcReset.items.find((i) => i.key === "rules.shared")?.value).toContain(
      "Quality Compounder",
    );

    // Frontend selects a non-default preset ("value_reversion") explicitly on POST /api/jobs
    const vrJobRes = await app.request("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        symbol: "NVDA",
        question: "使用价值回归策略研究",
        strategy_id: VALUE_REVERSION_STRATEGY_ID,
      }),
    });
    expect(vrJobRes.status).toBe(200);
    const { id: vrJobId } = (await vrJobRes.json()) as { id: string };
    const { job: vrJob } = await readFinalSseJob(app, vrJobId);
    expect(vrJob.status).toBe("Completed");
    expect(vrJob.strategy_id).toBe(VALUE_REVERSION_STRATEGY_ID);
    expect(vrJob.strategy_name).toBe("价值回归策略");
    expect(observedInstructions.some((ins) => ins.includes("价值回归"))).toBe(true);

    // 2. Create a custom strategy with specific overrides
    const createRes = await app.request("/api/prompt-strategies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "深度价值策略",
        description: "强调自由现金流与安全边际",
        overrides: {
          "rules.shared": "【策略A专属规则】始终优先核查自由现金流质量。",
          "step.product.focus": "【策略A产品重点】评估产品长期生命周期与护城河。",
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      active_id: string;
      strategy: { id: string; name: string; active: boolean; customized_count: number };
      items: Array<{ key: string; customized: boolean; value: string }>;
    };
    expect(created.active_id).toBe("default");
    expect(created.strategy.active).toBe(false);
    expect(created.strategy.customized_count).toBe(2);

    // Duplicate name rejected with 409
    const dupRes = await app.request("/api/prompt-strategies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "深度价值策略" }),
    });
    expect(dupRes.status).toBe(409);

    // Clone from custom strategy and activate
    const cloneRes = await app.request("/api/prompt-strategies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "成长动量策略",
        clone_from: created.strategy.id,
        overrides: {
          "step.plan.focus": "【成长策略规划】聚焦未来三年增速催化。",
        },
        activate: true,
      }),
    });
    expect(cloneRes.status).toBe(201);
    const cloned = (await cloneRes.json()) as {
      active_id: string;
      strategy: { id: string; name: string; active: boolean; customized_count: number };
      items: Array<{ key: string; customized: boolean; value: string }>;
    };
    expect(cloned.active_id).toBe(cloned.strategy.id);
    expect(cloned.strategy.active).toBe(true);
    expect(cloned.strategy.customized_count).toBe(3);

    // Backward-compatible GET /api/prompts reflects the newly active strategy
    const activePromptsRes = await app.request("/api/prompts");
    expect(activePromptsRes.status).toBe(200);
    const activePromptsJson = (await activePromptsRes.json()) as {
      strategy: { id: string; name: string };
      items: Array<{ key: string; value: string; customized: boolean }>;
    };
    expect(activePromptsJson.strategy.id).toBe(cloned.strategy.id);
    expect(activePromptsJson.items.find((i) => i.key === "step.plan.focus")?.value).toBe(
      "【成长策略规划】聚焦未来三年增速催化。",
    );

    // Switch active strategy to created ("深度价值策略")
    const activateRes = await app.request(
      `/api/prompt-strategies/${created.strategy.id}/activate`,
      { method: "POST" },
    );
    expect(activateRes.status).toBe(200);
    const activated = (await activateRes.json()) as {
      active_id: string;
      strategy: { id: string; active: boolean };
    };
    expect(activated.active_id).toBe(created.strategy.id);
    expect(activated.strategy.active).toBe(true);

    // Launch a job -> automatically uses active strategy and injects its prompts into LLM instructions
    const jobRes = await app.request("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: "NVDA", question: "检验策略切换" }),
    });
    expect(jobRes.status).toBe(200);
    const { id: jobId } = (await jobRes.json()) as { id: string };
    const { job: completedJob } = await readFinalSseJob(app, jobId);
    expect(completedJob.status).toBe("Completed");
    expect(completedJob.strategy_id).toBe(created.strategy.id);
    expect(completedJob.strategy_name).toBe("深度价值策略");
    expect(completedJob.prompts?.["rules.shared"]).toContain("【策略A专属规则】");
    expect(observedInstructions.some((ins) => ins.includes("【策略A专属规则】"))).toBe(true);
    expect(observedInstructions.some((ins) => ins.includes("【策略A产品重点】"))).toBe(true);

    // Job summary list exposes strategy_id and strategy_name
    const jobsList = (await (await app.request("/api/jobs")).json()) as Array<{
      id: string;
      strategy_id?: string;
      strategy_name?: string;
    }>;
    const listedJob = jobsList.find((j) => j.id === jobId);
    expect(listedJob?.strategy_id).toBe(created.strategy.id);
    expect(listedJob?.strategy_name).toBe("深度价值策略");

    // Nonexistent explicit strategy_id on POST /api/jobs returns 404
    const badStrategyJob = await app.request("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: "NVDA", strategy_id: "nonexistent-strategy" }),
    });
    expect(badStrategyJob.status).toBe(404);

    // Reset single prompt & all prompts on a strategy
    const resetOneRes = await app.request(
      `/api/prompt-strategies/${created.strategy.id}/prompts/rules.shared`,
      { method: "DELETE" },
    );
    expect(resetOneRes.status).toBe(200);
    const afterResetOne = (await resetOneRes.json()) as {
      strategy: { customized_count: number };
    };
    expect(afterResetOne.strategy.customized_count).toBe(1);

    const resetAllRes = await app.request(`/api/prompt-strategies/${created.strategy.id}/prompts`, {
      method: "DELETE",
    });
    expect(resetAllRes.status).toBe(200);
    const afterResetAll = (await resetAllRes.json()) as {
      strategy: { customized_count: number };
    };
    expect(afterResetAll.strategy.customized_count).toBe(0);

    // Cannot delete built-in default strategy -> 409
    const delBuiltin = await app.request("/api/prompt-strategies/default", { method: "DELETE" });
    expect(delBuiltin.status).toBe(409);

    // Deleting the active custom strategy succeeds and falls back active_id to "default"
    const delActive = await app.request(`/api/prompt-strategies/${created.strategy.id}`, {
      method: "DELETE",
    });
    expect(delActive.status).toBe(200);
    const afterDel = (await delActive.json()) as {
      active_id: string;
      items: Array<{ id: string }>;
    };
    expect(afterDel.active_id).toBe("default");
    expect(afterDel.items.some((s) => s.id === created.strategy.id)).toBe(false);

    store.close();
  });
});
