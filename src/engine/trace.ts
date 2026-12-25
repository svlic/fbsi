/**
 * Reproducible offline trace bundle extraction with automatic secret redaction.
 */

import type { ClockPort } from "../ports/index.js";
import { createSystemClock } from "../ports/index.js";
import type { JobRecord, TraceBundle, TraceEntry } from "../shared/contracts.js";

const SECRET_KEY_RE = /^(api[_-]?key|authorization|secret|token|password|passwd|bearer)$/i;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}\b/gi;
const SK_TOKEN_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;

function sanitizeString(text: string, secrets: readonly string[]): string {
  let out = text.replace(BEARER_RE, "Bearer [REDACTED]").replace(SK_TOKEN_RE, "[REDACTED]");
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

/** Recursively redact API keys, Bearer tokens, and secret-named properties. */
export function sanitizeSecrets<T>(value: T, secrets: readonly string[] = []): T {
  if (typeof value === "string") {
    return sanitizeString(value, secrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSecrets(item, secrets)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeSecrets(v, secrets);
      }
    }
    return out as T;
  }
  return value;
}

export interface ExtractTraceOptions {
  secrets?: readonly string[];
  clock?: ClockPort;
}

/**
 * Extract a sanitized, reproducible offline `TraceBundle` from a `JobRecord`.
 * If the job was created before trace recording existed, synthesizes step-level
 * entries from persisted step results so `pnpm replay` works on legacy jobs too.
 */
export function extractTraceBundle(job: JobRecord, options?: ExtractTraceOptions): TraceBundle {
  const clock = options?.clock ?? createSystemClock();
  const secrets = options?.secrets ?? [];

  let rawEntries: TraceEntry[];
  if (Array.isArray(job.trace) && job.trace.length > 0) {
    rawEntries = job.trace;
  } else {
    rawEntries = [];
    for (const [stepKey, step] of Object.entries(job.steps)) {
      if (!step.result) continue;
      const kind: TraceEntry["kind"] =
        stepKey === "valuation"
          ? "valuation"
          : stepKey === "report"
            ? "report"
            : step.actor === "tool"
              ? "market_data"
              : "llm_format";
      rawEntries.push({
        timestamp: step.end ?? step.start ?? job.start,
        step: stepKey,
        kind,
        input: { symbol: job.symbol, deps: step.deps },
        output: step.result,
        ...(step.error ? { error: step.error } : {}),
      });
    }
  }

  return {
    schemaVersion: 2,
    jobId: job.id,
    symbol: job.symbol,
    name: job.name,
    createdAt: clock.nowIso(),
    entries: sanitizeSecrets(rawEntries, secrets),
  };
}
