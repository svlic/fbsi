import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";
import { openSqliteStore } from "../src/adapters/storage/index.js";
import { calculateValuationFromDeps, composeReport } from "../src/engine/index.js";
import { exportReport } from "../src/exporters/index.js";
import {
  createSystemClock,
  type LlmPort,
  type MarketDataPort,
  type StorePort,
} from "../src/ports/index.js";
import { createApp } from "../src/server/app.js";
import type { JobRecord, ReportDoc, ValuationOutput } from "../src/shared/contracts.js";
import { DEFAULT_PROMPTS } from "../src/steps/index.js";
import { valuationNumbersEqual } from "../src/valuation/index.js";

const FIXTURES_DIR = path.resolve(process.cwd(), "fixtures/golden");
const LEGACY_DB_PATH = path.join(FIXTURES_DIR, "legacy_research.db");
const PIPELINE_ORACLE_PATH = path.join(FIXTURES_DIR, "pipeline_oracle.json");

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

interface PipelineSnapshot {
  id: string;
  description: string;
  job: JobRecord;
  d: Record<string, unknown>;
  report: ReportDoc;
}

interface PipelineOracle {
  meta: Record<string, unknown>;
  snapshots: PipelineSnapshot[];
}

const activeCleanups: Array<() => void> = [];

afterEach(() => {
  while (activeCleanups.length > 0) {
    const cleanup = activeCleanups.pop();
    cleanup?.();
  }
});

function createStubMarket(): MarketDataPort {
  const fail = (): never => {
    throw new Error("Unexpected live market data call in offline oracle test");
  };
  return {
    search: async () => fail(),
    fetchProfile: async () => fail(),
    fetchFinancials: async () => fail(),
    fetchPrices: async () => fail(),
    fetchPeers: async () => fail(),
    fetchConsensus: async () => fail(),
  };
}

function createStubLlm(): LlmPort {
  return {
    respond: async () => {
      throw new Error("Unexpected live LLM call in offline oracle test");
    },
  };
}

function openLegacyApp(): { app: ReturnType<typeof createApp>; store: StorePort } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fbsi-oracle-db-"));
  fs.copyFileSync(LEGACY_DB_PATH, path.join(dir, "research.db"));
  const clock = createSystemClock();
  const store = openSqliteStore(dir, clock, { defaultPrompts: DEFAULT_PROMPTS });
  activeCleanups.push(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const app = createApp({
    store,
    market: createStubMarket(),
    llm: createStubLlm(),
    clock,
  });
  return { app, store };
}

function countReportCharts(report: ReportDoc): number {
  let count = 0;
  for (const section of report.sections) {
    for (const table of section.tables ?? []) {
      if (table.chart?.values?.length) count += 1;
      for (const c of table.charts ?? []) {
        if (c.values?.length) count += 1;
      }
    }
    if (section.chart?.values?.length) count += 1;
    for (const c of section.charts ?? []) {
      if (c.values?.length) count += 1;
    }
  }
  return count;
}

function countPairedTableCharts(report: ReportDoc): number {
  let count = 0;
  for (const section of report.sections) {
    for (const table of section.tables ?? []) {
      if (table.chart?.values?.length) count += 1;
      for (const c of table.charts ?? []) {
        if (c.values?.length) count += 1;
      }
    }
  }
  return count;
}

async function assertValidDocx(
  bytes: Uint8Array,
  expectedPngCount: number,
  expectedTitleFragment: string,
  requirePrimaryInBody: boolean,
): Promise<void> {
  const zip = await JSZip.loadAsync(bytes);
  const docXml = await zip.file("word/document.xml")?.async("string");
  expect(docXml).toBeDefined();
  if (requirePrimaryInBody) {
    expect(docXml).toContain("3361A9");
  }
  expect(docXml).not.toContain("00857A");
  expect(docXml).not.toContain("FBS AI Bot");
  expect(docXml).toContain(expectedTitleFragment);

  const headerFiles = Object.keys(zip.files).filter((name) => name.startsWith("word/header"));
  expect(headerFiles.length).toBeGreaterThan(0);
  const headerXml = (await zip.file(headerFiles[0])?.async("string")) ?? "";
  expect(headerXml).toContain("FBSI");
  expect(headerXml).toContain("3361A9");
  expect(headerXml).not.toContain("00857A");
  expect(headerXml).not.toContain("FBS AI Bot");

  const mediaPngs = Object.keys(zip.files).filter(
    (name) => name.startsWith("word/media/") && name.endsWith(".png"),
  );
  expect(mediaPngs.length).toBe(expectedPngCount);
  for (const pngName of mediaPngs) {
    const pngBytes = await zip.file(pngName)?.async("uint8array");
    expect(pngBytes?.slice(0, 4)).toEqual(PNG_MAGIC);
    expect(pngBytes?.byteLength).toBeGreaterThan(2000);
  }
}

