/**
 * Tests for the OpenAI `/responses` LLM adapter (`src/adapters/llm/responses.ts`).
 * Covers all test cases from `research/test_web.py` plus Strict Structured Outputs
 * with automatic 400/422 graceful fallback and HTTP/transport error taxonomy.
 */

import { describe, expect, it, vi } from "vitest";
import { createOpenAiResponsesAdapter } from "../src/adapters/llm/index.js";
import {
  type ClockPort,
  ComplexityError,
  LlmHttpError,
  type LlmRequest,
  LlmTransportError,
  ResearchError,
} from "../src/ports/index.js";

function instantClock(): ClockPort {
  return {
    now: () => new Date("2026-12-24T12:00:00Z"),
    nowIso: () => "2026-12-24T20:00:00+08:00",
    today: () => "2026-12-24",
    monotonicMs: () => 0,
    sleep: async () => {},
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function runRespond(
  handler: (req: {
    url: string;
    method: string;
    headers: Headers;
    bodyText: string;
  }) => Response | Promise<Response>,
  overrides: Partial<LlmRequest> = {},
) {
  const fetchMock: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const bodyText = typeof init?.body === "string" ? init.body : "";
    return handler({ url, method, headers, bodyText });
  };

  const adapter = createOpenAiResponsesAdapter({
    fetch: fetchMock,
    pollIntervalMs: 0,
    clock: instantClock(),
  });

  return adapter.respond({
    baseUrl: "https://model.example/v1/",
    apiKey: "test-key",
    model: "gpt-test",
    instructions: "task",
    context: {},
    timeoutMs: 30_000,
    ...overrides,
  });
}

describe("OpenAI /responses adapter", () => {
  it("sync mode sends store=false without background and never calls checkpoint", async () => {
    const onResponseId = vi.fn();
    const res = await runRespond(
      ({ method, bodyText, url }) => {
        expect(method).toBe("POST");
        expect(url).toBe("https://model.example/v1/responses");
        const payload = JSON.parse(bodyText);
        expect(payload.store).toBe(false);
        expect("background" in payload).toBe(false);
        return jsonResponse({ id: "resp_sync", output: [] });
      },
      { onResponseId },
    );
    expect(res).toEqual({ text: "", calls: [], links: {} });
    expect(onResponseId).not.toHaveBeenCalled();
  });

  it("background checkpoints response_id before polling and resumes without reposting", async () => {
    const methods: string[] = [];
    const saved: string[] = [];

    const handler = ({
      method,
      url,
      bodyText,
    }: {
      url: string;
      method: string;
      headers: Headers;
      bodyText: string;
    }) => {
      methods.push(method);
      if (methods.length === 1) {
        const payload = JSON.parse(bodyText);
        expect(payload.background).toBe(true);
        expect(payload.store).toBe(true);
        expect(payload.tools[0].type).toBe("web_search");
        expect(payload.tool_choice).toBe("required");
        return jsonResponse({ id: "resp_1", status: "queued" });
      }
      expect(saved).toEqual(["resp_1"]);
      expect(url).toBe("https://model.example/v1/responses/resp_1");
      if (methods.length === 2) {
        throw new LlmTransportError("read_timeout", "poll timed out");
      }
      if (methods.length === 3) {
        return jsonResponse({ status: "in_progress" });
      }
      return jsonResponse({
        status: "completed",
        output: [
          { type: "web_search_call", status: "completed" },
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "结果",
                annotations: [{ type: "url_citation", url: "https://example.org" }],
              },
            ],
          },
        ],
      });
    };

    await expect(
      runRespond(handler, {
        background: true,
        search: true,
        onResponseId: (id) => {
          saved.push(id);
        },
      }),
    ).rejects.toThrow(LlmTransportError);

    expect(saved).toEqual(["resp_1"]);

    const resumed = await runRespond(handler, { responseId: saved[0] });
    expect(resumed).toEqual({
      text: "结果",
      calls: [{ status: "completed" }],
      links: { "https://example.org": "example.org" },
      responseId: "resp_1",
    });
    expect(methods).toEqual(["POST", "GET", "GET", "GET"]);
    expect(saved).toEqual(["resp_1"]);
  });

  it("background without onResponseId refuses to submit", async () => {
    const called = vi.fn();
    await expect(
      runRespond(
        () => {
          called();
          return jsonResponse({});
        },
        { background: true },
      ),
    ).rejects.toThrow(ResearchError);
    expect(called).not.toHaveBeenCalled();
  });

  it.each([
    { label: "null output", bodyText: JSON.stringify({ status: "completed", output: null }) },
    {
      label: "lone surrogate in text",
      bodyText: JSON.stringify({
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "\ud800" }] }],
      }),
    },
    {
      label: "non-JSON NaN in web_search_call",
      bodyText:
        '{"status":"completed","output":[{"type":"web_search_call","action":{"query":NaN}}]}',
    },
  ])("malformed finished background output is terminal ($label)", async ({ bodyText }) => {
    const err = await runRespond(
      ({ method }) => {
        expect(method).toBe("GET");
        return new Response(bodyText, { status: 200 });
      },
      { responseId: "resp_1" },
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ResearchError);
    expect((err as ResearchError).terminal).toBe(true);
    expect((err as ResearchError).message).toMatch(/格式异常|有效的/);
  });

  it("uncertain response without status/output is NOT terminal and keeps saved request", async () => {
    const err = await runRespond(() => jsonResponse({}), { responseId: "resp_1" }).catch((e) => e);
    expect(err).toBeInstanceOf(ResearchError);
    expect((err as ResearchError).terminal).toBe(false);
  });

  it.each([
    { code: 404, status: "" },
    { code: 410, status: "" },
    { code: 200, status: "expired" },
    { code: 200, status: "failed" },
    { code: 200, status: "cancelled" },
    { code: 200, status: "incomplete" },
  ])(
    "terminal error ($code / $status) never reposts or leaks secret details",
    async ({ code, status }) => {
      const err = await runRespond(
        ({ method }) => {
          expect(method).toBe("GET");
          return jsonResponse({ status, error: { message: "secret" } }, code);
        },
        { background: true, responseId: "resp_1" },
      ).catch((e) => e);

      expect(err).toBeInstanceOf(ResearchError);
      expect(err).not.toBeInstanceOf(ComplexityError);
      expect((err as ResearchError).terminal).toBe(true);
      expect((err as ResearchError).message).not.toContain("secret");
    },
  );

  it.each(["", "../admin", "a?query", "a%2Fb", "a#b"])(
    "invalid saved response_id (%s) never sends a request",
    async (badId) => {
      const called = vi.fn();
      await expect(
        runRespond(
          () => {
            called();
            return jsonResponse({});
          },
          { responseId: badId },
        ),
      ).rejects.toThrow(/ID/);
      expect(called).not.toHaveBeenCalled();
    },
  );

  it.each([null, "../admin"])("invalid new response_id (%s) is never polled", async (badId) => {
    const onResponseId = vi.fn();
    let calls = 0;
    await expect(
      runRespond(
        ({ method }) => {
          calls += 1;
          expect(method).toBe("POST");
          return jsonResponse({ status: "queued", id: badId });
        },
        { background: true, onResponseId },
      ),
    ).rejects.toThrow(/ID/);
    expect(calls).toBe(1);
    expect(onResponseId).not.toHaveBeenCalled();
  });

  it("background limit is checkpointed even when immediately incomplete", async () => {
    const saved: string[] = [];
    await expect(
      runRespond(
        () =>
          jsonResponse({
            id: "resp_1",
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
          }),
        {
          background: true,
          onResponseId: (id) => {
            saved.push(id);
          },
        },
      ),
    ).rejects.toThrow(ComplexityError);
    expect(saved).toEqual(["resp_1"]);
  });

  it.each([400, 413])(
    "HTTP %i context limit raises ComplexityError without secret leak",
    async (code) => {
      const body =
        code === 400 ? { error: { code: "context_length_exceeded", message: "secret" } } : {};
      const err = await runRespond(() => jsonResponse(body, code)).catch((e) => e);
      expect(err).toBeInstanceOf(ComplexityError);
      expect((err as ComplexityError).message).not.toContain("secret");
    },
  );

  it("final_answer keeps valid sources despite malformed/unsafe annotations", async () => {
    const annotations = [
      null,
      { type: "url_citation" },
      ...[
        "https://example.org/ir",
        "http://[invalid",
        "https://x:bad",
        "https://:pw@x",
        "javascript:alert(1)",
      ].map((url) => ({ type: "url_citation", url })),
    ];
    const output = [
      { type: "web_search_call", status: "completed" },
      {
        type: "message",
        phase: "commentary",
        content: [{ type: "output_text", text: "正在核实" }],
      },
      {
        type: "message",
        phase: "final_answer",
        content: [{ type: "output_text", text: "已核实", annotations }],
      },
    ];
    const res = await runRespond(() => jsonResponse({ output }), { search: true });
    expect(res).toEqual({
      text: "已核实",
      calls: [{ status: "completed" }],
      links: { "https://example.org/ir": "example.org" },
    });
  });

  it("sends Strict Structured Outputs text.format when search=false and jsonSchema provided", async () => {
    const schema = {
      type: "object",
      properties: { plan: { type: "string" } },
      required: ["plan"],
      additionalProperties: false,
    };
    const res = await runRespond(
      ({ bodyText }) => {
        const payload = JSON.parse(bodyText);
        expect(payload.text).toEqual({
          format: {
            type: "json_schema",
            name: "fbsi_plan_output",
            schema,
            strict: true,
          },
        });
        return jsonResponse({
          output: [{ type: "message", content: [{ type: "output_text", text: '{"plan":"ok"}' }] }],
        });
      },
      { search: false, jsonSchema: schema, schemaName: "fbsi_plan_output" },
    );
    expect(res.text).toBe('{"plan":"ok"}');
  });

  it.each([400, 422])(
    "gracefully falls back ONCE without text.format when provider rejects schema with HTTP %i",
    async (status) => {
      const payloads: Record<string, unknown>[] = [];
      const schema = {
        type: "object",
        properties: { plan: { type: "string" } },
        required: ["plan"],
        additionalProperties: false,
      };
      const res = await runRespond(
        ({ bodyText }) => {
          const payload = JSON.parse(bodyText) as Record<string, unknown>;
          payloads.push(payload);
          if (payloads.length === 1) {
            return jsonResponse({ error: { message: "json_schema not supported" } }, status);
          }
          return jsonResponse({
            output: [
              { type: "message", content: [{ type: "output_text", text: '{"plan":"fallback"}' }] },
            ],
          });
        },
        { search: false, jsonSchema: schema, schemaName: "fbsi_plan_output" },
      );

      expect(payloads).toHaveLength(2);
      expect(payloads[0]!.text).toBeDefined();
      expect(payloads[1]!.text).toBeUndefined();
      expect(res.text).toBe('{"plan":"fallback"}');
    },
  );

  it("does NOT fall back when 400 error with jsonSchema is context_length_exceeded", async () => {
    let attempts = 0;
    await expect(
      runRespond(
        () => {
          attempts += 1;
          return jsonResponse({ error: { code: "context_length_exceeded" } }, 400);
        },
        {
          search: false,
          jsonSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
          schemaName: "fbsi_test",
        },
      ),
    ).rejects.toThrow(ComplexityError);
    expect(attempts).toBe(1);
  });

  it("propagates LlmHttpError with status and Retry-After on 429", async () => {
    const err = await runRespond(() =>
      jsonResponse({ error: { message: "rate limited" } }, 429, { "Retry-After": "12" }),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect((err as LlmHttpError).status).toBe(429);
    expect((err as LlmHttpError).retryAfter).toBe("12");
  });
});
