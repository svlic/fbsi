/**
 * OpenAI `/responses` API adapter implementing `LlmPort`.
 * Preserves hosted web_search tool isolation, background checkpoint/resume,
 * Strict Structured Outputs with automatic graceful fallback, and safe error taxonomy.
 */

import {
  type ClockPort,
  ComplexityError,
  createSystemClock,
  LlmHttpError,
  type LlmPort,
  type LlmRequest,
  type LlmResponse,
  LlmTransportError,
  ResearchError,
} from "../../ports/index.js";
import type { SearchCall } from "../../shared/contracts.js";

const RESPONSE_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars, whitespace, backslash in citation URLs
const UNSAFE_URL_RE = /[\s\x00-\x1f\x7f\\]/;
const ACTION_KEYS = ["type", "queries", "query", "url", "pattern"] as const;
const LIMIT_CODES = new Set(["max_output_tokens", "context_length_exceeded"]);
const REJECT_STATUSES = new Set([400, 403, 404, 405, 422, 501]);

export interface OpenAiLlmRequest extends LlmRequest {
  jsonSchema?: Record<string, unknown>;
  schemaName?: string;
}

export interface OpenAiResponsesOptions {
  fetch?: typeof globalThis.fetch;
  pollIntervalMs?: number;
  clock?: ClockPort;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return true;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function assertPersistable(value: unknown, depth = 0): void {
  if (depth > 64) {
    throw new Error("Max nesting depth exceeded");
  }
  if (typeof value === "string") {
    if (hasLoneSurrogate(value)) {
      throw new Error("Lone surrogate in output");
    }
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Non-finite number in output");
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertPersistable(item, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (hasLoneSurrogate(k)) {
        throw new Error("Lone surrogate in key");
      }
      assertPersistable(v, depth + 1);
    }
  }
}

export function validateResponseId(value: unknown): string {
  if (typeof value !== "string" || !RESPONSE_ID_RE.test(value)) {
    throw new ResearchError("后台响应 ID 缺失或无效，无法安全恢复，请核实请求状态");
  }
  return value;
}

function checkLimits(body: unknown): void {
  if (!isPlainObject(body)) return;
  const pairs: readonly [string, string][] = [
    ["error", "code"],
    ["incomplete_details", "reason"],
  ];
  for (const [field, key] of pairs) {
    const detail = body[field];
    if (isPlainObject(detail) && typeof detail[key] === "string" && LIMIT_CODES.has(detail[key])) {
      throw new ComplexityError("请求超出模型上下文或输出限制，请缩减研究内容");
    }
  }
}

function isSafeCitationUrl(rawUrl: string): URL | null {
  if (UNSAFE_URL_RE.test(rawUrl)) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  // Reject bare userinfo syntax like "https://@host" or "https://:pw@host"
  const afterScheme = rawUrl.slice(parsed.protocol.length + 2);
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
  if (authority.includes("@")) return null;
  if (parsed.port === "0") return null;
  return parsed;
}

function extractOutput(body: Record<string, unknown>, responseId?: string): LlmResponse {
  try {
    const output = body.output;
    if (!Array.isArray(output)) {
      throw new Error("output must be an array");
    }

    const messages: Record<string, unknown>[] = [];
    for (const item of output) {
      if (!isPlainObject(item) || typeof item.type !== "string") {
        throw new Error("invalid output item");
      }
      if (item.type === "message") {
        messages.push(item);
      }
    }

    const finalMessages = messages.filter((item) => item.phase === "final_answer");
    const selectedMessages = finalMessages.length > 0 ? finalMessages : messages;

    const parts: Record<string, unknown>[] = [];
    for (const item of selectedMessages) {
      if (!Array.isArray(item.content)) {
        throw new Error("message content must be an array");
      }
      for (const part of item.content) {
        if (!isPlainObject(part) || typeof part.type !== "string") {
          throw new Error("invalid content part");
        }
        if (part.type === "output_text") {
          if (typeof part.text !== "string") {
            throw new Error("output_text missing string text");
          }
          parts.push(part);
        }
      }
    }

    const text = parts
      .map((p) => p.text as string)
      .join("\n")
      .trim();

    const calls: SearchCall[] = [];
    for (const item of output) {
      if (!isPlainObject(item) || item.type !== "web_search_call") continue;
      const action = item.action;
      if (action !== undefined && action !== null && !isPlainObject(action)) {
        throw new Error("invalid web_search_call action");
      }
      const entry: SearchCall = {
        status: typeof item.status === "string" || item.status === null ? item.status : undefined,
      };
      if (action) {
        for (const k of ACTION_KEYS) {
          if (k in action) {
            (entry as Record<string, unknown>)[k] = action[k];
          }
        }
      }
      calls.push(entry);
    }

    const links: Record<string, string> = {};
    for (const part of parts) {
      const annotations = part.annotations;
      if (!Array.isArray(annotations)) continue;
      for (const a of annotations) {
        if (!isPlainObject(a) || a.type !== "url_citation") continue;
        const rawUrl = a.url;
        if (typeof rawUrl !== "string") continue;
        const parsed = isSafeCitationUrl(rawUrl);
        if (!parsed) continue;
        const title = a.title;
        links[rawUrl] = typeof title === "string" && title.trim() ? title : parsed.hostname;
      }
    }

    // Reject lone surrogates or non-finite numbers before mutating checkpoints.
    assertPersistable({ text, calls, links });
    JSON.stringify({ text, calls, links });

    return responseId ? { text, calls, links, responseId } : { text, calls, links };
  } catch {
    throw new ResearchError("模型已结束生成，但结果格式异常，请确认后恢复研究", {
      terminal: true,
    });
  }
}

async function readResponseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function classifyFetchError(err: unknown, timedOut: boolean): Error {
  if (
    err instanceof ResearchError ||
    err instanceof ComplexityError ||
    err instanceof LlmHttpError ||
    err instanceof LlmTransportError
  ) {
    return err;
  }
  if (timedOut) {
    return new LlmTransportError("read_timeout", "读取空闲超时，原请求状态未知", { cause: err });
  }
  const cause = isPlainObject(err) && "cause" in err ? err.cause : err;
  const code =
    isPlainObject(cause) && typeof cause.code === "string"
      ? cause.code
      : isPlainObject(err) && typeof err.code === "string"
        ? err.code
        : "";
  if (
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT"
  ) {
    return new LlmTransportError("connect_error", "网络连接失败或连接超时", { cause: err });
  }
  return new LlmTransportError("network_interrupted", "网络中断，原请求状态未知", { cause: err });
}

export function createOpenAiResponsesAdapter(
  fetchOrOptions?: typeof globalThis.fetch | OpenAiResponsesOptions,
): LlmPort & { respond(request: OpenAiLlmRequest): Promise<LlmResponse> } {
  const options: OpenAiResponsesOptions =
    typeof fetchOrOptions === "function" ? { fetch: fetchOrOptions } : (fetchOrOptions ?? {});
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const clock = options.clock ?? createSystemClock();

  async function doFetch(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    if (externalSignal?.aborted) {
      throw externalSignal.reason ?? new DOMException("Aborted", "AbortError");
    }
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort(new Error("Request timeout"));
          }, timeoutMs)
        : undefined;

    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (externalSignal?.aborted && !timedOut) {
        throw externalSignal.reason ?? err;
      }
      throw classifyFetchError(err, timedOut);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async function readResponse(
    response: Response,
    search: boolean,
    retrieving: boolean,
  ): Promise<Record<string, unknown>> {
    const status = response.status;
    if (retrieving && (status === 404 || status === 410)) {
      throw new ResearchError("后台响应不存在或已过期，无法恢复，未重新提交请求", {
        terminal: true,
      });
    }
    if (!retrieving && status === 413) {
      throw new ComplexityError("请求内容过大（HTTP 413），请缩减研究内容");
    }
    if (REJECT_STATUSES.has(status)) {
      const errBody = await readResponseJson(response);
      checkLimits(errBody);
      const feature = search ? "/responses + web_search 原生联网" : "/responses 整理研究结果";
      throw new ResearchError(`接口拒绝 ${feature} 请求（HTTP ${status}），请检查模型、地址及权限`);
    }
    if (!response.ok) {
      throw new LlmHttpError(status, `HTTP ${status}`, response.headers.get("retry-after"));
    }
    const body = await readResponseJson(response);
    if (!isPlainObject(body)) {
      if (retrieving) {
        throw new ResearchError("模型已结束生成，但结果格式异常，请确认后恢复研究", {
          terminal: true,
        });
      }
      throw new ResearchError("接口未返回有效的 /responses 数据，无法核验原生联网能力");
    }
    return body;
  }

