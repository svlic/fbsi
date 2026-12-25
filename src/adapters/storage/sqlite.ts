/**
 * SQLite persistence adapter using Node 22 built-in `node:sqlite` (zero native addons).
 * Persists jobs, settings, and prompt overrides with strict finite-JSON serialization.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ClockPort, StorePort } from "../../ports/index.js";
import { createSystemClock } from "../../ports/index.js";
import { JOB_SUMMARY_KEYS } from "../../shared/constants.js";
import {
  type JobRecord,
  type JobStatus,
  type JobSummary,
  type Settings,
  SettingsSchema,
  StoredSettingsSchema,
} from "../../shared/contracts.js";
import { migrateJob } from "./migrations.js";

/** Complete set of configurable prompt keys. */
export const PROMPT_KEYS: ReadonlySet<string> = new Set([
  "rules.shared",
  "rules.search",
  "rules.format",
  "rules.length",
  "step.plan.focus",
  "step.business.focus",
  "step.industry.focus",
  "step.industry.extra",
  "step.quality.focus",
  "step.review.focus",
  "step.review.strategy",
  "step.review.abstract",
  "step.review.risk",
  "method.cycle",
  "method.dcf",
  "method.pe",
  "method.pb",
  "method.ev_ebitda",
  "method.ev_sales",
  "method.none",
  "method.financial",
  "method.property",
  "method.turnaround",
  "method.incomplete",
]);

export type PromptOverrideValidator = (overrides: Record<string, string>) => Record<string, string>;

export interface SqliteStoreOptions {
  /** Optional custom prompt override validator (e.g. from `domain/prompts.ts`). */
  validateOverrides?: PromptOverrideValidator;
  /** Optional default prompt texts so values equal to default are treated as reset. */
  defaultPrompts?: Readonly<Record<string, string>>;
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
    if (!PROMPT_KEYS.has(key)) {
      throw new Error(`未知 Prompt 配置项：${key}`);
    }
    if (typeof value !== "string" || hasLoneSurrogate(value)) {
      throw new Error(`Prompt 配置项 ${key} 内容无效`);
    }
    const text = value.trim();
    if (text.length > 4000) {
      throw new Error(`Prompt 配置项 ${key} 超过 4000 字上限`);
    }
    if (text && (!defaultPrompts || text !== defaultPrompts[key])) {
      cleaned[key] = text;
    }
  }
  return cleaned;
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

export class SqliteStore implements StorePort {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly clock: ClockPort;
  private readonly validateOverridesFn: PromptOverrideValidator;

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
    `);
    return new SqliteStore(db, dbPath, clock ?? createSystemClock(), options);
  }

  close(): void {
    this.db.close();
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
    return rows.map((row) => ({
      id: String(row.id ?? ""),
      symbol: String(row.symbol ?? ""),
      name: String(row.name ?? ""),
      market: row.market == null ? null : String(row.market),
      start: String(row.start ?? ""),
      end: row.end == null ? null : String(row.end),
      status: String(row.status) as JobStatus,
      mock: Boolean(row.mock),
      question: row.question == null ? null : String(row.question),
    }));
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

  // --- Prompt overrides ---

  loadPromptOverrides(): Record<string, string> {
    const stmt = this.db.prepare("SELECT key, value FROM prompts");
    const rows = stmt.all() as Array<{ key: string; value: string }>;
    const out: Record<string, string> = {};
    for (const row of rows) {
      out[row.key] = row.value;
    }
    return out;
  }

  savePromptOverrides(overrides: Record<string, string>): Record<string, string> {
    const cleaned = this.validateOverridesFn(overrides);
    const upsert = this.db.prepare("INSERT OR REPLACE INTO prompts VALUES (?, ?)");
    const remove = this.db.prepare("DELETE FROM prompts WHERE key = ?");
    this.db.exec("BEGIN");
    try {
      for (const key of Object.keys(overrides)) {
        if (Object.hasOwn(cleaned, key)) {
          upsert.run(key, cleaned[key]);
        } else {
          remove.run(key);
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.loadPromptOverrides();
  }

  resetPrompts(key?: string): Record<string, string> {
    if (key === undefined) {
      this.db.prepare("DELETE FROM prompts").run();
    } else {
      this.db.prepare("DELETE FROM prompts WHERE key = ?").run(key);
    }
    return this.loadPromptOverrides();
  }
}

export function openSqliteStore(
  folder?: string,
  clock?: ClockPort,
  options?: SqliteStoreOptions,
): StorePort {
  return SqliteStore.open(folder, clock, options);
}
