/**
 * Hexagonal architecture port interfaces (dependency inversion boundaries).
 * Domain, analyst, and workflow code depend ONLY on these ports — never on
 * concrete Yahoo Finance, HTTP/OpenAI, or node:sqlite implementations.
 */

import type {
  ConsensusSnapshot,
  FinancialSnapshot,
  JobRecord,
  JobSummary,
  MarketPrices,
  PeersSnapshot,
  ProfileSnapshot,
  PromptStrategy,
  SearchCall,
  Settings,
} from "../shared/contracts.js";

// ---------------------------------------------------------------------------
// Market Data Port
// ---------------------------------------------------------------------------

export interface SearchResult {
  symbol: string;
  name: string;
  market: string | null;
}

export type MarketDataKind = "profile" | "financials" | "prices" | "peers" | "consensus";

export interface MarketDataPort {
  search(query: string): Promise<SearchResult[]>;
  fetchProfile(symbol: string): Promise<ProfileSnapshot>;
  fetchFinancials(symbol: string): Promise<FinancialSnapshot>;
  fetchPrices(symbol: string): Promise<MarketPrices>;
  fetchPeers(symbol: string, selection?: readonly string[]): Promise<PeersSnapshot>;
  fetchConsensus(symbol: string): Promise<ConsensusSnapshot>;
}

// ---------------------------------------------------------------------------
// LLM Port & Errors
// ---------------------------------------------------------------------------

/** A safe, actionable error that retrying the exact same request will not fix. */
export class ResearchError extends Error {
  readonly terminal: boolean;

  constructor(message: string, options?: { terminal?: boolean; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ResearchError";
    this.terminal = options?.terminal ?? false;
  }
}

/** The model or upstream gateway explicitly reported an input/output size limit. */
export class ComplexityError extends ResearchError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { terminal: false, cause: options?.cause });
    this.name = "ComplexityError";
  }
}

/** Structured HTTP status error from an LLM provider so runners stay transport-agnostic. */
export class LlmHttpError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;

  constructor(status: number, message?: string, retryAfter?: string | null) {
    super(message ?? `HTTP ${status}`);
    this.name = "LlmHttpError";
    this.status = status;
    this.retryAfter = retryAfter ?? null;
  }
}

/** Structured timeout or transport error so runners can distinguish read timeout vs connect failure. */
export class LlmTransportError extends Error {
  readonly code: "read_timeout" | "connect_error" | "network_interrupted" | "deadline";

  constructor(
    code: "read_timeout" | "connect_error" | "network_interrupted" | "deadline",
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "LlmTransportError";
    this.code = code;
  }
}

export interface LlmRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  instructions: string;
  context: Record<string, unknown>;
  search?: boolean;
  background?: boolean;
  timeoutMs: number;
  responseId?: string;
  signal?: AbortSignal;
  onResponseId?: (responseId: string) => void | Promise<void>;
  /** Optional Strict JSON Schema for Responses API `text.format` on format turns. */
  jsonSchema?: Record<string, unknown>;
  /** Schema identifier paired with `jsonSchema`. */
  schemaName?: string;
}

export interface LlmResponse {
  text: string;
  calls: SearchCall[];
  /** Map of canonical URL -> human-readable page title. */
  links: Record<string, string>;
  responseId?: string;
}

export interface LlmPort {
  respond(request: LlmRequest): Promise<LlmResponse>;
}

// ---------------------------------------------------------------------------
// Persistence Port
// ---------------------------------------------------------------------------

export type StoreErrorCode = "NOT_FOUND" | "CONFLICT" | "INVALID";

export class StoreError extends Error {
  readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode, message: string) {
    super(message);
    this.name = "StoreError";
    this.code = code;
  }
}

export interface CreatePromptStrategyInput {
  name: string;
  description?: string;
  cloneFrom?: string;
  overrides?: Record<string, string>;
  activate?: boolean;
}

export interface UpdatePromptStrategyInput {
  name?: string;
  description?: string;
  overrides?: Record<string, string>;
}

export interface StorePort {
  close(): void;
  activeJobs(): JobRecord[];
  saveJob(job: JobRecord): string;
  getJob(jobId: string): JobRecord | null;
  listJobs(): JobSummary[];
  deleteJob(jobId: string): void;
  loadSettings(): { config: Settings; secret: string };
  saveSettings(config: Settings, secret: string): void;
  loadPromptOverrides(): Record<string, string>;
  savePromptOverrides(overrides: Record<string, string>): Record<string, string>;
  resetPrompts(key?: string): Record<string, string>;
  listPromptStrategies(): PromptStrategy[];
  getActivePromptStrategyId(): string;
  getPromptStrategy(strategyId: string): PromptStrategy | null;
  getActivePromptStrategy(): PromptStrategy;
  setActivePromptStrategy(strategyId: string): PromptStrategy;
  createPromptStrategy(input: CreatePromptStrategyInput): PromptStrategy;
  updatePromptStrategy(strategyId: string, patch: UpdatePromptStrategyInput): PromptStrategy;
  resetPromptStrategyPrompts(strategyId: string, key?: string): PromptStrategy;
  deletePromptStrategy(strategyId: string): { activeStrategyId: string };
}

// ---------------------------------------------------------------------------
// Clock Port
// ---------------------------------------------------------------------------

export interface ClockPort {
  /** Current wall-clock instant. */
  now(): Date;
  /** ISO-8601 timestamp in Beijing time (UTC+08:00), seconds precision. */
  nowIso(): string;
  /** Calendar date in Beijing time (`YYYY-MM-DD`). */
  today(): string;
  /** Monotonic timer in milliseconds. */
  monotonicMs(): number;
  /** Abortable sleep in milliseconds. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const CN_OFFSET_MS = 8 * 60 * 60 * 1000;

/** Format a Date as `YYYY-MM-DDTHH:mm:ss+08:00` (Asia/Shanghai UTC+08:00). */
export function formatBeijingIso(date: Date): string {
  const shifted = new Date(date.getTime() + CN_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}+08:00`
  );
}

/** Default production ClockPort backed by system time and performance.now(). */
export function createSystemClock(): ClockPort {
  return {
    now: () => new Date(),
    nowIso: () => formatBeijingIso(new Date()),
    today: () => formatBeijingIso(new Date()).slice(0, 10),
    monotonicMs: () => performance.now(),
    sleep: (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason ?? new Error("Aborted"));
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal?.reason ?? new Error("Aborted"));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
  };
}
