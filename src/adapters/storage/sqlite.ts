/**
 * SQLite persistence adapter using Node 22 built-in `node:sqlite` (zero native addons).
 * Persists jobs, settings, and prompt overrides with strict finite-JSON serialization.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ClockPort,
  CreatePromptStrategyInput,
  StorePort,
  UpdatePromptStrategyInput,
} from "../../ports/index.js";
import { createSystemClock, StoreError } from "../../ports/index.js";
import {
  DEFAULT_STRATEGY_DESCRIPTION,
  DEFAULT_STRATEGY_ID,
  DEFAULT_STRATEGY_NAME,
  JOB_SUMMARY_KEYS,
} from "../../shared/constants.js";
import {
  type JobRecord,
  type JobStatus,
  type JobSummary,
  type PromptStrategy,
  type Settings,
  SettingsSchema,
  StoredSettingsSchema,
} from "../../shared/contracts.js";
import { migrateJob } from "./migrations.js";

/** Complete set of configurable prompt keys (aligned with `PROMPT_SPECS` in `src/steps/registry.ts`). */
export const PROMPT_KEYS: ReadonlySet<string> = new Set([
  "rules.shared",
  "rules.search",
  "rules.format",
  "rules.length",
  "step.plan.focus",
  "step.business.focus",
  "step.product.focus",
  "step.industry.focus",
  "step.industry.extra",
  "step.quality.focus",
  "step.verify.focus",
  "step.review.focus",
  "step.review.strategy",
  "step.review.abstract",
  "step.review.risk",
  "method.cycle",
  "method.dcf",
  "method.pe",
  "method.forward_pe",
  "method.pb",
  "method.ev_ebitda",
  "method.ev_sales",
  "method.forward_ev_sales",
  "method.none",
  "method.financial",
  "method.property",
  "method.turnaround",
  "method.incomplete",
]);

export type PromptOverrideValidator = (overrides: Record<string, string>) => Record<string, string>;

export interface BuiltinStrategySeed {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly overrides: Readonly<Record<string, string>>;
}

export interface SqliteStoreOptions {
  /** Optional custom prompt override validator (e.g. from `steps/registry.ts`). */
  validateOverrides?: PromptOverrideValidator;
  /** Optional default prompt texts so values equal to default are treated as reset. */
  defaultPrompts?: Readonly<Record<string, string>>;
  /** Optional built-in preset strategies seeded alongside `default` and restored on reset. */
  builtinStrategies?: readonly BuiltinStrategySeed[];
}

interface StrategyRow {
  id: string;
  name: string;
  description: string;
  overrides: string;
  builtin: number;
  created_at: string;
  updated_at: string;
}

/**
 * Default prompt override validation rules.
 * - Rejects unknown prompt keys.
 * - Rejects non-string values or lone UTF-16 surrogates.
 * - Enforces a 4000-character limit after trimming.
 * - Blank strings (or values equal to `defaultPrompts[key]`) signal reset to default.
 */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function validatePromptOverrides(
  overrides: Record<string, string>,
  defaultPrompts?: Readonly<Record<string, string>>,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(overrides)) {
    const known =
      PROMPT_KEYS.has(key) || Boolean(defaultPrompts && Object.hasOwn(defaultPrompts, key));
    if (!known) {
      throw new StoreError("INVALID", `未知 Prompt 配置项：${key}`);
    }
    if (typeof value !== "string" || hasLoneSurrogate(value)) {
      throw new StoreError("INVALID", `Prompt 配置项 ${key} 内容无效`);
    }
    const text = value.trim();
    if (text.length > 4000) {
      throw new StoreError("INVALID", `Prompt 配置项 ${key} 超过 4000 字上限`);
    }
    if (text && (!defaultPrompts || text !== defaultPrompts[key])) {
      cleaned[key] = text;
    }
  }
  return cleaned;
}

function validateStrategyName(raw: string): string {
  if (typeof raw !== "string" || hasLoneSurrogate(raw)) {
    throw new StoreError("INVALID", "策略名称无效");
  }
  const name = raw.trim();
  if (!name) {
    throw new StoreError("INVALID", "策略名称不能为空");
  }
  if (name.length > 60) {
    throw new StoreError("INVALID", "策略名称不能超过 60 字");
  }
  return name;
}

