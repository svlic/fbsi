import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getPendingResponseIds,
  hasLegacyCycle,
  hasLegacyNews,
  inspectLegacyJob,
  isLegacyV1Report,
  migrateJob,
  migrateReport,
  openSqliteStore,
  SqliteStore,
} from "../src/adapters/storage/index.js";
import { DEFAULT_SEARCH_BUDGETS } from "../src/shared/constants.js";
import {
  type JobRecord,
  JobRecordSchema,
  type ReportDoc,
  ReportDocSchema,
  SettingsSchema,
} from "../src/shared/contracts.js";

const LEGACY_FIXTURE_DB = path.resolve(
  import.meta.dirname,
  "../fixtures/golden/legacy_research.db",
);

const tempDirs: string[] = [];

function makeTempDir(prefix = "fbsi-storage-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SQLite Storage Adapter — legacy_research.db compatibility & migrations", () => {
  it("opens a copy of legacy_research.db, enforces 0o600 mode, and lists all 5 jobs", () => {
    const tmp = makeTempDir();
    const targetDb = path.join(tmp, "research.db");
    fs.copyFileSync(LEGACY_FIXTURE_DB, targetDb);
    fs.chmodSync(targetDb, 0o644);

    const store = openSqliteStore(tmp);
    try {
      const stat = fs.statSync(targetDb);
      expect(stat.mode & 0o777).toBe(0o600);

      const list = store.listJobs();
      expect(list).toHaveLength(5);
      expect(list.map((j) => j.id)).toEqual([
        "modern_v2_completed",
        "partial_with_prev_and_response_id",
        "legacy_cycle_non_outlook",
        "legacy_v1_failed_news",
        "legacy_v1_completed",
      ]);

      for (const summary of list) {
        expect(typeof summary.mock).toBe("boolean");
        expect(summary.mock).toBe(false);
        expect(summary.symbol.length).toBeGreaterThan(0);
      }

      const { config, secret } = store.loadSettings();
      expect(config).toEqual({
        base: "https://api.example.com/v1",
        model: "gpt-5.4",
        concurrency: 3,
        timeout: 300,
        retries: 1,
        background: true,
        max_depth: 1,
        search_budgets: {
          plan: 2,
          business: 3,
          product: 3,
          industry: 3,
          quality: 4,
          verify: 2,
          review: 3,
        },
        include_candles: false,
      });
      expect(secret).toBe("sk-legacy-oracle-test-key");

      const overrides = store.loadPromptOverrides();
      expect(Object.keys(overrides).sort()).toEqual(["rules.shared", "step.plan.focus"]);
      expect(overrides["step.plan.focus"]).toBe("聚焦核心盈利驱动与同业可比边界。");
      expect(overrides["rules.shared"]).toContain("优先核对原始 10-Q/10-K");
    } finally {
      store.close();
    }
  });

  it("migrates every legacy & modern job from legacy_research.db without data loss", () => {
    const tmp = makeTempDir();
    fs.copyFileSync(LEGACY_FIXTURE_DB, path.join(tmp, "research.db"));

    const store = openSqliteStore(tmp);
    try {
      // 1. Legacy v1 completed job (no headline, has news step, older config shape)
      const v1Completed = store.getJob("legacy_v1_completed");
      expect(v1Completed).not.toBeNull();
      expect(JobRecordSchema.safeParse(v1Completed).success).toBe(true);
      expect(v1Completed!.schemaVersion).toBe(2);
      expect(v1Completed!.config?.max_depth).toBe(1);
      expect(v1Completed!.config?.search_budgets).toEqual(DEFAULT_SEARCH_BUDGETS);
      expect(v1Completed!.config?.include_candles).toBe(false);
      expect(hasLegacyNews(v1Completed!)).toBe(true);
      expect(v1Completed!.steps.news?.result).toEqual({
        source: "Yahoo Finance News",
        date: "2025-02-10",
        items: [{ title: "季度财报超预期", date: "2025-02-08" }],
      });
      const v1Report = v1Completed!.steps.report?.result as unknown as ReportDoc;
      expect(ReportDocSchema.safeParse(v1Report).success).toBe(true);
      expect(v1Report.headline).toBeUndefined();
      expect(isLegacyV1Report(v1Report)).toBe(true);
      expect(v1Report.sections).toHaveLength(3);
      expect(inspectLegacyJob(v1Completed!)).toEqual({
        legacyNews: true,
        legacyCycle: false,
        legacyReport: true,
        hasPreviousReport: false,
        pendingResponseIds: [],
      });

      // 2. Legacy v1 failed job with news step
      const v1Failed = store.getJob("legacy_v1_failed_news");
      expect(v1Failed).not.toBeNull();
      expect(v1Failed!.status).toBe("Failed");
      expect(v1Failed!.error).toBe("请求超时");
      expect(v1Failed!.steps.plan?.error).toBe("请求超时");
      expect(hasLegacyNews(v1Failed!)).toBe(true);
      expect(inspectLegacyJob(v1Failed!).legacyNews).toBe(true);

      // 3. Legacy non-outlook cycle assumptions job
      const legacyCycle = store.getJob("legacy_cycle_non_outlook");
      expect(legacyCycle).not.toBeNull();
      expect(hasLegacyCycle(legacyCycle!)).toBe(true);
      expect(hasLegacyNews(legacyCycle!)).toBe(false);
      const assumptions = legacyCycle!.steps.quality?.result?.assumptions as Record<
        string,
        unknown
      >;
      const cycle = assumptions.cycle as Record<string, unknown>;
      expect(cycle.outlook).toBeUndefined();
      expect(cycle.terminal_maintenance).toBe(90);
      expect(cycle.terminal_da).toBe(70);
      expect(cycle.capital_turnover).toBe(2);
      expect(inspectLegacyJob(legacyCycle!).legacyCycle).toBe(true);

      // 4. Partial job with previous_report and pending response_id
      const partialJob = store.getJob("partial_with_prev_and_response_id");
      expect(partialJob).not.toBeNull();
      expect(partialJob!.status).toBe("Partial");
      expect(partialJob!.previous_report).toBeDefined();
      expect(partialJob!.previous_report!.references["review:1"]).toEqual({
        url: "https://ir.example.com/biox/review-prev",
        title: "旧版终审来源",
      });
      expect(partialJob!.previous_report!.result.sections.length).toBeGreaterThan(0);
      expect(partialJob!.steps.review?.units?.[0]?.response_id).toBe("resp_pending_bg_001");
      expect(getPendingResponseIds(partialJob!)).toEqual(["resp_pending_bg_001"]);
      expect(inspectLegacyJob(partialJob!)).toEqual({
        legacyNews: false,
        legacyCycle: false,
        legacyReport: false,
        hasPreviousReport: true,
        pendingResponseIds: ["resp_pending_bg_001"],
      });

      // 5. Modern v2 completed job with headline, subsections, paired table.charts
      const modernV2 = store.getJob("modern_v2_completed");
      expect(modernV2).not.toBeNull();
      const modernReport = modernV2!.steps.report?.result as unknown as ReportDoc;
      expect(modernReport.headline).toBe("高资本开支换取云高增，技术面多头但需等自由现金流拐点");
      expect(modernReport.sections.some((s) => (s.subsections?.length ?? 0) > 0)).toBe(true);
      expect(
        modernReport.sections.some((s) => s.tables.some((t) => (t.charts?.length ?? 0) > 0)),
      ).toBe(true);
      expect(inspectLegacyJob(modernV2!)).toEqual({
        legacyNews: false,
        legacyCycle: false,
        legacyReport: false,
        hasPreviousReport: false,
        pendingResponseIds: [],
      });
    } finally {
      store.close();
    }
  });

  it("migrateReport & migrateJob handle sparse legacy payloads cleanly", () => {
    const rep = migrateReport({
      title: "旧报告",
      subtitle: "2024-01-01",
      mock: 0,
      sections: [{ title: "概览", text: "正文" }],
    });
    expect(rep.schemaVersion).toBe(2);
    expect(rep.headline).toBeUndefined();
    expect(rep.mock).toBe(false);
    expect(rep.citations).toEqual({});
    expect(rep.sections[0].tables).toEqual([]);

    const job = migrateJob({
      id: "sparse-1",
      symbol: "AAPL",
      name: "Apple",
      status: "Pending",
      start: "2026-01-01T10:00:00+08:00",
      steps: {
        news: {
          title: "旧新闻步骤",
          role: "计算工具",
          actor: "tool",
          deps: ["profile"],
          status: "Completed",
          attempts: 1,
          error: null,
          result: { items: [] },
        },
      },
    });
    expect(job.schemaVersion).toBe(2);
    expect(job.market).toBeNull();
    expect(job.question).toBe("");
    expect(hasLegacyNews(job)).toBe(true);
  });
});