describe("Legacy SQLite DB E2E Backward Compatibility", () => {
  it("loads all 5 historical jobs, legacy settings, and 2 prompt overrides via HTTP API", async () => {
    const { app } = openLegacyApp();

    const jobsRes = await app.request("/api/jobs");
    expect(jobsRes.status).toBe(200);
    const jobs = (await jobsRes.json()) as Array<{ id: string; symbol: string; status: string }>;
    const jobIds = jobs.map((j) => j.id).sort();
    expect(jobIds).toEqual(
      [
        "legacy_v1_completed",
        "legacy_v1_failed_news",
        "legacy_cycle_non_outlook",
        "partial_with_prev_and_response_id",
        "modern_v2_completed",
      ].sort(),
    );

    const settingsRes = await app.request("/api/settings");
    expect(settingsRes.status).toBe(200);
    const settings = (await settingsRes.json()) as Record<string, unknown>;
    expect(settings.base).toBe("https://api.example.com/v1");
    expect(settings.model).toBe("gpt-5.4");
    expect(settings.configured).toBe(true);
    expect(settings.background).toBe(true);
    expect(settings.concurrency).toBe(3);
    expect(settings.timeout).toBe(300);
    expect(settings.retries).toBe(1);
    expect(settings.secret).toBeUndefined();

    const promptsRes = await app.request("/api/prompts");
    expect(promptsRes.status).toBe(200);
    const promptsBody = (await promptsRes.json()) as {
      items: Array<{ key: string; customized: boolean; value: string }>;
    };
    const customized = promptsBody.items.filter((item) => item.customized);
    expect(customized.map((item) => item.key).sort()).toEqual(["rules.shared", "step.plan.focus"]);
    expect(customized.find((i) => i.key === "step.plan.focus")?.value).toBe(
      "聚焦核心盈利驱动与同业可比边界。",
    );
    expect(customized.find((i) => i.key === "rules.shared")?.value).toContain(
      "优先核对原始 10-Q/10-K。",
    );
  });

  it.each([
    {
      id: "legacy_v1_completed",
      titleFragment: "AAPL",
      expectedCharts: 0,
      hasEditorialBody: false,
    },
    {
      id: "legacy_cycle_non_outlook",
      titleFragment: "CYC1",
      expectedCharts: 6,
      hasEditorialBody: true,
    },
    {
      id: "modern_v2_completed",
      titleFragment: "ORCL",
      expectedCharts: 8,
      hasEditorialBody: true,
    },
  ])(
    "exports $id in html, docx, md and rejects pdf with 422",
    async ({ id, titleFragment, expectedCharts, hasEditorialBody }) => {
      const { app } = openLegacyApp();

      // HTML export
      const htmlRes = await app.request(`/api/jobs/${id}/export/html`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      const html = await htmlRes.text();
      expect(html).toContain("FBSI");
      expect(html).toContain("@media print");
      expect(html).toContain(titleFragment);
      expect(html).not.toContain("FBS AI Bot");
      expect(html).not.toContain("data:image/png;base64,");
      if (expectedCharts > 0) {
        expect(html).toContain("<svg");
        expect((html.match(/<svg /g) ?? []).length).toBe(expectedCharts);
      }

      // DOCX export
      const docxRes = await app.request(`/api/jobs/${id}/export/docx`);
      expect(docxRes.status).toBe(200);
      expect(docxRes.headers.get("content-type")).toContain(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      );
      const docxBytes = new Uint8Array(await docxRes.arrayBuffer());
      await assertValidDocx(docxBytes, expectedCharts, titleFragment, hasEditorialBody);

      // Markdown export
      const mdRes = await app.request(`/api/jobs/${id}/export/md`);
      expect(mdRes.status).toBe(200);
      expect(mdRes.headers.get("content-type")).toContain("text/markdown");
      const md = await mdRes.text();
      expect(md).toContain(titleFragment);
      expect(md).not.toContain("FBS AI Bot");

      // Legacy PDF export must be rejected with 422
      const pdfRes = await app.request(`/api/jobs/${id}/export/pdf`);
      expect(pdfRes.status).toBe(422);
    },
  );

  it("exports previous_report HTML and protects pending response_id with 409 on retry", async () => {
    const { app, store } = openLegacyApp();

    const prevHtmlRes = await app.request(
      "/api/jobs/partial_with_prev_and_response_id/export/html?previous=true",
    );
    expect(prevHtmlRes.status).toBe(200);
    const prevHtml = await prevHtmlRes.text();
    expect(prevHtml).toContain("FBSI");
    expect(prevHtml).toContain("@media print");
    expect(prevHtml).toContain("BIOX");
    expect(prevHtml).not.toContain("FBS AI Bot");

    // In this legacy fixture, `peers` & `consensus` are Partial while `financials` is Completed;
    // retrying a Completed step returns 400, while retrying a Partial upstream step (`peers`)
    // or the Partial job itself returns 409 to protect downstream `review`'s pending response_id.
    const completedStepRes = await app.request(
      "/api/jobs/partial_with_prev_and_response_id/retry?step=financials",
      { method: "POST" },
    );
    expect(completedStepRes.status).toBe(400);

    const partialStepRes = await app.request(
      "/api/jobs/partial_with_prev_and_response_id/retry?step=peers",
      { method: "POST" },
    );
    expect(partialStepRes.status).toBe(409);
    const partialStepBody = (await partialStepRes.json()) as { detail: string };
    expect(partialStepBody.detail).toContain("后台请求");

    const wholeJobRetryRes = await app.request(
      "/api/jobs/partial_with_prev_and_response_id/retry",
      { method: "POST" },
    );
    expect(wholeJobRetryRes.status).toBe(409);

    // Verify pending response_id was NOT mutated
    const persisted = store.getJob("partial_with_prev_and_response_id");
    expect(persisted?.status).toBe("Partial");
    const reviewUnits = persisted?.steps.review?.units ?? [];
    expect(reviewUnits.some((u) => u.response_id === "resp_pending_bg_001")).toBe(true);
  });

  it("redacts legacy API key in TraceBundle export", async () => {
    const { app } = openLegacyApp();
    const traceRes = await app.request("/api/jobs/modern_v2_completed/trace");
    expect(traceRes.status).toBe(200);
    const traceText = await traceRes.text();
    expect(traceText).not.toContain("sk-legacy-oracle-test-key");
  });
});

describe("Pipeline Oracle E2E Cross-Language Parity (ORCL, MU, REGB, BIOX)", () => {
  const oracle = JSON.parse(fs.readFileSync(PIPELINE_ORACLE_PATH, "utf-8")) as PipelineOracle;

  it("contains all 4 golden snapshots", () => {
    expect(oracle.snapshots.map((s) => s.job.symbol)).toEqual(["ORCL", "MU", "REGB", "BIOX"]);
  });

  for (const snapshot of oracle.snapshots) {
    const symbol = snapshot.job.symbol;
    const expected = snapshot.report;
    const expectedSubsections = expected.sections.reduce(
      (sum, sec) => sum + (sec.subsections?.length ?? 0),
      0,
    );
    const expectedCharts = countReportCharts(expected);
    const expectedPairedTableCharts = countPairedTableCharts(expected);
    const expectedPairedSections = expected.sections.filter(
      (sec) => Boolean(sec.chart) && (sec.charts?.length ?? 0) > 0,
    ).length;

    it(`recomputes valuation, composes report, and exports html/docx/md cleanly for ${symbol} (${snapshot.id})`, async () => {
      // 1. Deterministic valuation parity against Python golden oracle
      const storedValuation = snapshot.d.valuation as ValuationOutput;
      const computedValuation = calculateValuationFromDeps(snapshot.d);
      expect(valuationNumbersEqual(computedValuation, storedValuation)).toBe(true);

      // 2. Compose ReportDoc
      const composed = composeReport(snapshot.job, {
        ...snapshot.d,
        valuation: computedValuation,
      });

      expect(composed.schemaVersion).toBe(2);
      expect(composed.title).toBe(expected.title);
      expect(composed.sections.length).toBe(expected.sections.length);
      expect(Object.keys(composed.citations).length).toBe(Object.keys(expected.citations).length);

      const actualSubsections = composed.sections.reduce(
        (sum, sec) => sum + (sec.subsections?.length ?? 0),
        0,
      );
      expect(actualSubsections).toBe(expectedSubsections);

      const actualCharts = countReportCharts(composed);
      expect(actualCharts).toBe(expectedCharts);
      expect(countPairedTableCharts(composed)).toBe(expectedPairedTableCharts);

      const actualPairedSections = composed.sections.filter(
        (sec) => Boolean(sec.chart) && (sec.charts?.length ?? 0) > 0,
      ).length;
      expect(actualPairedSections).toBe(expectedPairedSections);

      // 3. Export all 3 formats (html, docx, md)
      const htmlBytes = await exportReport(composed, "html");
      const html = new TextDecoder().decode(htmlBytes);
      expect(html).toContain("FBSI");
      expect(html).toContain("@media print");
      expect(html).toContain("<svg ");
      expect(html).toContain(symbol);
      expect(html).not.toContain("FBS AI Bot");
      expect(html).not.toContain("data:image/png;base64,");
      expect((html.match(/<svg /g) ?? []).length).toBe(expectedCharts);

      const docxBytes = await exportReport(composed, "docx");
      await assertValidDocx(docxBytes, expectedCharts, symbol, true);

      const mdBytes = await exportReport(composed, "md");
      const md = new TextDecoder().decode(mdBytes);
      expect(md).toContain(composed.title);
      expect(md).toContain(symbol);
      expect(md).not.toContain("FBS AI Bot");
      expect(md.length).toBeGreaterThan(1000);
    });
  }
});
