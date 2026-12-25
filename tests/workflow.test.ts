/**
 * Comprehensive tests for vertical step slices, prompt registry, context assembly,
 * single-step runner (including budget enforcement fix & trace capture),
 * 12-node DAG executor, ReportDoc v2 compiler (verified against all 4 Python
 * golden oracle pipeline snapshots), and offline Replay CLI.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseReplayArgs, runReplay } from "../src/cli/replay.js";
import {
  analyzeStep,
  ancestors,
  checkSnapshot,
  composeReport,
  contextFor,
  createInitialSteps,
  createUnit,
  extractTraceBundle,
  NOTE_TRUNCATE_LIMIT,
  quarterlyResults,
  runWorkflow,
  sanitizeSecrets,
  type WorkflowPorts,
} from "../src/engine/index.js";
import {
  type ClockPort,
  ComplexityError,
  LlmHttpError,
  type LlmPort,
  type LlmRequest,
  type LlmResponse,
  LlmTransportError,
  type MarketDataPort,
} from "../src/ports/index.js";
import type {
  FinancialRow,
  JobRecord,
  ReportDoc,
  Settings,
  ValuationOutput,
} from "../src/shared/contracts.js";
import {
  buildInstructions,
  buildStepJsonSchema,
  DEFAULT_PROMPTS,
  listPromptSpecs,
  normalizeTicker,
  OutputError,
  PROMPT_SPECS,
  resolvePrompts,
  SCOPES,
  STEP_SPECS,
  type StepKey,
  validatePromptOverrides,
  validateStepOutput,
} from "../src/steps/index.js";

const PROMPTS_GOLDEN = JSON.parse(
  readFileSync(resolve("fixtures/golden/prompts_and_constants.json"), "utf8"),
) as {
  PROMPT_SPECS: Array<{
    key: string;
    group: string;
    label: string;
    description: string;
    default: string;
  }>;
  SCOPES: Record<string, Record<string, string | string[]>>;
};

const PIPELINE_ORACLE = JSON.parse(
  readFileSync(resolve("fixtures/golden/pipeline_oracle.json"), "utf8"),
) as {
  snapshots: Array<{
    id: string;
    job: JobRecord;
    d: Record<string, unknown>;
    report: ReportDoc;
  }>;
};

function createFakeClock(iso = "2026-12-24T20:00:00+08:00"): {
  clock: ClockPort;
  sleptMs: number[];
} {
  let mono = 1000;
  const sleptMs: number[] = [];
  const clock: ClockPort = {
    now: () => new Date(iso),
    nowIso: () => iso,
    today: () => iso.slice(0, 10),
    monotonicMs: () => {
      mono += 5;
      return mono;
    },
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      sleptMs.push(ms);
    },
  };
  return { clock, sleptMs };
}

const BASE_ROW: FinancialRow = {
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
  gross_profit: 56000,
  eps: 1.44,
};

const DEFAULT_CFG: Settings = {
  base: "https://model.example/v1",
  model: "gpt-test",
  concurrency: 3,
  timeout: 300,
  retries: 1,
  background: false,
  max_depth: 1,
  search_budgets: { plan: 2, business: 3, industry: 3, quality: 4, review: 3 },
  include_candles: false,
};

function createFakeMarket(overrides?: Partial<MarketDataPort>): MarketDataPort {
  return {
    search: async () => [{ symbol: "NVDA", name: "英伟达 NVIDIA", market: "NASDAQ" }],
    fetchProfile: async () => ({
      name: "英伟达 NVIDIA",
      market: "NASDAQ",
      industry: "半导体",
      currency: "USD",
      summary: "GPU leader",
      peers: ["AMD", "AVGO"],
      date: "2025-12-31",
      source: "Yahoo",
    }),
    fetchFinancials: async () => ({
      rows: [{ ...BASE_ROW, year: "2024-12-31", revenue: 60000, net_income: 20000 }, BASE_ROW],
      quarters: [
        { ...BASE_ROW, year: "2025-06-30", revenue: 19000, net_income: 6800, eps: 0.34 },
        { ...BASE_ROW, year: "2025-09-30", revenue: 20000, net_income: 7200, eps: 0.36 },
        { ...BASE_ROW, year: "2025-12-31", revenue: 21000, net_income: 7600, eps: 0.38 },
      ],
      currency: "USD",
      date: "2025-12-31",
      source: "Yahoo",
    }),
    fetchPrices: async () => ({
      price: 52,
      currency: "USD",
      date: "2025-12-31",
      source: "Yahoo",
      history: [
        ["2025-11-28", 48],
        ["2025-12-31", 52],
      ],
      monthly_volume: { "2025-11": 500_000, "2025-12": 620_000 },
    }),
    fetchPeers: async () => ({
      source: "Yahoo",
      date: "2025-12-31",
      AMD: "21x",
      multiples: { AMD: { date: "2025-12-31", pe: 21 } },
    }),
    fetchConsensus: async () => ({
      source: "Yahoo",
      date: "2025-12-31",
      平均目标价: 56,
    }),
    ...overrides,
  };
}

function buildValidStepPayload(
  step: StepKey,
  fields: Record<string, string | string[]>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(fields)) {
    const text = `${key} 结论分析 [${step}:1]`;
    result[key] = Array.isArray(spec)
      ? [spec.map(() => text), spec.map(() => text), spec.map(() => text)]
      : text;
  }
  if ("topics" in fields) {
    result.topics = [["回款与账期", "quality", "回款是否放缓？", "应收账期", "应收增加 [plan:1]"]];
    result.comparables = [["AMD", "同属AI算力芯片竞争 [plan:1]"]];
  }
  if ("calendar" in fields) {
    result.calendar = [1, 2, 3, 4].map((n) => [
      `Q+${n}`,
      "季报 [review:1]",
      "应收变化",
      "调整营运资金",
    ]);
  }
  if ("cycles" in fields) {
    result.cycles = [];
  }
  if ("competition" in fields) {
    result.method = "dcf";
    result.method_rationale = "盈利稳定现金流清晰，适用五年DCF。[industry:1]";
  }
  if ("balance" in fields) {
    result.balance = [
      ["2025H1", "-3%", "7.5%", "同期统计 [industry:1]"],
      ["2025H2", "+2%", "9.0%", "同期统计 [industry:1]"],
    ];
  }
  if ("findings" in fields) {
    result.findings =
      step === "quality"
        ? [["回款与账期", "账期延长", "应收增加 [quality:1]", "交付时点变化", "调高营运资金占用"]]
        : [];
  }
  if ("checkpoints" in fields) {
    result.checkpoints = ["应收账期", "毛利率"].map((name) => [
      name,
      "本期 [review:1]",
      "验证",
      "影响",
    ]);
  }
  if ("forecast" in fields) {
    result.method = "dcf";
    result.assumptions = {
      growth: 0.12,
      wacc: 0.1,
      terminal_growth: 0.025,
      tax_rate: 0.2,
    };
  }
  if ("strategy" in fields) {
    result.strategy = [
      ["短线右侧", "突破20日均线放量确认 [prices]", "轻仓试探 [review:1]", "跌破均线止损"],
      ["长期左侧", "回落至安全边际内 [valuation]", "分批建仓 [review:1]", "现金流恶化退出"],
      ["观望情景", "量能萎缩方向不明 [prices]", "保持观望 [review:1]", "待财报验证"],
    ];
  }
  return result;
}

function createStepLlm(seen?: LlmRequest[]): LlmPort {
  return {
    async respond(req): Promise<LlmResponse> {
      seen?.push(req);
      if (req.search) {
        return {
          text: "公开年报披露核心数据",
          calls: [{ status: "completed", type: "search" }],
          links: { "https://example.org/ir": "年报公告" },
        };
      }
      const stepKey = (Object.keys(SCOPES) as StepKey[]).find((k) => {
        const schemaStep = req.schemaName?.replace(/^fbsi_/, "").replace(/_output$/, "");
        return schemaStep === k;
      })!;
      const fields = SCOPES[stepKey];
      // Extract only the keys present in the strict JSON schema properties
      const props = (req.jsonSchema?.properties ?? {}) as Record<string, unknown>;
      const requestedFields: Record<string, string | string[]> = {};
      for (const k of Object.keys(fields)) {
        if (k in props) requestedFields[k] = fields[k]!;
      }
      const payload = buildValidStepPayload(stepKey, requestedFields);
      return {
        text: JSON.stringify(payload),
        calls: [],
        links: {},
      };
    },
  };
}

describe("Prompt registry & vertical step slices", () => {
  it("matches all 24 PROMPT_SPECS keys/groups/labels from golden oracle & aligns strategy at 60 chars", () => {
    expect(PROMPT_SPECS).toHaveLength(24);
    expect(PROMPT_SPECS.map((s) => s.key)).toEqual(PROMPTS_GOLDEN.PROMPT_SPECS.map((s) => s.key));
    for (let i = 0; i < PROMPT_SPECS.length; i++) {
      const actual = PROMPT_SPECS[i]!;
      const golden = PROMPTS_GOLDEN.PROMPT_SPECS[i]!;
      expect(actual.group).toBe(golden.group);
      expect(actual.label).toBe(golden.label);
      if (actual.key === "step.review.strategy") {
        // Drift #2 fix: aligned with validator's 60-char cell limit
        expect(actual.default).toContain("每格不超过60字");
      } else {
        expect(actual.default).toBe(golden.default);
      }
    }
  });

  it("validates, resolves, and lists prompt overrides cleanly", () => {
    expect(() => validatePromptOverrides({ "unknown.key": "x" })).toThrow(/未知 Prompt/);
    expect(() => validatePromptOverrides({ "rules.shared": "x".repeat(4001) })).toThrow(/4000/);
    expect(() => validatePromptOverrides({ "rules.shared": "bad\ud800" })).toThrow(/无效/);
    // Valid emoji (surrogate pair) is allowed
    const withEmoji = validatePromptOverrides({ "rules.shared": "自定义规范 📊" });
    expect(withEmoji["rules.shared"]).toBe("自定义规范 📊");
    // Blank resets to default (omitted from cleaned map)
    expect(validatePromptOverrides({ "rules.shared": "   " })).toEqual({});
    // Identical to default omitted
    expect(validatePromptOverrides({ "rules.shared": DEFAULT_PROMPTS["rules.shared"]! })).toEqual(
      {},
    );

    const resolved = resolvePrompts({ "step.plan.focus": "定制规划" });
    expect(resolved["step.plan.focus"]).toBe("定制规划");
    const items = listPromptSpecs({ "step.plan.focus": "定制规划" });
    expect(items.find((x) => x.key === "step.plan.focus")?.customized).toBe(true);
    expect(items.find((x) => x.key === "rules.shared")?.customized).toBe(false);
  });

  it("builds OpenAI-strict JSON schemas via Zod v4 for all 5 steps", () => {
    for (const step of Object.keys(STEP_SPECS) as StepKey[]) {
      const keys = Object.keys(SCOPES[step]);
      const { schemaName, jsonSchema } = buildStepJsonSchema(step, keys, {
        method: step === "quality" ? "dcf" : undefined,
        methodOptions: step === "industry" ? ["dcf", "none"] : undefined,
      });
      expect(schemaName).toBe(`fbsi_${step}_output`);
      expect(jsonSchema.$schema).toBeUndefined();
      expect(jsonSchema.type).toBe("object");
      expect(jsonSchema.additionalProperties).toBe(false);
      expect(Array.isArray(jsonSchema.required)).toBe(true);
    }
  });

  it("fixes Drift #1 (method_rationale <= 200 chars) and Drift #4 (non-contradictory brief mode)", () => {
    const data = {
      profile: { industry: "Software", peers: ["AMD"], source: "Yahoo", date: "2025-12-31" },
      financials: { rows: [BASE_ROW], currency: "USD", source: "Yahoo", date: "2025-12-31" },
      prices: {
        price: 52,
        currency: "USD",
        date: "2025-12-31",
        source: "Yahoo",
        history: [["2025-12-31", 52]],
      },
      peers: { source: "Yahoo", date: "2025-12-31", multiples: {} },
    };
    const refs = { "industry:1": { title: "研报" } };

    // >200 chars rejected
    const longRationale = `${"选法说明".repeat(60)}[industry:1]`;
    expect(() =>
      validateStepOutput(
        "industry",
        JSON.stringify({
          competition: "竞争壁垒强 [industry:1]",
          method: "dcf",
          method_rationale: longRationale,
        }),
        data,
        refs,
        { competition: SCOPES.industry.competition! },
      ),
    ).toThrow(/200字内/);

    // <=200 chars accepted
    const ok = validateStepOutput(
      "industry",
      JSON.stringify({
        competition: "竞争壁垒强 [industry:1]",
        method: "dcf",
        method_rationale: "采用五年DCF反映现金流增长。[industry:1]",
      }),
      data,
      refs,
      { competition: SCOPES.industry.competition! },
    );
    expect(ok.method).toBe("dcf");
    expect(ok.method_rationale).toContain("五年DCF");

    // Drift #4: brief mode omits the conflicting 300/420-char rule
    const briefUnit = createUnit("精简整理", 1, { plan: SCOPES.plan.plan! }, { brief: true });
    const inst = buildInstructions("plan", { role: "研究主管" }, briefUnit, null);
    expect(inst).toContain("精简模式");
    expect(inst).toContain("100字");
    expect(inst).not.toContain("绝不超过420字");
  });

  it("normalizes comparables tickers and preserves partial valid fields on OutputError", () => {
    expect(normalizeTicker("700.HK")).toBe("0700.HK");
    expect(normalizeTicker("brk.b")).toBe("BRK-B");

    const data = {
      profile: { industry: "半导体", peers: ["AMD", "AVGO"], source: "Yahoo", date: "2025-12-31" },
    };
    const refs = { "plan:1": { title: "年报" } };

    // Valid `plan` field, invalid `topics` -> OutputError preserves `plan` in `err.valid`!
    const err = (() => {
      try {
        validateStepOutput(
          "plan",
          JSON.stringify({
            plan: "公司主营数据中心GPU，最新季报高增。[plan:1]",
            topics: [["标题", "invalid_owner", "问题", "指标", "依据 [plan:1]"]],
          }),
          data,
          refs,
          SCOPES.plan,
        );
        return null;
      } catch (e) {
        return e;
      }
    })();

    expect(err).toBeInstanceOf(OutputError);
    expect((err as OutputError).valid.plan).toContain("数据中心GPU");
    expect((err as OutputError).valid.topics).toBeUndefined();
  });
});

describe("Context assembly & consistent 600-char note truncation (Drift #3)", () => {
  it("strips URLs, adds non-Dec fiscal calendar hint, prunes deep follow-ups, and truncates notes at 600 chars", () => {
    const steps = createInitialSteps();
    steps.plan!.rounds = [
      {
        topic: "t0",
        calls: [],
        citations: {
          "plan:1": {
            url: "https://very-long.example.com/filings/10q?token=abc",
            title: "Oracle FY27Q2 10-Q Filing",
          },
        },
      },
    ];
    steps.business!.rounds = [
      {
        topic: "b0",
        calls: [],
        citations: { "business:1": { url: "https://example.org/b", title: "B" } },
      },
    ];
    steps.business!.units = [
      {
        ...createUnit("u0", 0),
        status: "Completed",
        notes: "A".repeat(1500),
      },
    ];

    const job: JobRecord = {
      schemaVersion: 2,
      id: "ctx_test",
      symbol: "ORCL",
      name: "Oracle",
      market: "NYSE",
      question: "",
      mock: false,
      status: "Running",
      start: "2026-12-25T00:00:00+08:00",
      steps,
    };

    const data = {
      profile: { name: "Oracle", summary: "S".repeat(1800), source: "Yahoo", date: "2026-12-23" },
      financials: {
        date: "2026-05-31",
        rows: [BASE_ROW, BASE_ROW],
        quarters: Array.from({ length: 8 }, () => BASE_ROW),
        source: "Yahoo",
      },
      plan: { plan: "概述 [plan:1]", topics: [] },
    };

    const searchUnit = createUnit("follow up", 1);
    const ctx = contextFor("business", job, data, searchUnit);
    expect(JSON.stringify(ctx.references)).not.toContain("https://");
    expect((ctx.references as Record<string, string>)["plan:1"]).toBe("Oracle FY27Q2 10-Q Filing");
    expect(
      (ctx.materials as Record<string, Record<string, unknown>>).profile!.summary,
    ).toBeUndefined();
    expect(ctx.fiscal_calendar).toContain("5 月");
    expect(
      (ctx.materials as Record<string, { rows: unknown[]; quarters: unknown[] }>).financials!.rows,
    ).toHaveLength(1);
    expect(
      (ctx.materials as Record<string, { rows: unknown[]; quarters: unknown[] }>).financials!
        .quarters,
    ).toHaveLength(5);
    expect(String(ctx.notes)).toHaveLength(NOTE_TRUNCATE_LIMIT + "…（节选）".length);

    // Format unit at depth=1 uses consistent 600-char edge (head 600 + tail 600)
    const fmtUnit = createUnit("整理", 1, { company: SCOPES.business.company! });
    const fmtCtx = contextFor("business", job, data, fmtUnit);
    expect(String(fmtCtx.notes)).toContain("（中间已省略）");
    expect(String(fmtCtx.notes).startsWith("A".repeat(NOTE_TRUNCATE_LIMIT))).toBe(true);
  });
});

describe("Single-step runner: follow-ups, splitting budget bug fix, Retry-After, and trace", () => {
  it("enforces per-step search budget on split (fixing runner.py:466 bug!)", async () => {
    const { clock } = createFakeClock();
    const steps = createInitialSteps();
    const job: JobRecord = {
      schemaVersion: 2,
      id: "budget_fix",
      symbol: "NVDA",
      name: "NVIDIA",
      market: "NASDAQ",
      question: "",
      mock: false,
      status: "Running",
      start: "2026-12-24T20:00:00+08:00",
      config: {
        ...DEFAULT_CFG,
        search_budgets: { ...DEFAULT_CFG.search_budgets, plan: 2 },
      },
      steps,
    };

    let searchCount = 0;
    const llm: LlmPort = {
      async respond(req): Promise<LlmResponse> {
        if (req.search) {
          searchCount += 1;
          if (searchCount === 1) {
            throw new ComplexityError("请求超出模型上下文或输出限制，请缩减研究内容");
          }
          return {
            text: "精简检索笔记",
            calls: [{ status: "completed" }],
            links: { "https://example.org/1": "财报" },
          };
        }
        return {
          text: JSON.stringify(buildValidStepPayload("plan", SCOPES.plan)),
          calls: [],
          links: {},
        };
      },
    };

    const data = {
      profile: {
        name: "NVIDIA",
        industry: "半导体",
        peers: ["AMD", "AVGO"],
        source: "Yahoo",
        date: "2025-12-31",
      },
    };

    const result = await analyzeStep(
      "plan",
      job,
      data,
      "sk-secret-12345678",
      { llm, clock },
      () => {},
    );
    expect(result.plan).toBeTruthy();

    // With plan budget=2 and 1 initial search unit that failed & split:
    // remainingSearches(state, maxSearches=2) = 1 -> ONLY 1 child search unit spawned (total 2 search units, NOT 3!)
    const searchUnits = (steps.plan!.units ?? []).filter((u) => u.kind === "search");
    expect(searchUnits).toHaveLength(2);
  });

  it("respects Retry-After, captures raw failed LLM output in TraceEntry, and redacts secrets", async () => {
    const { clock, sleptMs } = createFakeClock();
    const steps = createInitialSteps();
    const job: JobRecord = {
      schemaVersion: 2,
      id: "retry_trace",
      symbol: "NVDA",
      name: "NVIDIA",
      market: "NASDAQ",
      question: "",
      mock: false,
      status: "Running",
      start: "2026-12-24T20:00:00+08:00",
      config: { ...DEFAULT_CFG, retries: 2 },
      steps,
    };

    let calls = 0;
    const llm: LlmPort = {
      async respond(req): Promise<LlmResponse> {
        calls += 1;
        if (req.search) {
          if (calls === 1) {
            throw new LlmHttpError(429, "HTTP 429", "7");
          }
          return {
            text: "主营 GPU，含追问\nFOLLOW_UP: 查最新一季数据中心毛利率",
            calls: [{ status: "completed" }],
            links: { "https://example.org/a": "公告A" },
          };
        }
        if (calls === 4) {
          // Return invalid JSON on first format attempt to verify raw output trace capture
          return { text: "NOT_VALID_JSON_RAW_OUTPUT sk-leakedtoken999", calls: [], links: {} };
        }
        return {
          text: JSON.stringify(buildValidStepPayload("plan", SCOPES.plan)),
          calls: [],
          links: {},
        };
      },
    };

    const data = {
      profile: {
        name: "NVIDIA",
        industry: "半导体",
        peers: ["AMD"],
        source: "Yahoo",
        date: "2025-12-31",
      },
    };

    await analyzeStep("plan", job, data, "sk-leakedtoken999", { llm, clock }, () => {});

    // Retry-After: 7 seconds -> sleptMs includes 7000ms
    expect(sleptMs).toContain(7000);
    // FOLLOW_UP was scheduled as a depth=1 search unit
    expect(steps.plan!.units?.some((u) => u.depth === 1 && u.title.includes("毛利率"))).toBe(true);
    // Trace captured the failed format call WITH its raw output and error
    const failedFormatTrace = job.trace?.find(
      (t) => t.kind === "llm_format" && typeof t.error === "string",
    );
    expect(failedFormatTrace).toBeDefined();
    expect(JSON.stringify(failedFormatTrace?.output)).toContain("NOT_VALID_JSON_RAW_OUTPUT");

    // extractTraceBundle sanitizes sk-... tokens and secret keys
    const bundle = extractTraceBundle(job, { secrets: ["sk-leakedtoken999"], clock });
    expect(JSON.stringify(bundle)).not.toContain("sk-leakedtoken999");
    expect(JSON.stringify(bundle)).toContain("[REDACTED]");
    expect(sanitizeSecrets({ apiKey: "abc", nested: "Bearer xyz12345" })).toEqual({
      apiKey: "[REDACTED]",
      nested: "Bearer [REDACTED]",
    });
  });

  it("defers depth=1 follow-up on transient timeout instead of failing the step", async () => {
    const { clock } = createFakeClock();
    const steps = createInitialSteps();
    const job: JobRecord = {
      schemaVersion: 2,
      id: "defer_test",
      symbol: "NVDA",
      name: "NVIDIA",
      market: "NASDAQ",
      question: "",
      mock: false,
      status: "Running",
      start: "2026-12-24T20:00:00+08:00",
      config: { ...DEFAULT_CFG, retries: 0 },
      steps,
    };

    let searchCalls = 0;
    const llm: LlmPort = {
      async respond(req): Promise<LlmResponse> {
        if (req.search) {
          searchCalls += 1;
          if (searchCalls === 1) {
            return {
              text: "首轮证据\nFOLLOW_UP: 追问补充问题",
              calls: [{ status: "completed" }],
              links: { "https://example.org/1": "公告" },
            };
          }
          throw new LlmTransportError("read_timeout", "timeout");
        }
        return {
          text: JSON.stringify(buildValidStepPayload("plan", SCOPES.plan)),
          calls: [],
          links: {},
        };
      },
    };

    const data = {
      profile: {
        name: "NVIDIA",
        industry: "半导体",
        peers: ["AMD"],
        source: "Yahoo",
        date: "2025-12-31",
      },
    };
    const res = await analyzeStep("plan", job, data, "key", { llm, clock }, () => {});
    expect(res.plan).toBeTruthy();
    expect(steps.plan!.unresolved).toContain("追问补充问题");
    expect(steps.plan!.units?.some((u) => u.deferred)).toBe(true);
  });
});

describe("12-node DAG executor", () => {
  it("runs full 12-node pipeline via Ports, clears previous_report, and records traces", async () => {
    const { clock } = createFakeClock();
    const seenReqs: LlmRequest[] = [];
    const job: JobRecord = {
      schemaVersion: 2,
      id: "full_dag",
      symbol: "NVDA",
      name: "英伟达 NVIDIA",
      market: "NASDAQ",
      question: "现金流质量如何？",
      mock: false,
      status: "Pending",
      start: "2025-12-31T20:00:00+08:00",
      config: DEFAULT_CFG,
      steps: createInitialSteps(),
      previous_report: {
        result: {
          title: "old",
          subtitle: "old",
          mock: false,
          sections: [],
          citations: {},
        },
        references: {},
      },
    };

    const ports: WorkflowPorts = {
      market: createFakeMarket(),
      llm: createStepLlm(seenReqs),
      clock,
    };

    await runWorkflow(job, "test-key", ports, () => {});

    expect(job.status).toBe("Completed");
    expect(job.previous_report).toBeUndefined();
    expect(ancestors(job.steps, "report").size).toBe(11);
    const report = job.steps.report!.result as unknown as ReportDoc;
    expect(report.schemaVersion).toBe(2);
    expect(report.sections[0]!.kind).toBe("summary");
    expect(report.sections[report.sections.length - 1]!.kind).toBe("sources");
    expect(report.sections[report.sections.length - 2]!.kind).toBe("appendix");
    expect(job.trace?.some((t) => t.kind === "market_data")).toBe(true);
    expect(job.trace?.some((t) => t.kind === "valuation")).toBe(true);
    expect(job.trace?.some((t) => t.kind === "report")).toBe(true);
  });

  it("handles optional source failure (peers/consensus) gracefully as Partial", async () => {
    const { clock } = createFakeClock();
    const job: JobRecord = {
      schemaVersion: 2,
      id: "partial_dag",
      symbol: "NVDA",
      name: "英伟达 NVIDIA",
      market: "NASDAQ",
      question: "",
      mock: false,
      status: "Pending",
      start: "2025-12-31T20:00:00+08:00",
      config: { ...DEFAULT_CFG, retries: 0 },
      steps: createInitialSteps(),
    };

    const ports: WorkflowPorts = {
      market: createFakeMarket({
        fetchConsensus: async () => {
          throw new Error("upstream unavailable");
        },
      }),
      llm: createStepLlm(),
      clock,
    };

    await runWorkflow(job, "test-key", ports, () => {});

    expect(job.status).toBe("Partial");
    expect(job.steps.consensus!.status).toBe("Partial");
    expect(job.steps.report!.status).toBe("Completed");
  });

  it("stops downstream nodes when a required step fails and supports AbortController cancel", async () => {
    const { clock } = createFakeClock();
    const failJob: JobRecord = {
      schemaVersion: 2,
      id: "fail_dag",
      symbol: "NVDA",
      name: "英伟达 NVIDIA",
      market: "NASDAQ",
      question: "",
      mock: false,
      status: "Pending",
      start: "2025-12-31T20:00:00+08:00",
      config: { ...DEFAULT_CFG, retries: 0 },
      steps: createInitialSteps(),
    };

    await runWorkflow(
      failJob,
      "test-key",
      {
        market: createFakeMarket({
          fetchProfile: async () => {
            throw new Error("boom");
          },
        }),
        llm: createStepLlm(),
        clock,
      },
      () => {},
    );
    expect(failJob.status).toBe("Failed");
    expect(failJob.steps.profile!.status).toBe("Failed");
    expect(failJob.steps.plan!.status).toBe("Pending");

    // Cancellation via AbortController
    const ac = new AbortController();
    ac.abort(new DOMException("Cancelled by user", "AbortError"));
    const cancelJob: JobRecord = {
      ...failJob,
      id: "cancel_dag",
      status: "Pending",
      steps: createInitialSteps(),
    };
    await expect(
      runWorkflow(
        cancelJob,
        "test-key",
        { market: createFakeMarket(), llm: createStepLlm(), clock },
        () => {},
        { signal: ac.signal },
      ),
    ).rejects.toThrow();
  });

  it("validates market snapshots cleanly via checkSnapshot", () => {
    expect(() => checkSnapshot("profile", {})).toThrow(/来源或日期/);
    expect(() =>
      checkSnapshot("financials", { source: "Y", date: "2025-12-31", rows: [] }),
    ).toThrow(/年度财报/);
    expect(() =>
      checkSnapshot("prices", {
        source: "Y",
        date: "2025-12-31",
        price: 52,
        history: [["2025-12-30", 52]],
      }),
    ).toThrow(/收盘价/);
    expect(() =>
      checkSnapshot("prices", {
        source: "Y",
        date: "2025-12-31",
        price: 52,
        history: [["2025-12-31", 52]],
      }),
    ).not.toThrow();
  });
});

describe("ReportDoc v2 compiler verified against Python Golden Oracle pipeline snapshots", () => {
  it.each(PIPELINE_ORACLE.snapshots)(
    "matches Python golden oracle report structure for snapshot '$id'",
    (snap) => {
      const { clock } = createFakeClock("2026-12-24T21:00:00+08:00");
      const compiled = composeReport(snap.job, snap.d, { clock });
      const expected = snap.report;

      expect(compiled.schemaVersion).toBe(2);
      expect(compiled.title).toBe(expected.title);
      expect(compiled.headline).toBe(expected.headline);
      expect(compiled.mock).toBe(expected.mock);
      expect(compiled.citations).toEqual(expected.citations);
      expect(compiled.sections).toHaveLength(expected.sections.length);

      expect(compiled.sections[0]!.kind).toBe("summary");
      expect(compiled.sections[compiled.sections.length - 2]!.kind).toBe("appendix");
      expect(compiled.sections[compiled.sections.length - 1]!.kind).toBe("sources");

      for (let i = 0; i < expected.sections.length; i++) {
        const a = compiled.sections[i]!;
        const e = expected.sections[i]!;
        expect(a.title).toBe(e.title);
        expect(a.kicker).toBe(e.kicker);
        expect(a.text).toBe(e.text);
        expect(a.subsections).toEqual(e.subsections);
        expect(a.tables.map((t) => t.title)).toEqual(e.tables.map((t) => t.title));
        expect(a.tables.map((t) => t.rows)).toEqual(e.tables.map((t) => t.rows));
        expect(a.tables.map((t) => t.charts)).toEqual(e.tables.map((t) => t.charts));
        expect(a.chart).toEqual(e.chart);
        expect(a.charts).toEqual(e.charts);
      }
    },
  );

  it("rejects report compilation if valuation recomputation does not match", () => {
    const snap = PIPELINE_ORACLE.snapshots[0]!;
    const tamperedValuation: ValuationOutput = {
      ...(snap.d.valuation as ValuationOutput),
      summary: "TAMPERED 999.99 USD",
      metrics: { fair_value: 999.99 },
    };
    expect(() => composeReport(snap.job, { ...snap.d, valuation: tamperedValuation })).toThrow(
      /估值复算结果不一致/,
    );
  });

  it("builds quarterlyResults table and trend chart cleanly", () => {
    const [tables, trend] = quarterlyResults(
      {
        currency: "USD",
        quarters: [
          { year: "2025-03-31", revenue: 100, gross_profit: 60, net_income: 20, eps: 1.0 },
          { year: "2025-06-30", revenue: 110, gross_profit: 68, net_income: 24, eps: 1.2 },
          { year: "2025-09-30", revenue: 120, gross_profit: 75, net_income: 28, eps: 1.4 },
          { year: "2025-12-31", revenue: 132, gross_profit: 84, net_income: 32, eps: 1.6 },
        ],
      },
      "2026-01-15",
    );
    expect(tables).toHaveLength(1);
    expect(tables[0]!.slot).toBe("quarterly_results");
    expect(trend?.labels).toEqual(["2025-03", "2025-06", "2025-09", "2025-12"]);
  });
});

describe("Offline Replay CLI", () => {
  it("parses args and replays all 4 golden pipeline snapshots with exact valuation match", async () => {
    const args = parseReplayArgs(["fixtures/golden/pipeline_oracle.json", "--from", "valuation"]);
    const results = await runReplay(args);
    expect(results).toHaveLength(4);
    for (const r of results) {
      expect(r.valuationMatch).toBe(true);
      expect(r.report?.schemaVersion).toBe(2);
      expect((r.sectionCount ?? 0) >= 10).toBe(true);
    }

    const single = await runReplay(
      parseReplayArgs([
        "fixtures/golden/pipeline_oracle.json",
        "--snapshot",
        "product_cycle_dcf",
        "--export",
        "md",
      ]),
    );
    expect(single).toHaveLength(1);
    expect(single[0]!.symbol).toBe("MU");
    expect((single[0]!.exportedBytes ?? 0) > 1000).toBe(true);
  });
});