describe("SQLite Storage Adapter — CRUD, permissions, settings & prompt validation", () => {
  it("creates folder (0o700) and research.db (0o600) and supports full job CRUD", () => {
    const base = makeTempDir();
    const nested = path.join(base, "sub", "research-home");
    const store = SqliteStore.open(nested);

    try {
      expect(fs.statSync(nested).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(nested, "research.db")).mode & 0o777).toBe(0o600);

      const makeJob = (
        id: string,
        status: JobRecord["status"],
        start: string,
        end?: string,
      ): JobRecord => ({
        schemaVersion: 2,
        id,
        symbol: "MU",
        name: "美光科技",
        market: "NASDAQ",
        question: "测试问题",
        mock: false,
        status,
        start,
        end: end ?? null,
        steps: {},
      });

      const body = store.saveJob(makeJob("j-pending", "Pending", "2026-12-24T10:00:00+08:00"));
      expect(JSON.parse(body).id).toBe("j-pending");
      store.saveJob(makeJob("j-running", "Running", "2026-12-24T11:00:00+08:00"));
      store.saveJob(
        makeJob("j-done", "Completed", "2026-12-24T09:00:00+08:00", "2026-12-24T12:00:00+08:00"),
      );
      store.saveJob(makeJob("j-partial", "Partial", "2026-12-24T08:00:00+08:00"));

      // activeJobs only returns Pending and Running
      const activeIds = store
        .activeJobs()
        .map((j) => j.id)
        .sort();
      expect(activeIds).toEqual(["j-pending", "j-running"]);

      // listJobs orders by coalesce(end, start) DESC
      expect(store.listJobs().map((j) => j.id)).toEqual([
        "j-done",
        "j-running",
        "j-pending",
        "j-partial",
      ]);

      expect(store.getJob("j-done")?.status).toBe("Completed");
      expect(store.getJob("nonexistent")).toBeNull();

      // Reject NaN/Infinity in persisted JSON
      const badJob = makeJob("j-bad", "Pending", "2026-12-24T10:00:00+08:00");
      badJob.steps.profile = {
        title: "t",
        role: "r",
        actor: "tool",
        deps: [],
        status: "Completed",
        attempts: 1,
        result: { value: Number.NaN },
      };
      expect(() => store.saveJob(badJob)).toThrow(TypeError);

      store.deleteJob("j-running");
      expect(store.getJob("j-running")).toBeNull();
      expect(store.activeJobs().map((j) => j.id)).toEqual(["j-pending"]);
    } finally {
      store.close();
    }
  });

  it("loads settings from env fallback when empty and persists updates", () => {
    const tmp = makeTempDir();
    const prevBase = process.env.LLM_BASE;
    const prevModel = process.env.LLM_MODEL;
    const prevKey = process.env.LLM_KEY;

    process.env.LLM_BASE = "https://env.example.com/v1";
    process.env.LLM_MODEL = "  gpt-5-mini  ";
    process.env.LLM_KEY = "  sk-env-secret  ";

    const store = openSqliteStore(tmp);
    try {
      const fromEnv = store.loadSettings();
      expect(fromEnv.config.base).toBe("https://env.example.com/v1");
      expect(fromEnv.config.model).toBe("gpt-5-mini");
      expect(fromEnv.secret).toBe("sk-env-secret");

      const updated = SettingsSchema.parse({
        base: "https://saved.example.com/v1",
        model: "gpt-5.4",
        concurrency: 4,
        timeout: 180,
        retries: 2,
        background: true,
        max_depth: 2,
        search_budgets: { ...DEFAULT_SEARCH_BUDGETS, quality: 5 },
        include_candles: true,
      });
      store.saveSettings(updated, "sk-saved-secret");

      const loaded = store.loadSettings();
      expect(loaded.config).toEqual(updated);
      expect(loaded.secret).toBe("sk-saved-secret");
    } finally {
      store.close();
      if (prevBase === undefined) delete process.env.LLM_BASE;
      else process.env.LLM_BASE = prevBase;
      if (prevModel === undefined) delete process.env.LLM_MODEL;
      else process.env.LLM_MODEL = prevModel;
      if (prevKey === undefined) delete process.env.LLM_KEY;
      else process.env.LLM_KEY = prevKey;
    }
  });

  it("validates, persists, and resets prompt overrides", () => {
    const tmp = makeTempDir();
    const store = openSqliteStore(tmp, undefined, {
      defaultPrompts: {
        "rules.shared": "默认规则文本",
      },
    });

    try {
      expect(store.loadPromptOverrides()).toEqual({});

      // Valid save + trimming + emoji (valid surrogate pair) allowed
      const saved = store.savePromptOverrides({
        "rules.shared": "  自定义共享规则 ✅  ",
        "step.plan.focus": "聚焦核心指标",
      });
      expect(saved).toEqual({
        "rules.shared": "自定义共享规则 ✅",
        "step.plan.focus": "聚焦核心指标",
      });

      // Unknown key rejected
      expect(() => store.savePromptOverrides({ "unknown.key": "abc" })).toThrow(
        "未知 Prompt 配置项",
      );

      // Exceeding 4000 chars rejected
      expect(() => store.savePromptOverrides({ "rules.shared": "a".repeat(4001) })).toThrow(
        "超过 4000 字上限",
      );

      // Lone UTF-16 surrogate rejected
      expect(() => store.savePromptOverrides({ "rules.shared": "bad \uD800 surrogate" })).toThrow(
        "内容无效",
      );

      // Blank value resets that specific key to default without touching others
      const afterBlank = store.savePromptOverrides({ "rules.shared": "   " });
      expect(afterBlank).toEqual({ "step.plan.focus": "聚焦核心指标" });

      // Value identical to defaultPrompts[key] is also treated as reset
      store.savePromptOverrides({ "rules.shared": "临时规则" });
      expect(store.loadPromptOverrides()["rules.shared"]).toBe("临时规则");
      expect(store.savePromptOverrides({ "rules.shared": "默认规则文本" })).toEqual({
        "step.plan.focus": "聚焦核心指标",
      });

      // resetPrompts(key) and resetPrompts()
      store.savePromptOverrides({ "rules.format": "格式规则" });
      expect(store.resetPrompts("step.plan.focus")).toEqual({ "rules.format": "格式规则" });
      expect(store.resetPrompts()).toEqual({});
    } finally {
      store.close();
    }
  });

  it("manages prompt strategies (create, clone, switch, update, reset, delete) and isolates overrides per strategy", () => {
    const tmp = makeTempDir();
    const store = openSqliteStore(tmp, undefined, {
      defaultPrompts: {
        "rules.shared": "默认规则",
        "step.product.focus": "默认产品重点",
      },
    });

    try {
      // Built-in default strategy seeded and active
      const initialList = store.listPromptStrategies();
      expect(initialList).toHaveLength(1);
      expect(initialList[0]?.id).toBe("default");
      expect(initialList[0]?.builtin).toBe(true);
      expect(store.getActivePromptStrategyId()).toBe("default");

      // Customize default strategy (including previously missing keys like step.product.focus & method.forward_pe)
      store.savePromptOverrides({
        "rules.shared": "默认策略共享规则",
        "step.product.focus": "默认策略产品重点",
        "method.forward_pe": "默认远期PE口径",
      });

      // Create a custom strategy from scratch (not activated)
      const valueStrategy = store.createPromptStrategy({
        name: "深度价值策略",
        description: "偏重现金流与安全边际",
        overrides: { "rules.shared": "价值投资共享规范" },
      });
      expect(valueStrategy.builtin).toBe(false);
      expect(valueStrategy.overrides).toEqual({ "rules.shared": "价值投资共享规范" });
      expect(store.getActivePromptStrategyId()).toBe("default");

      // Duplicate name rejected (case-insensitive)
      expect(() => store.createPromptStrategy({ name: "  深度价值策略 " })).toThrow("已存在");

      // Clone from default strategy and activate immediately
      const cloned = store.createPromptStrategy({
        name: "成长动量策略",
        cloneFrom: "default",
        overrides: { "step.verify.focus": "核验核心增长指标" },
        activate: true,
      });
      expect(store.getActivePromptStrategyId()).toBe(cloned.id);
      expect(cloned.overrides).toEqual({
        "rules.shared": "默认策略共享规则",
        "step.product.focus": "默认策略产品重点",
        "method.forward_pe": "默认远期PE口径",
        "step.verify.focus": "核验核心增长指标",
      });

      // Active-strategy helpers now operate on `cloned`, leaving `default` and `valueStrategy` untouched
      store.savePromptOverrides({ "rules.shared": "成长策略专属规则" });
      expect(store.loadPromptOverrides()["rules.shared"]).toBe("成长策略专属规则");
      expect(store.getPromptStrategy("default")?.overrides["rules.shared"]).toBe(
        "默认策略共享规则",
      );
      expect(store.getPromptStrategy(valueStrategy.id)?.overrides["rules.shared"]).toBe(
        "价值投资共享规范",
      );

      // Update metadata and reset a single prompt key on a specific strategy
      const renamed = store.updatePromptStrategy(valueStrategy.id, {
        name: "保守价值策略",
        description: "强调自由现金流与下行保护",
      });
      expect(renamed.name).toBe("保守价值策略");
      expect(renamed.description).toBe("强调自由现金流与下行保护");

      const afterResetOne = store.resetPromptStrategyPrompts(cloned.id, "step.verify.focus");
      expect(afterResetOne.overrides["step.verify.focus"]).toBeUndefined();
      expect(afterResetOne.overrides["rules.shared"]).toBe("成长策略专属规则");

      const afterResetAll = store.resetPromptStrategyPrompts(cloned.id);
      expect(afterResetAll.overrides).toEqual({});

      // Built-in default strategy cannot be deleted
      expect(() => store.deletePromptStrategy("default")).toThrow("不可删除");

      // Deleting the active custom strategy automatically falls back to default
      const delRes = store.deletePromptStrategy(cloned.id);
      expect(delRes.activeStrategyId).toBe("default");
      expect(store.getActivePromptStrategyId()).toBe("default");
      expect(store.listPromptStrategies().map((s) => s.id)).toEqual(["default", valueStrategy.id]);

      // Switch active strategy explicitly
      store.setActivePromptStrategy(valueStrategy.id);
      expect(store.getActivePromptStrategyId()).toBe(valueStrategy.id);
      expect(store.loadPromptOverrides()).toEqual({ "rules.shared": "价值投资共享规范" });
    } finally {
      store.close();
    }
  });

  it("migrates legacy prompts table rows into the built-in default strategy on legacy_research.db", () => {
    const tmp = makeTempDir();
    fs.copyFileSync(LEGACY_FIXTURE_DB, path.join(tmp, "research.db"));

    const store = openSqliteStore(tmp);
    try {
      const strategies = store.listPromptStrategies();
      expect(strategies).toHaveLength(1);
      expect(strategies[0]?.id).toBe("default");
      expect(strategies[0]?.builtin).toBe(true);
      expect(store.getActivePromptStrategyId()).toBe("default");
      expect(Object.keys(strategies[0]!.overrides).sort()).toEqual([
        "rules.shared",
        "step.plan.focus",
      ]);
    } finally {
      store.close();
    }
  });

  it("seeds built-in Quality Compounder and Value Reversion presets idempotently and restores preset baselines on reset", async () => {
    const {
      BUILTIN_STRATEGY_PRESETS,
      DEFAULT_PROMPTS,
      QUALITY_COMPOUNDER_STRATEGY_ID,
      VALUE_REVERSION_STRATEGY_ID,
    } = await import("../src/steps/index.js");

    const tmp = makeTempDir();
    fs.copyFileSync(LEGACY_FIXTURE_DB, path.join(tmp, "research.db"));

    const store = openSqliteStore(tmp, undefined, {
      defaultPrompts: DEFAULT_PROMPTS,
      builtinStrategies: BUILTIN_STRATEGY_PRESETS,
    });
    try {
      const strategies = store.listPromptStrategies();
      expect(strategies.map((s) => s.id)).toEqual([
        "default",
        QUALITY_COMPOUNDER_STRATEGY_ID,
        VALUE_REVERSION_STRATEGY_ID,
      ]);
      expect(strategies.every((s) => s.builtin)).toBe(true);
      expect(store.getActivePromptStrategyId()).toBe("default");
      // Legacy prompt overrides on default preserved
      expect(strategies[0]!.overrides["step.plan.focus"]).toBe("聚焦核心盈利驱动与同业可比边界。");

      const qc = store.getPromptStrategy(QUALITY_COMPOUNDER_STRATEGY_ID)!;
      const vr = store.getPromptStrategy(VALUE_REVERSION_STRATEGY_ID)!;
      expect(qc.name).toBe("Quality Compounder 复利策略");
      expect(vr.name).toBe("价值回归策略");
      expect(qc.overrides["rules.shared"]).toContain("Quality Compounder");
      expect(vr.overrides["rules.shared"]).toContain("价值回归");

      // Built-in presets cannot be deleted
      expect(() => store.deletePromptStrategy(QUALITY_COMPOUNDER_STRATEGY_ID)).toThrow("不可删除");
      expect(() => store.deletePromptStrategy(VALUE_REVERSION_STRATEGY_ID)).toThrow("不可删除");

      // Tweaking a preset prompt and resetting restores the preset's own prompt (not empty)
      const originalQcShared = qc.overrides["rules.shared"]!;
      store.updatePromptStrategy(QUALITY_COMPOUNDER_STRATEGY_ID, {
        overrides: { "rules.shared": "微调后的复利共享规则" },
      });
      expect(
        store.getPromptStrategy(QUALITY_COMPOUNDER_STRATEGY_ID)!.overrides["rules.shared"],
      ).toBe("微调后的复利共享规则");

      // Blank string restores preset baseline
      store.updatePromptStrategy(QUALITY_COMPOUNDER_STRATEGY_ID, {
        overrides: { "rules.shared": "   " },
      });
      expect(
        store.getPromptStrategy(QUALITY_COMPOUNDER_STRATEGY_ID)!.overrides["rules.shared"],
      ).toBe(originalQcShared);

      // Explicit resetPromptStrategyPrompts restores full preset baseline
      store.updatePromptStrategy(QUALITY_COMPOUNDER_STRATEGY_ID, {
        overrides: { "step.plan.focus": "临时调整规划重点" },
      });
      const resetQc = store.resetPromptStrategyPrompts(QUALITY_COMPOUNDER_STRATEGY_ID);
      expect(resetQc.overrides["step.plan.focus"]).toBe(qc.overrides["step.plan.focus"]);
      expect(resetQc.overrides["rules.shared"]).toBe(originalQcShared);
    } finally {
      store.close();
    }
  });
});