function validateStrategyDescription(raw: string | undefined): string {
  if (raw === undefined) return "";
  if (typeof raw !== "string" || hasLoneSurrogate(raw)) {
    throw new StoreError("INVALID", "策略说明无效");
  }
  const desc = raw.trim();
  if (desc.length > 200) {
    throw new StoreError("INVALID", "策略说明不能超过 200 字");
  }
  return desc;
}

/** Strict JSON serializer rejecting NaN and Infinity. */
function stringifyStrictJson(value: unknown): string {
  return JSON.stringify(value, (_key, val) => {
    if (typeof val === "number" && !Number.isFinite(val)) {
      throw new TypeError(`Out of range float values are not JSON compliant: ${String(val)}`);
    }
    return val;
  });
}

function parseOverridesJson(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function rowToStrategy(row: StrategyRow): PromptStrategy {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? "",
    builtin: Boolean(row.builtin),
    overrides: parseOverridesJson(row.overrides),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class SqliteStore implements StorePort {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly clock: ClockPort;
  private readonly validateOverridesFn: PromptOverrideValidator;
  private readonly builtinPresets: ReadonlyMap<string, BuiltinStrategySeed>;

  constructor(
    db: DatabaseSync,
    dbPath: string,
    clock: ClockPort = createSystemClock(),
    options?: SqliteStoreOptions,
  ) {
    this.db = db;
    this.dbPath = dbPath;
    this.clock = clock;
    this.validateOverridesFn =
      options?.validateOverrides ??
      ((overrides) => validatePromptOverrides(overrides, options?.defaultPrompts));
    const presetMap = new Map<string, BuiltinStrategySeed>();
    for (const preset of options?.builtinStrategies ?? []) {
      presetMap.set(preset.id, preset);
    }
    this.builtinPresets = presetMap;
    this.ensurePromptStrategies();
  }

  static open(folder?: string, clock?: ClockPort, options?: SqliteStoreOptions): SqliteStore {
    const root =
      folder ??
      (process.env.FBSI_HOME || process.env.RESEARCH_HOME || path.join(os.homedir(), ".fbsi"));
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const dbPath = path.join(root, "research.db");
    const db = new DatabaseSync(dbPath);
    fs.chmodSync(dbPath, 0o600);
    db.exec(`
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, body TEXT);
      CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, config TEXT, secret TEXT);
      CREATE TABLE IF NOT EXISTS prompts(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS prompt_strategies(
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        overrides TEXT NOT NULL DEFAULT '{}',
        builtin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prompt_state(
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active_strategy_id TEXT NOT NULL
      );
    `);
    return new SqliteStore(db, dbPath, clock ?? createSystemClock(), options);
  }

  close(): void {
    this.db.close();
  }

  private ensurePromptStrategies(): void {
    const countRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM prompt_strategies").get() as {
      cnt: number;
    };
    const nowIso = this.clock.nowIso();

    if (countRow.cnt === 0) {
      const legacyRows = this.db.prepare("SELECT key, value FROM prompts").all() as Array<{
        key: string;
        value: string;
      }>;
      const legacyOverrides: Record<string, string> = {};
      for (const row of legacyRows) {
        if (typeof row.value === "string" && row.value.trim()) {
          legacyOverrides[row.key] = row.value.trim();
        }
      }
      const defaultPreset = this.builtinPresets.get(DEFAULT_STRATEGY_ID);
      const initialDefaultOverrides =
        Object.keys(legacyOverrides).length > 0
          ? legacyOverrides
          : { ...(defaultPreset?.overrides ?? {}) };

      this.db.exec("BEGIN");
      try {
        this.db
          .prepare(
            "INSERT INTO prompt_strategies(id, name, description, overrides, builtin, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
          )
          .run(
            DEFAULT_STRATEGY_ID,
            defaultPreset?.name ?? DEFAULT_STRATEGY_NAME,
            defaultPreset?.description ?? DEFAULT_STRATEGY_DESCRIPTION,
            stringifyStrictJson(initialDefaultOverrides),
            nowIso,
            nowIso,
          );
        this.db
          .prepare("INSERT OR REPLACE INTO prompt_state(id, active_strategy_id) VALUES (1, ?)")
          .run(DEFAULT_STRATEGY_ID);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }

    for (const preset of this.builtinPresets.values()) {
      if (preset.id === DEFAULT_STRATEGY_ID) continue;
      const exists = this.db.prepare("SELECT 1 FROM prompt_strategies WHERE id = ?").get(preset.id);
      if (!exists) {
        const cleanedOverrides = this.validateOverridesFn({ ...preset.overrides });
        this.db
          .prepare(
            "INSERT INTO prompt_strategies(id, name, description, overrides, builtin, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
          )
          .run(
            preset.id,
            preset.name,
            preset.description,
            stringifyStrictJson(cleanedOverrides),
            nowIso,
            nowIso,
          );
      }
    }

    const stateRow = this.db
      .prepare("SELECT active_strategy_id FROM prompt_state WHERE id = 1")
      .get() as { active_strategy_id: string } | undefined;
    const activeExists = stateRow
      ? Boolean(
          this.db
            .prepare("SELECT 1 FROM prompt_strategies WHERE id = ?")
            .get(stateRow.active_strategy_id),
        )
      : false;
    if (!activeExists) {
      const fallback = this.db
        .prepare(
          "SELECT id FROM prompt_strategies ORDER BY CASE WHEN id = 'default' THEN 0 WHEN builtin = 1 THEN 1 ELSE 2 END, created_at ASC, rowid ASC LIMIT 1",
        )
        .get() as { id: string };
      this.db
        .prepare("INSERT OR REPLACE INTO prompt_state(id, active_strategy_id) VALUES (1, ?)")
        .run(fallback.id);
    }
  }

  private assertUniqueStrategyName(name: string, excludeId?: string): void {
    const normalized = name.toLowerCase();
    const rows = this.db.prepare("SELECT id, name FROM prompt_strategies").all() as Array<{
      id: string;
      name: string;
    }>;
    for (const row of rows) {
      if (row.id !== excludeId && row.name.trim().toLowerCase() === normalized) {
        throw new StoreError("CONFLICT", `策略名称「${name}」已存在`);
      }
    }
  }

  // --- Jobs ---

  activeJobs(): JobRecord[] {
    const stmt = this.db.prepare(
      "SELECT body FROM jobs WHERE json_extract(body, '$.status') IN ('Pending', 'Running')",
    );
    const rows = stmt.all() as Array<{ body: string }>;
    return rows.map((row) => migrateJob(JSON.parse(row.body)));
  }

  saveJob(job: JobRecord): string {
    const body = stringifyStrictJson(job);
    const stmt = this.db.prepare("INSERT OR REPLACE INTO jobs VALUES (?, ?)");
    stmt.run(job.id, body);
    return body;
  }

  getJob(jobId: string): JobRecord | null {
    const stmt = this.db.prepare("SELECT body FROM jobs WHERE id = ?");
    const row = stmt.get(jobId) as { body: string } | undefined;
    return row ? migrateJob(JSON.parse(row.body)) : null;
  }

  listJobs(): JobSummary[] {
    const fields = JOB_SUMMARY_KEYS.map((k) => `json_extract(body, '$.${k}') AS ${k}`).join(", ");
    const stmt = this.db.prepare(
      `SELECT ${fields} FROM jobs ORDER BY coalesce(json_extract(body, '$.end'), json_extract(body, '$.start')) DESC, rowid DESC`,
    );
    const rows = stmt.all() as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const summary: JobSummary = {
        id: String(row.id ?? ""),
        symbol: String(row.symbol ?? ""),
        name: String(row.name ?? ""),
        market: row.market == null ? null : String(row.market),
        start: String(row.start ?? ""),
        end: row.end == null ? null : String(row.end),
        status: String(row.status) as JobStatus,
        mock: Boolean(row.mock),
        question: row.question == null ? null : String(row.question),
      };
      if (typeof row.strategy_id === "string" && row.strategy_id.length > 0) {
        summary.strategy_id = row.strategy_id;
      }
      if (typeof row.strategy_name === "string" && row.strategy_name.length > 0) {
        summary.strategy_name = row.strategy_name;
      }
      return summary;
    });
  }

  deleteJob(jobId: string): void {
    const stmt = this.db.prepare("DELETE FROM jobs WHERE id = ?");
    stmt.run(jobId);
  }

  // --- Settings ---

  loadSettings(): { config: Settings; secret: string } {
    const stmt = this.db.prepare("SELECT config, secret FROM settings");
    const row = stmt.get() as { config: string; secret: string } | undefined;
    if (row) {
      const config = StoredSettingsSchema.parse(JSON.parse(row.config));
      return { config, secret: row.secret ?? "" };
    }
    const base = process.env.LLM_BASE || null;
    const model = (process.env.LLM_MODEL ?? "").trim();
    const config = SettingsSchema.parse({ base, model });
    const secret = config.base && config.model ? (process.env.LLM_KEY ?? "").trim() : "";
    return { config, secret };
  }

  saveSettings(config: Settings, secret: string): void {
    const validated = SettingsSchema.parse(config);
    const stmt = this.db.prepare("INSERT OR REPLACE INTO settings VALUES (1, ?, ?)");
    stmt.run(stringifyStrictJson(validated), secret);
  }

  // --- Prompt strategies ---

  listPromptStrategies(): PromptStrategy[] {
    const rows = this.db
      .prepare(
        "SELECT id, name, description, overrides, builtin, created_at, updated_at FROM prompt_strategies ORDER BY CASE WHEN id = 'default' THEN 0 WHEN builtin = 1 THEN 1 ELSE 2 END, created_at ASC, rowid ASC",
      )
      .all() as unknown as StrategyRow[];
    return rows.map(rowToStrategy);
  }

  getActivePromptStrategyId(): string {
    const row = this.db.prepare("SELECT active_strategy_id FROM prompt_state WHERE id = 1").get() as
      | { active_strategy_id: string }
      | undefined;
    if (row) return row.active_strategy_id;
    this.ensurePromptStrategies();
    const refreshed = this.db
      .prepare("SELECT active_strategy_id FROM prompt_state WHERE id = 1")
      .get() as { active_strategy_id: string };
    return refreshed.active_strategy_id;
  }

  getPromptStrategy(strategyId: string): PromptStrategy | null {
    const row = this.db
      .prepare(
        "SELECT id, name, description, overrides, builtin, created_at, updated_at FROM prompt_strategies WHERE id = ?",
      )
      .get(strategyId) as unknown as StrategyRow | undefined;
    return row ? rowToStrategy(row) : null;
  }

  getActivePromptStrategy(): PromptStrategy {
    const activeId = this.getActivePromptStrategyId();
    const found = this.getPromptStrategy(activeId);
    if (found) return found;
    this.ensurePromptStrategies();
    return this.getPromptStrategy(this.getActivePromptStrategyId())!;
  }

  setActivePromptStrategy(strategyId: string): PromptStrategy {
    const target = this.getPromptStrategy(strategyId);
    if (!target) {
      throw new StoreError("NOT_FOUND", "Prompt 策略不存在");
    }
    this.db
      .prepare("INSERT OR REPLACE INTO prompt_state(id, active_strategy_id) VALUES (1, ?)")
      .run(target.id);
    return target;
  }

  createPromptStrategy(input: CreatePromptStrategyInput): PromptStrategy {
    const name = validateStrategyName(input.name);
    const description = validateStrategyDescription(input.description);
    this.assertUniqueStrategyName(name);

    let mergedOverrides: Record<string, string> = {};
    if (input.cloneFrom !== undefined) {
      const source = this.getPromptStrategy(input.cloneFrom);
      if (!source) {
        throw new StoreError("NOT_FOUND", "源 Prompt 策略不存在");
      }
      mergedOverrides = { ...source.overrides };
    }
    if (input.overrides !== undefined) {
      const cleaned = this.validateOverridesFn(input.overrides);
      for (const key of Object.keys(input.overrides)) {
        if (Object.hasOwn(cleaned, key)) {
          mergedOverrides[key] = cleaned[key];
        } else {
          delete mergedOverrides[key];
        }
      }
    }

    const id = crypto.randomUUID().replaceAll("-", "");
    const nowIso = this.clock.nowIso();

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          "INSERT INTO prompt_strategies(id, name, description, overrides, builtin, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
        )
        .run(id, name, description, stringifyStrictJson(mergedOverrides), nowIso, nowIso);
      if (input.activate) {
        this.db
          .prepare("INSERT OR REPLACE INTO prompt_state(id, active_strategy_id) VALUES (1, ?)")
          .run(id);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return this.getPromptStrategy(id)!;
  }

  updatePromptStrategy(strategyId: string, patch: UpdatePromptStrategyInput): PromptStrategy {
    const existing = this.getPromptStrategy(strategyId);
    if (!existing) {
      throw new StoreError("NOT_FOUND", "Prompt 策略不存在");
    }

    const nextName = patch.name !== undefined ? validateStrategyName(patch.name) : existing.name;
    if (patch.name !== undefined) {
      this.assertUniqueStrategyName(nextName, existing.id);
    }

    const nextDescription =
      patch.description !== undefined
        ? validateStrategyDescription(patch.description)
        : existing.description;

    const nextOverrides = { ...existing.overrides };
    if (patch.overrides !== undefined) {
      const cleaned = this.validateOverridesFn(patch.overrides);
      const presetOverrides = this.builtinPresets.get(existing.id)?.overrides;
      for (const [key, rawValue] of Object.entries(patch.overrides)) {
        if (Object.hasOwn(cleaned, key)) {
          nextOverrides[key] = cleaned[key];
        } else if (
          typeof rawValue === "string" &&
          rawValue.trim() === "" &&
          presetOverrides &&
          Object.hasOwn(presetOverrides, key)
        ) {
          nextOverrides[key] = presetOverrides[key];
        } else {
          delete nextOverrides[key];
        }
      }
    }

    const nowIso = this.clock.nowIso();
    this.db
      .prepare(
        "UPDATE prompt_strategies SET name = ?, description = ?, overrides = ?, updated_at = ? WHERE id = ?",
      )
      .run(nextName, nextDescription, stringifyStrictJson(nextOverrides), nowIso, existing.id);

    return this.getPromptStrategy(existing.id)!;
  }

  resetPromptStrategyPrompts(strategyId: string, key?: string): PromptStrategy {
    const existing = this.getPromptStrategy(strategyId);
    if (!existing) {
      throw new StoreError("NOT_FOUND", "Prompt 策略不存在");
    }

    const presetOverrides = this.builtinPresets.get(existing.id)?.overrides;
    let nextOverrides: Record<string, string>;
    if (key === undefined) {
      nextOverrides = presetOverrides ? { ...presetOverrides } : {};
    } else {
      nextOverrides = { ...existing.overrides };
      if (presetOverrides && Object.hasOwn(presetOverrides, key)) {
        nextOverrides[key] = presetOverrides[key];
      } else {
        delete nextOverrides[key];
      }
    }

    const nowIso = this.clock.nowIso();
    this.db
      .prepare("UPDATE prompt_strategies SET overrides = ?, updated_at = ? WHERE id = ?")
      .run(stringifyStrictJson(nextOverrides), nowIso, existing.id);

    return this.getPromptStrategy(existing.id)!;
  }

  deletePromptStrategy(strategyId: string): { activeStrategyId: string } {
    const existing = this.getPromptStrategy(strategyId);
    if (!existing) {
      throw new StoreError("NOT_FOUND", "Prompt 策略不存在");
    }
    if (existing.builtin) {
      throw new StoreError("CONFLICT", "内置策略不可删除");
    }

    const activeId = this.getActivePromptStrategyId();
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM prompt_strategies WHERE id = ?").run(existing.id);
      if (activeId === existing.id) {
        const fallback = this.db
          .prepare(
            "SELECT id FROM prompt_strategies ORDER BY CASE WHEN id = 'default' THEN 0 WHEN builtin = 1 THEN 1 ELSE 2 END, created_at ASC, rowid ASC LIMIT 1",
          )
          .get() as { id: string } | undefined;
        const nextActiveId = fallback?.id ?? DEFAULT_STRATEGY_ID;
        this.db
          .prepare("INSERT OR REPLACE INTO prompt_state(id, active_strategy_id) VALUES (1, ?)")
          .run(nextActiveId);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return { activeStrategyId: this.getActivePromptStrategyId() };
  }

  // --- Prompt overrides (operate on active strategy for backward compatibility) ---

  loadPromptOverrides(): Record<string, string> {
    return { ...this.getActivePromptStrategy().overrides };
  }

  savePromptOverrides(overrides: Record<string, string>): Record<string, string> {
    const updated = this.updatePromptStrategy(this.getActivePromptStrategyId(), { overrides });
    return { ...updated.overrides };
  }

  resetPrompts(key?: string): Record<string, string> {
    const updated = this.resetPromptStrategyPrompts(this.getActivePromptStrategyId(), key);
    return { ...updated.overrides };
  }
}

export function openSqliteStore(
  folder?: string,
  clock?: ClockPort,
  options?: SqliteStoreOptions,
): StorePort {
  return SqliteStore.open(folder, clock, options);
}
