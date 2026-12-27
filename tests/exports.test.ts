import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { exportReport } from "../src/exporters/index.js";
import type { ReportDoc } from "../src/shared/index.js";

function makeBaseReport(): ReportDoc {
  return {
    title: "公司深度研究",
    subtitle: "数据截止 2026-01-15",
    mock: true,
    citations: {},
    sections: [
      {
        title: "估值分析",
        text: "谨慎观察，折现率为 8.25% 。",
        tables: [
          {
            title: "情景分析",
            rows: [
              ["情景", "估值"],
              ["基准", "1,234.50"],
            ],
          },
        ],
        chart: {
          title: "现金流",
          labels: ["去年", "今年"],
          values: [-13.75, 41.25],
        },
      },
    ],
  };
}

describe("exportReport", () => {
  it.each(["html", "md", "docx"] as const)("renders core report content in %s", async (fmt) => {
    const report = makeBaseReport();
    const bytes = await exportReport(report, fmt);
    expect(bytes.byteLength).toBeGreaterThan(0);

    let text: string;
    if (fmt === "docx") {
      const zip = await JSZip.loadAsync(bytes);
      const docXml = await zip.file("word/document.xml")?.async("string");
      expect(docXml).toBeDefined();
      text = docXml ?? "";
      // Verify 2 tables (scenario table + chart data table for non-headline report)
      expect((text.match(/<w:tbl>/g) ?? []).length).toBe(2);
      // Verify embedded PNG chart exists and starts with PNG signature
      const mediaPngs = Object.keys(zip.files).filter(
        (name) => name.startsWith("word/media/") && name.endsWith(".png"),
      );
      expect(mediaPngs.length).toBe(1);
      const pngBytes = await zip.file(mediaPngs[0])?.async("uint8array");
      expect(pngBytes?.slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
      expect(pngBytes?.byteLength).toBeGreaterThan(2000);
    } else {
      text = new TextDecoder().decode(bytes);
    }

    for (const fragment of [
      "模拟数据",
      "2026-01-15",
      "谨慎观察",
      "8.25%",
      "1,234.50",
      "现金流",
      "-13.75",
      "41.25",
    ]) {
      expect(text).toContain(fragment);
    }
  });

  it("renders editorial report with FBSI branding, inline SVG, print CSS, and unified #3361A9 color", async () => {
    const report = makeBaseReport();
    report.headline = "盈利承压";
    const section = report.sections[0];
    section.kicker = "03 现金流";
    section.subsections = [{ title: "细分观察[1]", text: "自由现金流波动较大[1]。" }];
    section.tables[0].note = "来源：年报";
    section.tables[0].after = "估值仍有压力。";
    const url = "https://example.org/report?q=1&y=2";
    report.sections.push({
      title: "数据来源",
      kind: "sources",
      text: `年报 · ${url}\n风险 · javascript:alert(1)`,
      tables: [],
    });

    // HTML checks
    const html = new TextDecoder().decode(await exportReport(report, "html"));
    expect(html).toContain("FBSI");
    expect(html).not.toContain("FBS AI Bot");
    expect(html).toContain("@media print");
    expect(html).toContain("@page");
    expect(html).toContain("<svg ");
    expect(html).not.toContain("data:image/png;base64,");
    expect(html).toContain("<details><summary>查看图表数据</summary>");
    expect(html).toContain('<a href="https://example.org/report?q=1&amp;y=2">example.org</a>');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain("01\u3000估值分析");
    expect(html).toContain("细分观察<sup>[1]</sup>");

    const orderedLabels = [
      "公司深度研究",
      "盈利承压",
      "数据截止",
      "03 现金流",
      "估值分析",
      "细分观察",
      "情景分析",
      "来源：年报",
      "估值仍有压力",
    ];
    const positions = orderedLabels.map((lbl) => html.indexOf(lbl));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    // DOCX checks
    const docxBytes = await exportReport(report, "docx");
    const zip = await JSZip.loadAsync(docxBytes);
    const docXml = (await zip.file("word/document.xml")?.async("string")) ?? "";
    const relsXml = (await zip.file("word/_rels/document.xml.rels")?.async("string")) ?? "";
    const headerFiles = Object.keys(zip.files).filter((f) => f.startsWith("word/header"));
    const headerXml = headerFiles.length
      ? ((await zip.file(headerFiles[0])?.async("string")) ?? "")
      : "";

    // Unified Fenbushi primary #3361A9 instead of legacy #00857A
    expect(docXml).toContain("3361A9");
    expect(docXml).not.toContain("00857A");
    expect(headerXml).toContain("FBSI");
    expect(headerXml).not.toContain("FBS AI Bot");
    // Editorial report omits raw chart table below image (only 1 table: scenario table)
    expect((docXml.match(/<w:tbl>/g) ?? []).length).toBe(1);
    expect(docXml).toContain("<w:cantSplit");
    expect(docXml).toContain("<w:tblHeader");
    // External hyperlink for valid https URL only (not javascript:)
    expect(relsXml).toContain("https://example.org/report?q=1&amp;y=2");
    expect(relsXml).not.toContain("javascript:");

    // Markdown checks
    const md = new TextDecoder().decode(await exportReport(report, "md"));
    expect(md).toContain("**盈利承压**");
    expect(md).toContain("**03 现金流**");
    expect(md).toContain("### 细分观察\\[1\\]");
    expect(md).toContain("*来源：年报*");
    expect(md).toContain("估值仍有压力。");
  });

  it("renders superscript citations in prose/tables without changing bibliography", async () => {
    const report = makeBaseReport();
    report.sections[0].text = "增长[13][12]，仍需验证。[6]";
    report.sections[0].tables[0].rows[1][0] = "基准[6]";
    report.sections.push({
      title: "数据来源",
      kind: "sources",
      text: "[6] 程序复算",
      tables: [],
    });

    const html = new TextDecoder().decode(await exportReport(report, "html"));
    expect(html).toContain("增长<sup>[13]</sup><sup>[12]</sup>");
    expect(html).toContain("基准<sup>[6]</sup>");
    expect(html).not.toContain("<sup>[6]</sup> 程序复算");

    const md = new TextDecoder().decode(await exportReport(report, "md"));
    expect(md).toContain("增长\\[13\\]\\[12\\]");

    const zip = await JSZip.loadAsync(await exportReport(report, "docx"));
    const docXml = (await zip.file("word/document.xml")?.async("string")) ?? "";
    expect(docXml).toContain('w:val="superscript"');
    expect(docXml).toContain("[13]");
    expect(docXml).toContain("[6] 程序复算");
  });

  it("renders signed relative bars for single-series charts", async () => {
    const report = makeBaseReport();
    const html = new TextDecoder().decode(await exportReport(report, "html"));
    expect(html).toContain('class="negative" style="margin-left:0.0000%;width:25.0000%"');
    expect(html).toContain("margin-left:25.0000%;width:75.0000%");

    report.sections[0].chart!.values = [0, 0];
    const zeroHtml = new TextDecoder().decode(await exportReport(report, "html"));
    expect(zeroHtml.split("width:0.0000%").length - 1).toBe(2);
  });

  it("renders multi-series, candles, and waterfall charts across HTML, DOCX, and MD", async () => {
    const report = makeBaseReport();
    report.sections[0].chart = undefined;
    report.sections[0].charts = [
      {
        title: "利润率（%）",
        name: "毛利率",
        labels: ["2024", "2025", "2026"],
        values: [12, 20, 18],
        series: [{ name: "净利率", values: [-3, 0, 6] }],
      },
      {
        title: "日K",
        kind: "candles",
        labels: ["05-12", "05-13", "05-14"],
        values: [16, 12, 14],
        series: [{ values: [12, 16, 14] }, { values: [20, 18, 16] }, { values: [10, 11, 12] }],
      },
      {
        title: "现金流",
        kind: "waterfall",
        labels: ["期初", "增加", "减少", "期末"],
        values: [60, 40, -20, 80],
      },
    ];

    const html = new TextDecoder().decode(await exportReport(report, "html"));
    expect((html.match(/<svg /g) ?? []).length).toBe(3);

    const md = new TextDecoder().decode(await exportReport(report, "md"));
    expect(md).toContain("| 项目 | 毛利率 | 净利率 |");
    expect(md).toContain("| 项目 | 收盘 | 开盘 | 最高 | 最低 |");
    expect(md).toContain("| 减少 | -20 |");

    const zip = await JSZip.loadAsync(await exportReport(report, "docx"));
    const pngFiles = Object.keys(zip.files).filter(
      (f) => f.startsWith("word/media/") && f.endsWith(".png"),
    );
    expect(pngFiles.length).toBe(3);
    for (const file of pngFiles) {
      const png = await zip.file(file)?.async("uint8array");
      expect(png?.slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
      expect(png?.byteLength).toBeGreaterThan(2000);
    }
  });

  it("applies heatmap fills only to numeric body cells", async () => {
    const report = makeBaseReport();
    const table = report.sections[0].tables[0];
    table.rows = [
      ["折现率", "1", "2"],
      ["100", "-2,000%", "—"],
      ["200", "0%", "1,234.50"],
    ];

    const plainHtml = new TextDecoder().decode(await exportReport(report, "html"));
    expect(plainHtml).not.toContain('<td style="background:');

    table.heatmap = true;
    const heatHtml = new TextDecoder().decode(await exportReport(report, "html"));
    expect(heatHtml.split('<td style="background:').length - 1).toBe(3);
    expect(heatHtml).toContain(">-2,000%</td>");
    expect(heatHtml).toContain(">0%</td>");
    expect(heatHtml).toContain("<td>100</td>");
    expect(heatHtml).toContain("<td>—</td>");

    const zip = await JSZip.loadAsync(await exportReport(report, "docx"));
    const docXml = (await zip.file("word/document.xml")?.async("string")) ?? "";
    expect(docXml).toContain('w:fill="F9C9B9"');
    expect(docXml).toContain('w:fill="99DACA"');
  });

  it("escapes untrusted XSS payloads and preserves safety in HTML, MD, and DOCX", async () => {
    const report = makeBaseReport();
    report.mock = false;
    report.title = "</title><script>alert(1)</script>";
    report.headline = "<script>";
    const section = report.sections[0];
    section.kicker = "<script>";
    section.tables[0].note = "<script>";
    section.tables[0].after = "<script>";
    section.text = "![x](file:///private)";
    section.tables[0].rows[1][0] = "A|B\nC";
    section.chart!.labels[0] = '<img src="file:///private">';

    const html = new TextDecoder().decode(await exportReport(report, "html"));
    const md = new TextDecoder().decode(await exportReport(report, "md"));

    for (const output of [html, md]) {
      expect(output).not.toContain("模拟数据");
      expect(output).not.toContain("<script>");
      expect(output).not.toContain("<img ");
      expect(output).toContain("&lt;img");
    }
    expect(md).toContain("!\\[x\\]");
    expect(md).toContain("A\\|B C");

    const zip = await JSZip.loadAsync(await exportReport(report, "docx"));
    const docXml = (await zip.file("word/document.xml")?.async("string")) ?? "";
    expect(docXml).toContain("&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("sanitizes XML-invalid control characters without mutating input report", async () => {
    const report = makeBaseReport();
    report.title = "研\x00究📊";
    report.subtitle += "\x01";
    const section = report.sections[0];
    section.title += "\x1f";
    section.text = "风险\t提示\n第\ud800二段";
    section.tables[0].title += "\uffff";
    section.tables[0].rows[1][0] = "基\x0b准";
    section.chart!.title += "\ufffe";
    section.chart!.labels[0] = "去\x08年";

    for (const fmt of ["html", "md", "docx"] as const) {
      const bytes = await exportReport(report, fmt);
      expect(report.title).toBe("研\x00究📊");
      const text =
        fmt === "docx"
          ? ((await (await JSZip.loadAsync(bytes)).file("word/document.xml")?.async("string")) ??
            "")
          : new TextDecoder().decode(bytes);
      for (const fragment of ["研\ufffd究📊", "第\ufffd二段", "基\ufffd准", "去\ufffd年"]) {
        expect(text).toContain(fragment);
      }
    }
  });

  it("rejects invalid chart series and unsupported formats including pdf", async () => {
    const report = makeBaseReport();
    await expect(exportReport(report, "pdf")).rejects.toThrow("不支持的导出格式");
    await expect(exportReport(report, "exe")).rejects.toThrow("不支持的导出格式");

    report.sections[0].chart!.series = [{ name: "B", values: [Number.NaN, 2] }];
    await expect(exportReport(report, "html")).rejects.toThrow();
  });

  it("applies mixed wrapping class to wide descriptive tables in HTML export", async () => {
    const report = makeBaseReport();
    report.sections[0].tables.push({
      slot: "technicals",
      title: "已收盘日线（USD）",
      rows: [
        ["指标", "数值", "与现价或历史比较"],
        ["20 日均线", "470.00", "较 20 日均线高 +2.36%，节前提前收盘半日市需待完整交易日复核"],
      ],
    });
    const html = new TextDecoder().decode(await exportReport(report, "html"));
    expect(html).toContain('<table class="mixed">');
    expect(html).toContain(".mixed :is(th, td)");
  });
});