  async function retrieve(
    base: string,
    apiKey: string,
    responseId: string,
    search: boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const response = await doFetch(
      `${base}/responses/${responseId}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      },
      timeoutMs,
      signal,
    );
    const body = await readResponse(response, search, true);
    if ("id" in body && body.id !== undefined && body.id !== responseId) {
      throw new ResearchError("后台响应 ID 不匹配，无法安全恢复");
    }
    return body;
  }

  return {
    async respond(request: OpenAiLlmRequest): Promise<LlmResponse> {
      const base = request.baseUrl.replace(/\/+$/, "");
      const search = Boolean(request.search);
      const background = Boolean(request.background);
      const timeoutMs = request.timeoutMs;
      let responseId = request.responseId;
      let body: Record<string, unknown>;

      if (responseId !== undefined && responseId !== null) {
        const validId = validateResponseId(responseId);
        responseId = validId;
        body = await retrieve(base, request.apiKey, validId, search, timeoutMs, request.signal);
      } else {
        const payload: Record<string, unknown> = {
          model: request.model,
          instructions: request.instructions,
          input: JSON.stringify(request.context),
          store: false,
        };
        if (search) {
          payload.tools = [{ type: "web_search", external_web_access: true }];
          payload.tool_choice = "required";
        } else if (request.jsonSchema) {
          payload.text = {
            format: {
              type: "json_schema",
              name: request.schemaName ?? "structured_output",
              schema: request.jsonSchema,
              strict: true,
            },
          };
        }
        if (background) {
          if (!request.onResponseId) {
            throw new ResearchError("后台请求需要保存恢复状态，未提交请求");
          }
          payload.background = true;
          payload.store = true;
        }

        const postPayload = (data: Record<string, unknown>) =>
          doFetch(
            `${base}/responses`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${request.apiKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(data),
            },
            timeoutMs,
            request.signal,
          );

        let response = await postPayload(payload);

        // Graceful degradation: if a non-strict proxy rejects `text.format` with 400/422
        // (and it is NOT a context/output size limit error), retry once without `text`.
        if (!search && "text" in payload && (response.status === 400 || response.status === 422)) {
          const errBody = await readResponseJson(response);
          checkLimits(errBody);
          const fallbackPayload = { ...payload };
          delete fallbackPayload.text;
          response = await postPayload(fallbackPayload);
        }

        body = await readResponse(response, search, false);
        if (background) {
          if (!body.id) {
            checkLimits(body);
          }
          responseId = validateResponseId(body.id);
          await request.onResponseId!(responseId);
        }
      }

      while (
        responseId &&
        (body.status === "queued" || body.status === "in_progress") &&
        !body.error
      ) {
        if (pollIntervalMs > 0) {
          await clock.sleep(pollIntervalMs, request.signal);
        } else if (request.signal?.aborted) {
          throw request.signal.reason ?? new DOMException("Aborted", "AbortError");
        }
        body = await retrieve(base, request.apiKey, responseId, search, timeoutMs, request.signal);
      }

      checkLimits(body);

      if (responseId && !("status" in body) && !("output" in body)) {
        throw new ResearchError("后台请求状态不明，已保留原请求");
      }

      const status = "status" in body ? body.status : "completed";
      if (status === "expired") {
        throw new ResearchError("后台响应已过期，无法恢复，未重新提交请求", { terminal: true });
      }
      if (status !== "completed" || body.error) {
        if (responseId) {
          throw new ResearchError("后台请求失败、已取消或未完成，请核实请求状态", {
            terminal: status === "failed" || status === "cancelled" || status === "incomplete",
          });
        }
        throw new ResearchError("模型未完成 /responses 请求，请检查模型联网权限和输出限制");
      }

      return extractOutput(body, responseId);
    },
  };
}
