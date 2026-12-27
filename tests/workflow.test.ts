/**
 * Comprehensive tests for vertical step slices, prompt registry, context assembly,
 * single-step runner (including budget enforcement fix & trace capture),
 * 12-node DAG executor, ReportDoc v2 compiler (verified against all 4
 * golden oracle pipeline snapshots), and offline Replay CLI.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseReplayArgs, runReplay } from "../src/cli/replay.js";
import {
  analyzeStep,
  ancestors,
  calculateValuationFromDeps,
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
  methodOptions,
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
  it("preserves all 24 golden PROMPT_SPECS keys and adds method.forward_pe & method.forward_ev_sales (total 26)", () => {
    expect(PROMPT_SPECS).toHaveLength(26);
    const actualByKey = new Map(PROMPT_SPECS.map((s) => [s.key, s]));
    for (const golden of PROMPTS_GOLDEN.PROMPT_SPECS) {
      const actual = actualByKey.get(golden.key);
      expect(actual, `missing key ${golden.key}`).toBeDefined();
      expect(actual!.group).toBe(golden.group);
      expect(actual!.label).toBe(golden.label);
    }
    expect(actualByKey.get("step.review.strategy")?.default).toContain("每格不超过100字");
    expect(actualByKey.get("method.forward_pe")?.group).toBe("估值方法");
    expect(actualByKey.get("method.forward_ev_sales")?.group).toBe("估值方法");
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
        methodOptions: step === "industry" ? ["forward_pe", "dcf", "none"] : undefined,
      });
      expect(schemaName).toBe(`fbsi_${step}_output`);
      expect(jsonSchema.$schema).toBeUndefined();
      expect(jsonSchema.type).toBe("object");
      expect(jsonSchema.additionalProperties).toBe(false);
      expect(Array.isArray(jsonSchema.required)).toBe(true);
    }
  });

  it("enforces method_rationale <= 600 chars for thorough justification and non-contradictory brief mode", () => {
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

    // >600 chars rejected
    const longRationale = `${"选法论证说明".repeat(110)}[industry:1]`;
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
    ).toThrow(/600字内/);

    // Thorough multi-point rationale (<=600 chars) accepted
    const ok = validateStepOutput(
      "industry",
      JSON.stringify({
        competition: "竞争壁垒强 [industry:1]",
        method: "dcf",
        method_rationale:
          "综合券商方法评估与同业行业惯例，盈利稳定且现金流清晰，采用五年DCF。[industry:1]",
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
  it("enforces per-step search budget on split", async () => {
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

describe("ReportDoc v2 compiler verified against golden oracle pipeline snapshots", () => {
  it.each(PIPELINE_ORACLE.snapshots)(
    "matches golden oracle report structure for snapshot '$id'",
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

describe("Broker & Peer-Aligned Valuation Selection Workflow", () => {
  it("exposes consensus to industry, schedules dedicated valuation methodology search, validates forward_pe assumptions, and renders method_benchmark in report", async () => {
    const steps = createInitialSteps();
    expect(steps.industry!.deps).toContain("consensus");

    const data = {
      profile: {
        name: "Intel Corporation",
        industry: "Semiconductors",
        peers: ["AMD", "TXN", "TSM", "QCOM"],
        source: "Yahoo",
        date: "2026-12-25",
      },
      financials: {
        rows: [BASE_ROW],
        currency: "USD",
        date: "2025-12-31",
        source: "Yahoo",
      },
      prices: {
        price: 57.07,
        currency: "USD",
        date: "2026-12-24",
        source: "Yahoo",
        history: [["2026-12-24", 57.07]] as [string, number][],
      },
      consensus: {
        source: "Yahoo",
        date: "2026-12-25",
        平均目标价: 86.81,
        报价币种: "USD",
        "远期 EPS": 1.79,
        estimates: [
          { year: 2027, currency: "USD", basis: "non-GAAP", eps: 1.794, revenue: 69212.08 },
        ],
      },
      peers: {
        source: "Yahoo",
        date: "2026-12-25",
        multiples: {
          AMD: { date: "2026-12-25", forward_pe: 27.33, ev_sales: 17.22 },
          TXN: { date: "2026-12-25", forward_pe: 28.5, ev_sales: 10.5 },
        },
      },
      plan: {
        plan: "研究计划 [plan:1]",
        topics: [],
        comparables: { AMD: "CPU同业 [plan:1]", TXN: "IDM同业 [plan:1]" },
      },
    };

    const opts = methodOptions(data);
    expect(opts.forward_pe).toBe("远期市盈率");
    expect(opts.forward_ev_sales).toBe("远期 EV/销售额");
    expect(opts.dcf).toBe("五年 DCF");

    // Verify industry step schedules dedicated broker/peer methodology search
    const { clock } = createFakeClock();
    const job: JobRecord = {
      schemaVersion: 2,
      id: "ind_method_search",
      symbol: "INTC",
      name: "Intel",
      market: "NASDAQ",
      question: "",
      mock: false,
      status: "Running",
      start: "2026-12-25T10:00:00+08:00",
      config: DEFAULT_CFG,
      steps: createInitialSteps(),
    };
    const seenSearchPrompts: string[] = [];
    const llm: LlmPort = {
      async respond(req): Promise<LlmResponse> {
        if (req.search) {
          seenSearchPrompts.push(String(req.context.follow_up ?? "primary"));
          return {
            text: "摩根士丹利采用FY27E 38x PE，摩根大通采用25x PE，行业IDM普遍用远期PE",
            calls: [{ status: "completed", type: "search" }],
            links: { "https://example.org/broker": "券商研报汇总" },
          };
        }
        return {
          text: JSON.stringify({
            industry: "服务器需求回暖 [industry:1]",
            competition: "面临AMD竞争 [industry:1]",
            roadmap: [
              [
                "服务器CPU",
                "Turin(Zen5) -> Venice(Zen6, 2nm) [industry:1]",
                "能效与核心密度领先同期竞品 [industry:1]",
                "2026H2-2027放量支撑份额提升",
              ],
            ],
            comparison: [["AMD", "数据中心高增 [industry:1]", "含GPU差异"]],
            balance: [],
            capacity: [],
            method_benchmark: [
              ["摩根士丹利", "FY27E 38x PE [industry:1]", "反映复苏但倍数偏高", "借鉴远期PE框架"],
              ["行业同业(IDM/CPU)", "远期PE与EV/Sales [peers]", "适配重资本转型期", "作为基准锚点"],
            ],
            findings: [],
            method: "forward_pe",
            method_rationale:
              "综合摩根士丹利、摩根大通等券商均采用远期PE并结合半导体同业AMD/TXN普遍以远期PE定价，因公司处于转型期滚动利润失真，选用forward_pe优于静态DCF。[industry:1][peers]",
          }),
          calls: [],
          links: {},
        };
      },
    };
    const indRes = await analyzeStep("industry", job, data, "k", { llm, clock }, () => {});
    expect(indRes.method).toBe("forward_pe");
    expect(
      seenSearchPrompts.some((s) => s.includes("署名券商") && s.includes("常用主流估值方法")),
    ).toBe(true);
    expect(seenSearchPrompts.some((s) => s.includes("产品路线图") && s.includes("≥15%"))).toBe(
      true,
    );

    // Verify quality step validates ForwardMultipleAssumptionsSchema
    const qualData = { ...data, industry: indRes };
    expect(() =>
      validateStepOutput(
        "quality",
        JSON.stringify({
          forecast: "按FY27E校准 [quality:1]",
          method: "forward_pe",
          assumptions: {
            metric_year: 2027,
            forward_metric: 1.794,
            multiple: 25,
            bear_multiple: 30, // invalid: bear > base
            bull_multiple: 35,
            basis: "依据 [quality:1]",
          },
        }),
        qualData,
        { "quality:1": { title: "10-Q" } },
        { forecast: SCOPES.quality.forecast! },
      ),
    ).toThrow(/悲观倍数 < 基准倍数 < 乐观倍数/);

    const validQual = validateStepOutput(
      "quality",
      JSON.stringify({
        forecast: "按FY27E EPS与同业/券商远期PE校准 [quality:1]",
        method: "forward_pe",
        assumptions: {
          metric_year: 2027,
          forward_metric: 1.794,
          multiple: 30,
          bear_multiple: 24,
          bull_multiple: 38,
          basis: "参照券商与同业远期市盈率中位数校准 [quality:1][peers]",
        },
      }),
      qualData,
      { "quality:1": { title: "10-Q" } },
      { forecast: SCOPES.quality.forecast! },
    );
    expect(validQual.method).toBe("forward_pe");
    expect((validQual.assumptions as { multiple: number }).multiple).toBe(30);

    // Verify full workflow report renders method_benchmark + forward_valuation + forward_scenarios
    const market = createFakeMarket({
      fetchConsensus: async () => data.consensus,
      fetchPeers: async () => data.peers,
    });
    const fwdJob: JobRecord = {
      schemaVersion: 2,
      id: "fwd_e2e",
      symbol: "INTC",
      name: "Intel",
      market: "NASDAQ",
      question: "",
      mock: false,
      status: "Pending",
      start: "2026-12-25T10:00:00+08:00",
      config: DEFAULT_CFG,
      steps: createInitialSteps(),
    };
    const e2eLlm: LlmPort = {
      async respond(req): Promise<LlmResponse> {
        if (req.search) {
          return {
            text: "公开研报与披露证据",
            calls: [{ status: "completed", type: "search" }],
            links: { "https://example.org/doc": "研报与公告" },
          };
        }
        const stepKey = (Object.keys(SCOPES) as StepKey[]).find(
          (k) => req.schemaName === `fbsi_${k}_output`,
        )!;
        const props = (req.jsonSchema?.properties ?? {}) as Record<string, unknown>;
        const requestedFields: Record<string, string | string[]> = {};
        for (const k of Object.keys(SCOPES[stepKey])) {
          if (k in props) requestedFields[k] = SCOPES[stepKey][k]!;
        }
        const payload = buildValidStepPayload(stepKey, requestedFields);
        if (stepKey === "industry") {
          payload.method = "forward_pe";
          payload.method_benchmark = [
            ["摩根士丹利", "FY27E 38x PE [industry:1]", "反映复苏周期", "采纳远期PE"],
            ["同业基准", "27-29x 远期PE [peers]", "行业通用估值范式", "作为中枢锚"],
          ];
          payload.method_rationale = "综合券商与同业常用估值方法，选用远期PE。[industry:1]";
        }
        if (stepKey === "quality") {
          payload.method = "forward_pe";
          payload.assumptions = {
            metric_year: 2027,
            forward_metric: 1.794,
            multiple: 30,
            bear_multiple: 24,
            bull_multiple: 38,
            basis: "参照券商与同业远期PE [quality:1]",
          };
        }
        return { text: JSON.stringify(payload), calls: [], links: {} };
      },
    };
    await runWorkflow(fwdJob, "key", { market, llm: e2eLlm, clock }, () => {});
    expect(fwdJob.status).toBe("Completed");
    const report = fwdJob.steps.report!.result as unknown as ReportDoc;
    const valSec = report.sections.find((s) => s.kicker?.includes("估值分析"));
    expect(valSec).toBeDefined();
    expect(valSec!.tables.some((t) => t.title.includes("估值方法论证"))).toBe(true);
    expect(valSec!.tables.some((t) => t.slot === "forward_valuation")).toBe(true);
    expect(valSec!.tables.some((t) => t.slot === "forward_scenarios")).toBe(true);
    expect(valSec!.tables.some((t) => t.slot === "forward_sensitivity")).toBe(true);
  });

  it("reconciles quarterly GAAP operating_income vs vendor EBIT, strips duplicate cited lead sentences, deduplicates canonical URLs, and surfaces early-close notes", () => {
    const [qTables] = quarterlyResults(
      {
        currency: "USD",
        quarters: [
          {
            year: "2025-09-30",
            revenue: 9246,
            gross_profit: 4780,
            operating_income: 1270,
            ebit: 1352,
            net_income: 1243,
          },
          {
            year: "2026-06-30",
            revenue: 11536,
            gross_profit: 6203,
            operating_income: 1990,
            ebit: 2588,
            net_income: 2297,
          },
          {
            year: "2026-09-30",
            revenue: 13377,
            gross_profit: 7210,
            operating_income: 2832,
            ebit: 1930,
            net_income: 2428,
          },
        ],
      },
      "2026-12-24",
    );
    expect(qTables).toHaveLength(1);
    const qTable = qTables[0]!;
    expect(
      qTable.rows.some(
        (r) => r[0] === "营业利润（GAAP）" && r[1] === "2,832.00" && r[3] === "+42.3%",
      ),
    ).toBe(true);
    expect(
      qTable.rows.some(
        (r) => r[0] === "EBIT（数据商口径）" && r[1] === "1,930.00" && r[3] === "-25.4%",
      ),
    ).toBe(true);
    expect(qTable.note).toContain("902.00");

    // Plan accepts expanded 6-peer grouped comparables beyond profile.peers
    const planOut = validateStepOutput(
      "plan",
      JSON.stringify({
        plan: "数据中心增长验证。[plan:1]",
        topics: [["需求验证", "business", "大客户交付？", "Instinct收入", "高增 [plan:1]"]],
        comparables: [
          ["NVDA", "平台龙头 [plan:1]"],
          ["AVGO", "定制芯片 [plan:1]"],
          ["MRVL", "定制ASIC [plan:1]"],
          ["INTC", "x86服务器 [plan:1]"],
          ["ARM", "CPU架构 [plan:1]"],
          ["QCOM", "综合设计 [plan:1]"],
        ],
      }),
      { profile: { peers: ["NVDA", "INTC", "AVGO"], source: "Yahoo", date: "2026-12-25" } },
      { "plan:1": { title: "10-Q" } },
      SCOPES.plan,
    );
    expect(Object.keys(planOut.comparables as Record<string, string>)).toHaveLength(6);

    // Report deduplicates cited lead sentences and canonicalizes duplicate citation URLs (#page / utm_source)
    const steps = createInitialSteps();
    steps.plan!.rounds = [
      {
        topic: "t",
        calls: [],
        citations: {
          "plan:1": { url: "https://ir.amd.com/q3-2026.pdf#page=1", title: "AMD Q3 PR" },
        },
      },
    ];
    steps.business!.rounds = [
      {
        topic: "b",
        calls: [],
        citations: {
          "business:1": {
            url: "https://ir.amd.com/q3-2026.pdf?utm_source=x#page=3",
            title: "AMD Q3 PR p3",
          },
        },
      },
    ];
    steps.quality!.rounds = [
      {
        topic: "q",
        calls: [],
        citations: { "quality:1": { url: "https://sec.gov/10q.htm", title: "10-Q" } },
      },
    ];
    steps.review!.rounds = [
      {
        topic: "r",
        calls: [],
        citations: { "review:1": { url: "https://sec.gov/10q.htm/", title: "10-Q trailing" } },
      },
    ];
    const fin = {
      currency: "USD",
      date: "2025-12-31",
      source: "Yahoo",
      rows: [BASE_ROW],
      quarters: [],
    };
    const prices = {
      price: 481.1,
      currency: "USD",
      date: "2026-12-24",
      source: "Yahoo",
      history: [["2026-12-24", 481.1]] as [string, number][],
      technicals: [
        ["指标", "数值", "交易日或比较基准"],
        ["当日成交量（股，提前收盘半日市）", "9,152,000", "0.37 倍"],
      ],
      early_close_note: "2026-12-24 为平安夜美东 13:00 提前收盘，不可直接判定缩量。",
    };
    const d: Record<string, unknown> = {
      profile: { name: "AMD", industry: "Semiconductors", source: "Yahoo", date: "2026-12-25" },
      financials: fin,
      prices,
      peers: { source: "Yahoo", date: "2026-12-25", multiples: {} },
      consensus: {
        source: "Yahoo",
        date: "2026-12-25",
        平均目标价: 643.33,
        "远期 EPS": 17.61,
        estimates: [{ year: 2027, currency: "USD", basis: "non-GAAP", eps: 17.65, revenue: 96002 }],
      },
      plan: { plan: "计划。[plan:1]", topics: [] },
      business: {
        company:
          "AMD的利润增长主要由数据中心驱动。[business:1]\n公司以外包制造为主，聚焦AI与服务器。[business:1]",
        segments: [],
        customers: [["OpenAI", "规划6GW", "首批验收待核 [business:1]", "附条件权证摊薄"]],
        findings: [],
        events: "交付爬坡。[plan:1]",
      },
      industry: {
        industry: "空间广阔。[plan:1]",
        competition: "生态迁移壁垒。[plan:1]",
        method: "none",
      },
      quality: {
        quality: "现金流受备货影响。[quality:1]",
        reconciliation: [["EBIT与营业利润", "2,832", "非经营项 -902 [quality:1]", "1,930"]],
        drivers: [],
        cycles: [],
        findings: [],
        forecast: "暂不估值。[quality:1]",
        method: "none",
      },
      review: {
        abstract: "AI放量待完整交易日复核。[review:1]\n预期差集中在估值倍数而非盈利。[review:1]",
        risk: "宏观与出口限制。[review:1]",
        gap: "倍数分歧占主导。[review:1]",
        brokers: [],
        technicals: "节前提前收盘待复核。[prices]",
        pricing: "关注倍数压缩。[valuation]",
        judgement: "综合判断。[review:1]",
        checkpoints: [
          ["指标A", "基准 [review:1]", "阈值", "动作"],
          ["指标B", "基准 [review:1]", "阈值", "动作"],
        ],
        strategy: [
          ["短线右侧", "突破确认 [prices]", "轻仓", "止损"],
          ["长期左侧", "回踩买点 [valuation]", "分批", "退出"],
          ["观望", "待复核 [prices]", "空仓", "取消"],
        ],
        calendar: [
          ["Q+1", "财报 [review:1]", "阈值", "动作"],
          ["Q+2", "量产 [review:1]", "阈值", "动作"],
          ["Q+3", "验收 [review:1]", "阈值", "动作"],
          ["Q+4", "指引 [review:1]", "阈值", "动作"],
        ],
      },
    };
    d.valuation = calculateValuationFromDeps(d);
    const job: JobRecord = {
      schemaVersion: 2,
      id: "amd-opt-test",
      symbol: "AMD",
      name: "AMD",
      market: "NASDAQ",
      question: "",
      mock: false,
      status: "Completed",
      start: "2026-12-25T00:00:00+08:00",
      steps,
    };
    const doc = composeReport(job, d);

    // 1. Lead sentence with trailing citation is NOT duplicated in body
    const bizSec = doc.sections.find((s) => s.title === "AMD的利润增长主要由数据中心驱动");
    expect(bizSec).toBeDefined();
    expect(bizSec!.text).not.toContain("AMD的利润增长主要由数据中心驱动。");
    expect(bizSec!.tables.some((t) => t.title === "核心客户订单与回款跟踪")).toBe(true);

    // 2. Reconciliation table rendered in financial quality section
    const qualSec = doc.sections.find((s) => s.kicker?.includes("盈利质量"));
    expect(qualSec?.tables.some((t) => t.title === "会计口径、股本与收入桥调节表")).toBe(true);

    // 3. Consensus per-year estimate rendered in snapshot table
    const gapSec = doc.sections.find((s) => s.kicker?.includes("市场预期"));
    const snap = gapSec?.tables.find((t) => t.slot === "snapshot");
    expect(snap?.rows.some((r) => r[0] === "FY2027 年度一致预期" && r[1].includes("17.65"))).toBe(
      true,
    );

    // 4. Early-close note surfaced on technicals section & table
    const techSec = doc.sections.find((s) => s.kicker?.includes("量价验证"));
    expect(techSec?.text).toContain("提前收盘");
    expect(techSec?.tables.find((t) => t.slot === "technicals")?.note).toContain("提前收盘");

    // 5. Duplicate canonical URLs (#page / utm_source / trailing slash) merged to 2 web sources
    const sourcesSec = doc.sections.find((s) => s.kind === "sources");
    const webSourceLines = sourcesSec!.text.split("\n").filter((l) => l.includes("https://"));
    expect(webSourceLines).toHaveLength(2);
  });

  it("deduplicates SEC accession mirrors, strips utm/edition display URLs, collapses [n][n], strips abstract/technicals duplicate leads, and renders roadmap exhibit", () => {
    const steps: JobRecord["steps"] = {
      business: {
        title: "商业模式",
        role: "业务分析师",
        actor: "fundamental",
        deps: [],
        attempts: 1,
        status: "Completed",
        rounds: [
          {
            topic: "Q3 10-Q",
            calls: [{ status: "completed", type: "search" }],
            citations: {
              "business:1": {
                url: "https://ir.amd.com/financial-information/sec-filings/content/0000002488-26-000191/amd-20260926.pdf#page=18",
                title: "AMD Q3 10-Q PDF",
              },
              "business:2": {
                url: "https://www.sec.gov/Archives/edgar/data/2488/000000248826000191/amd-20260926.htm",
                title: "AMD Q3 10-Q SEC",
              },
              "business:3": {
                url: "https://ir.amd.com/news-events/press-releases/detail/1303/amd-q3?edition=20261103&utm_source=openai",
                title: "AMD Q3 Press Release",
              },
              "business:4": {
                url: "https://ir.amd.com/news-events/press-releases/detail/1303/amd-q3",
                title: "AMD Q3 Press Release Clean",
              },
            },
          },
        ],
      },
      industry: {
        title: "供需竞争",
        role: "行业分析师",
        actor: "fundamental",
        deps: [],
        attempts: 1,
        status: "Completed",
        rounds: [
          {
            topic: "Roadmap",
            calls: [{ status: "completed", type: "search" }],
            citations: {
              "industry:1": {
                url: "https://ir.amd.com/financial-information/sec-filings/content/0000002488-26-000191/amd-20260926.htm",
                title: "AMD Q3 10-Q IR HTM",
              },
            },
          },
        ],
      },
      review: {
        title: "终审",
        role: "终审主管",
        actor: "lead",
        deps: [],
        attempts: 1,
        status: "Completed",
        rounds: [
          {
            topic: "Review",
            calls: [{ status: "completed", type: "search" }],
            citations: {
              "review:1": {
                url: "https://newsroom.amd.com/news/meta-ai?utm_source=openai",
                title: "Meta AI Update",
              },
            },
          },
        ],
      },
    };

    const d: Record<string, unknown> = {
      profile: {
        name: "AMD",
        industry: "Semiconductors",
        currency: "USD",
        date: "2026-12-25",
        source: "Yahoo Finance",
        summary: "Semiconductor designer",
        peers: ["NVDA", "INTC"],
      },
      financials: {
        currency: "USD",
        date: "2025-12-31",
        source: "Yahoo Finance",
        rows: [
          {
            year: "2025-12-31",
            revenue: 34_639,
            net_income: 4_335,
            operating_income: 3_694,
            ebit: 4_272,
            da: 3_115,
            capex: 974,
            ocf: 7_709,
            cash: 10_550,
            debt: 3_217,
            shares: 1_630,
            common_equity: 62_997,
            total_assets: 76_852,
          },
        ],
      },
      prices: {
        price: 481.1,
        currency: "USD",
        date: "2026-12-24",
        source: "Yahoo Finance",
        history: [
          ["2026-11-30", 420],
          ["2026-12-24", 481.1],
        ],
        technicals: [["指标", "数值", "与现价或历史比较"]],
      },
      peers: { source: "Yahoo Finance", date: "2026-12-24", multiples: {} },
      consensus: { source: "Yahoo Finance", date: "2026-12-24" },
      plan: { plan: "计划 [business:1]", topics: [] },
      business: {
        company:
          "数据中心和CPU双轮驱动。[business:1][business:2]\n新闻稿披露增长。[business:3][business:4]",
        segments: [],
        customers: [],
        findings: [],
        events: "事件。[business:3]",
      },
      industry: {
        industry: "行业空间。[industry:1]",
        competition: "多线竞争。[industry:1]",
        roadmap: [
          [
            "服务器CPU（EPYC）",
            "Turin(Zen5) -> Venice(Zen6, 2nm) [industry:1]",
            "能效与核心密度领先同期竞品 [industry:1]",
            "2026H2-2027放量驱动份额提升",
          ],
        ],
        comparison: [],
        balance: [],
        capacity: [],
        method_benchmark: [],
        findings: [],
        method: "none",
      },
      quality: {
        quality: "杜邦与现金流。[business:2]",
        reconciliation: [],
        drivers: [],
        cycles: [],
        findings: [],
        forecast: "暂不估值。[business:2]",
        method: "none",
      },
      review: {
        abstract: "双轮驱动待复核。[business:3]\n核心预期差在估值倍数与现金流转化。[review:1]",
        risk: "风险。[review:1]",
        gap: "预期差。[review:1]",
        brokers: [],
        technicals:
          "短期站上均线但节前量能待复核。[prices]\n待完整交易日量能确认后再评估突破有效性。[review:1]",
        pricing: "估值。[valuation]",
        judgement: "综合判断。[review:1]",
        checkpoints: [
          ["A", "B [review:1]", "C", "D"],
          ["E", "F [review:1]", "G", "H"],
        ],
        strategy: [
          ["短线", "条件 [prices]", "轻仓", "止损"],
          ["长期", "回踩 [valuation]", "分批", "退出"],
          ["观望", "待核 [prices]", "空仓", "取消"],
        ],
        calendar: [
          ["Q+1", "A [review:1]", "B", "C"],
          ["Q+2", "A [review:1]", "B", "C"],
          ["Q+3", "A [review:1]", "B", "C"],
          ["Q+4", "A [review:1]", "B", "C"],
        ],
      },
    };
    d.valuation = calculateValuationFromDeps(d);
    const job: JobRecord = {
      schemaVersion: 2,
      id: "amd-r2-test",
      symbol: "AMD",
      name: "AMD",
      market: "NASDAQ",
      question: "",
      mock: false,
      status: "Completed",
      start: "2026-12-25T00:00:00+08:00",
      steps,
    };

    const doc = composeReport(job, d);

    // 1. All 3 SEC accession mirrors merged to 1 sec.gov link; press release merged to 1; total 3 web sources; zero utm_source leaked
    const sourcesSec = doc.sections.find((s) => s.kind === "sources")!;
    const webLines = sourcesSec.text.split("\n").filter((l) => l.includes("https://"));
    expect(webLines).toHaveLength(3);
    expect(sourcesSec.text).not.toContain("utm_source");
    expect(sourcesSec.text).not.toContain("edition=");
    expect(
      webLines.some((l) => l.includes("www.sec.gov/Archives/edgar/data/2488/000000248826000191")),
    ).toBe(true);

    // 2. Adjacent duplicate numeric citations collapsed ([n][n] -> [n])
    const fullText = JSON.stringify(doc.sections);
    expect(fullText).not.toMatch(/(\[\d+\])\1/);

    // 3. Abstract & technicals duplicate leads stripped without losing unique citations
    expect(doc.headline).toBe("双轮驱动待复核");
    expect(doc.sections[0]!.text).not.toContain("双轮驱动待复核。");
    const techSec = doc.sections.find((s) => s.kicker?.includes("量价验证"))!;
    expect(techSec.title).toBe("短期站上均线但节前量能待复核");
    expect(techSec.text).not.toContain("短期站上均线但节前量能待复核。");
    expect(techSec.text).toContain("待完整交易日量能确认后再评估突破有效性");

    // 4. Roadmap table rendered in Section 04
    const indSec = doc.sections.find((s) => s.kicker?.includes("供需与竞争"))!;
    expect(indSec.tables[0]?.title).toBe("核心业务产品路线图与代际竞争力");
  });
});
