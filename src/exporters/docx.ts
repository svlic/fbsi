/**
 * Declarative Word (DOCX) report generator using `docx` v9 and `@resvg/resvg-wasm`
 * to rasterize the exact same SVG charts from `src/shared/charts.ts`.
 * Uses the unified Fenbushi color palette (`#3361A9` primary, `#13314C` / `#193A54` navy).
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import {
  AlignmentType,
  BorderStyle,
  convertMillimetersToTwip,
  Document,
  ExternalHyperlink,
  Footer,
  Header,
  HeadingLevel,
  ImageRun,
  Packer,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  WidthType,
} from "docx";
import type { ChartSpec, ReportDoc, ReportSection, TableBlock } from "../shared/index.js";
import {
  BRAND_DISCLAIMER,
  BRAND_SHORT,
  BRAND_TAGLINE,
  chartToTableRows,
  cleanText,
  computeHeatmap,
  heatmapKey,
  MOCK_BANNER,
  parseSourceLine,
  renderChartSvg,
  splitCitationSegments,
  stripHexHash,
  THEME_COLORS,
  validateChart,
} from "../shared/index.js";

const PRIMARY_HEX = stripHexHash(THEME_COLORS.primary);
const NAVY_HEX = stripHexHash(THEME_COLORS.navy);
const NAVY_TABLE_HEX = stripHexHash(THEME_COLORS.navyTable);
const INK_HEX = stripHexHash(THEME_COLORS.ink);
const MUTED_HEX = stripHexHash(THEME_COLORS.muted);
const MUTED_LIGHT_HEX = stripHexHash(THEME_COLORS.mutedLight);
const GRID_HEX = stripHexHash(THEME_COLORS.grid);
const ALERT_HEX = stripHexHash(THEME_COLORS.accentAlert);

const FONT_CONFIG = {
  ascii: "Calibri",
  hAnsi: "Calibri",
  eastAsia: "微软雅黑",
  cs: "Calibri",
};

const PAGE_CONTENT_MM = 174; // A4 210mm - 2 * 18mm margin
const IMAGE_WIDTH_PX = Math.round((PAGE_CONTENT_MM / 25.4) * 96);

let wasmInitPromise: Promise<void> | null = null;
let cachedFontBytes: Uint8Array | null = null;

function resolveCjkFontPath(): string {
  const envOverride = process.env.CHART_FONT_PATH;
  if (envOverride && fs.existsSync(envOverride)) {
    return envOverride;
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, "../assets/fonts/cjk.otf"),
    path.resolve(moduleDir, "../../src/assets/fonts/cjk.otf"),
    path.resolve(moduleDir, "../../assets/fonts/cjk.otf"),
    path.resolve(process.cwd(), "src/assets/fonts/cjk.otf"),
    path.resolve(process.cwd(), "dist/assets/fonts/cjk.otf"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`找不到图表 CJK 字体文件（cjk.otf），已检查：${candidates.join(", ")}`);
}

async function ensureResvgReady(): Promise<Uint8Array> {
  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      const req = createRequire(import.meta.url);
      const wasmPath = req.resolve("@resvg/resvg-wasm/index_bg.wasm");
      await initWasm(fs.readFileSync(wasmPath));
    })().catch((err) => {
      wasmInitPromise = null;
      throw err;
    });
  }
  await wasmInitPromise;
  if (!cachedFontBytes) {
    const fontPath = resolveCjkFontPath();
    cachedFontBytes = new Uint8Array(fs.readFileSync(fontPath));
  }
  return cachedFontBytes;
}

async function rasterizeChart(
  chart: ChartSpec,
): Promise<{ png: Uint8Array; width: number; height: number }> {
  const svg = renderChartSvg(chart, { width: 760, plotHeight: 210 });
  const fontBytes = await ensureResvgReady();
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: 1440 },
    font: {
      fontBuffers: [fontBytes],
      defaultFontFamily: "Unifont",
      sansSerifFamily: "Unifont",
    },
  });
  const rendered = resvg.render();
  const png = rendered.asPng();
  const heightPx = Math.max(120, Math.round((IMAGE_WIDTH_PX * rendered.height) / rendered.width));
  return { png, width: IMAGE_WIDTH_PX, height: heightPx };
}

function citedRuns(
  text: string,
  sizePt = 10,
  options?: { header?: boolean; bold?: boolean },
): TextRun[] {
  const header = options?.header ?? false;
  const bold = options?.bold ?? header;
  return splitCitationSegments(text, "numeric").map((seg) => {
    const isCite = seg.kind === "citation";
    const pt = isCite ? Math.min(sizePt, 9) : sizePt;
    return new TextRun({
      text: isCite ? seg.raw : seg.text,
      font: FONT_CONFIG,
      size: Math.round(pt * 2),
      bold,
      superScript: isCite,
      color: header ? "FFFFFF" : isCite ? MUTED_LIGHT_HEX : INK_HEX,
    });
  });
}

function firstColWidthPercent(rows: string[][], narrative?: boolean): number {
  const cols = rows[0]?.length ?? 1;
  if (cols <= 1) return 100;
  if (narrative) return 18;
  let maxUnits = 0;
  for (const row of rows) {
    let units = 0;
    for (const ch of String(row[0] ?? "")) {
      units += ch.charCodeAt(0) <= 0x7f ? 1 : 2;
    }
    if (units > maxUnits) maxUnits = units;
  }
  return Math.min(cols <= 3 ? 48 : 30, Math.max(100 / cols, maxUnits + 3));
}

function buildTable(
  rows: string[][],
  options: { narrative?: boolean; heatmap?: boolean; hasNote?: boolean },
): Table {
  const cols = rows[0]?.length ?? 1;
  const firstMm = (PAGE_CONTENT_MM * firstColWidthPercent(rows, options.narrative)) / 100;
  const restMm = cols > 1 ? (PAGE_CONTENT_MM - firstMm) / (cols - 1) : 0;
  const colTwips = Array.from({ length: cols }, (_, i) =>
    Math.round(convertMillimetersToTwip(i === 0 ? firstMm : restMm)),
  );
  const fills = options.heatmap
    ? computeHeatmap({ rows, heatmap: true })
    : new Map<string, string>();
  const fontSize = cols >= 7 ? 8 : 9;

  const tableRows = rows.map((row, j) => {
    const isHeader = j === 0;
    const isLastWithNote = j === rows.length - 1 && Boolean(options.hasNote);
    const cells = row.map((cellVal, i) => {
      const rawFill = isHeader ? NAVY_TABLE_HEX : fills.get(heatmapKey(j, i));
      const fillHex = rawFill ? stripHexHash(rawFill) : undefined;
      return new TableCell({
        width: { size: colTwips[i], type: WidthType.DXA },
        shading: fillHex ? { type: ShadingType.CLEAR, color: "auto", fill: fillHex } : undefined,
        margins: { top: 45, bottom: 45, left: 90, right: 90 },
        borders: {
          top: { style: BorderStyle.NONE, size: 0, color: "FFFFFF" },
          left: { style: BorderStyle.NONE, size: 0, color: "FFFFFF" },
          right: { style: BorderStyle.NONE, size: 0, color: "FFFFFF" },
          bottom: { style: BorderStyle.SINGLE, size: 4, color: GRID_HEX },
        },
        children: [
          new Paragraph({
            alignment: i > 0 && !options.narrative ? AlignmentType.RIGHT : AlignmentType.LEFT,
            keepNext: isHeader || isLastWithNote,
            spacing: { line: 276, before: 40, after: 40 },
            children: citedRuns(String(cellVal ?? ""), fontSize, { header: isHeader }),
          }),
        ],
      });
    });

    return new TableRow({
      cantSplit: true,
      tableHeader: isHeader,
      children: cells,
    });
  });

  return new Table({
    width: { size: Math.round(convertMillimetersToTwip(PAGE_CONTENT_MM)), type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: colTwips,
    rows: tableRows,
  });
}

function isSourcesSection(section: ReportSection): boolean {
  return (
    section.kind === "sources" ||
    section.title === "数据来源" ||
    (section.kicker ?? "").includes("数据来源")
  );
}

type SectionBlock =
  { kind: "table"; table: TableBlock } | { kind: "chart"; chart: ChartSpec; rows: string[][] };

function collectSectionBlocks(section: ReportSection): SectionBlock[] {
  const blocks: SectionBlock[] = [];
  const pushChart = (chart: ChartSpec | undefined) => {
    if (!chart?.values?.length) return;
    validateChart(chart);
    blocks.push({ kind: "chart", chart, rows: chartToTableRows(chart) });
  };
  for (const table of section.tables ?? []) {
    if (table.rows && table.rows.length > 0) {
      blocks.push({ kind: "table", table });
    }
    pushChart(table.chart);
    for (const c of table.charts ?? []) pushChart(c);
  }
  pushChart(section.chart);
  for (const c of section.charts ?? []) pushChart(c);
  return blocks;
}

/**
 * Render a ReportDoc into a valid Word (.docx) binary Uint8Array.
 */
export async function renderDocx(report: ReportDoc): Promise<Uint8Array> {
  const cleaned = cleanText(report);
  const children: Array<Paragraph | Table> = [];

  // Document Title block
  children.push(
    new Paragraph({
      heading: HeadingLevel.TITLE,
      keepNext: true,
      spacing: { line: 252, before: 0, after: 100 },
      children: [
        new TextRun({
          text: cleaned.title,
          font: FONT_CONFIG,
          size: 46,
          bold: true,
          color: NAVY_HEX,
        }),
      ],
    }),
  );

  if (cleaned.headline) {
    children.push(
      new Paragraph({
        keepNext: true,
        spacing: { line: 264, before: 0, after: 100 },
        children: [
          new TextRun({
            text: cleaned.headline,
            font: FONT_CONFIG,
            size: 28,
            bold: true,
            color: PRIMARY_HEX,
          }),
        ],
      }),
    );
  }

  children.push(
    new Paragraph({
      spacing: { line: 276, before: 0, after: 60 },
      children: [
        new TextRun({
          text: cleaned.subtitle,
          font: FONT_CONFIG,
          size: 16,
          color: MUTED_HEX,
        }),
      ],
    }),
  );

  if (cleaned.mock) {
    children.push(
      new Paragraph({
        spacing: { line: 276, before: 40, after: 100 },
        children: [
          new TextRun({
            text: MOCK_BANNER,
            font: FONT_CONFIG,
            size: 20,
            bold: true,
            color: ALERT_HEX,
          }),
        ],
      }),
    );
  }

  for (let idx = 0; idx < cleaned.sections.length; idx++) {
    const section = cleaned.sections[idx];
    const index = idx + 1;
    const sources = isSourcesSection(section);
    const topic =
      index > 1 &&
      (index === 2 ||
        sources ||
        Boolean(section.kicker) ||
        section.title.startsWith("附录") ||
        section.kind === "appendix");
    const secTitle = section.kicker
      ? section.title
      : `${String(index).padStart(2, "0")}\u3000${section.title}`;

    if (section.kicker) {
      children.push(
        new Paragraph({
          pageBreakBefore: topic,
          keepNext: true,
          spacing: { line: 252, before: 120, after: 60 },
          children: [
            new TextRun({
              text: section.kicker,
              font: FONT_CONFIG,
              size: 19,
              bold: true,
              color: PRIMARY_HEX,
            }),
          ],
        }),
      );
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          keepNext: true,
          spacing: { line: 276, before: 0, after: 100 },
          children: [
            new TextRun({
              text: secTitle,
              font: FONT_CONFIG,
              size: 34,
              bold: true,
              color: NAVY_HEX,
            }),
          ],
        }),
      );
    } else {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          pageBreakBefore: topic,
          keepNext: true,
          spacing: { line: 276, before: 160, after: 100 },
          children: [
            new TextRun({
              text: secTitle,
              font: FONT_CONFIG,
              size: 34,
              bold: true,
              color: NAVY_HEX,
            }),
          ],
        }),
      );
    }

    for (const line of section.text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (!sources) {
        children.push(
          new Paragraph({
            spacing: { line: 324, before: 0, after: 100 },
            children: citedRuns(line, 10),
          }),
        );
        continue;
      }
      const parsed = parseSourceLine(line);
      const runs: Array<TextRun | ExternalHyperlink> = [
        new TextRun({
          text: parsed.label,
          font: FONT_CONFIG,
          size: 16,
          color: MUTED_HEX,
        }),
      ];
      if (parsed.url && parsed.host) {
        runs.push(
          new ExternalHyperlink({
            link: parsed.url,
            children: [
              new TextRun({
                text: parsed.host,
                font: FONT_CONFIG,
                size: 16,
                color: PRIMARY_HEX,
                underline: {},
              }),
            ],
          }),
        );
      }
      children.push(
        new Paragraph({
          keepLines: true,
          spacing: { line: 276, before: 0, after: 60 },
          children: runs,
        }),
      );
    }

    for (const sub of section.subsections ?? []) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_2,
          keepNext: true,
          spacing: { line: 276, before: 160, after: 80 },
          children: [
            new TextRun({
              text: sub.title,
              font: FONT_CONFIG,
              size: 23,
              bold: true,
              color: NAVY_HEX,
            }),
          ],
        }),
      );
      for (const line of sub.text.split(/\r?\n/)) {
        if (line.trim()) {
          children.push(
            new Paragraph({
              spacing: { line: 324, before: 0, after: 100 },
              children: citedRuns(line, 10),
            }),
          );
        }
      }
    }

    for (const block of collectSectionBlocks(section)) {
      if (block.kind === "table") {
        const { table } = block;
        if (table.title) {
          children.push(
            new Paragraph({
              heading: HeadingLevel.HEADING_2,
              keepNext: true,
              spacing: { line: 276, before: 160, after: 80 },
              children: [
                new TextRun({
                  text: table.title,
                  font: FONT_CONFIG,
                  size: 23,
                  bold: true,
                  color: NAVY_HEX,
                }),
              ],
            }),
          );
        }
        children.push(
          buildTable(table.rows, {
            narrative: table.narrative,
            heatmap: table.heatmap,
            hasNote: Boolean(table.note),
          }),
        );
        if (table.note) {
          children.push(
            new Paragraph({
              spacing: { line: 276, before: 60, after: 60 },
              children: citedRuns(table.note, 8),
            }),
          );
        }
        if (table.after) {
          children.push(
            new Paragraph({
              spacing: { line: 324, before: 80, after: 100 },
              children: citedRuns(table.after, 10),
            }),
          );
        }
      } else {
        const { chart, rows } = block;
        if (chart.title) {
          children.push(
            new Paragraph({
              heading: HeadingLevel.HEADING_2,
              keepNext: true,
              spacing: { line: 276, before: 160, after: 80 },
              children: [
                new TextRun({
                  text: chart.title,
                  font: FONT_CONFIG,
                  size: 23,
                  bold: true,
                  color: NAVY_HEX,
                }),
              ],
            }),
          );
        }
        const { png, width, height } = await rasterizeChart(chart);
        children.push(
          new Paragraph({
            spacing: { line: 240, before: 40, after: 80 },
            children: [
              new ImageRun({
                type: "png",
                data: png,
                transformation: { width, height },
              }),
            ],
          }),
        );
        if (!cleaned.headline) {
          children.push(buildTable(rows, {}));
        }
      }
    }
  }

  const doc = new Document({
    creator: BRAND_SHORT,
    title: cleaned.title,
    styles: {
      default: {
        document: {
          run: {
            font: FONT_CONFIG,
            size: 20,
            color: INK_HEX,
          },
          paragraph: {
            spacing: { line: 324, after: 100 },
          },
        },
      },
    },
    sections: [
      {
        properties: {
          page: {
            size: {
              width: convertMillimetersToTwip(210),
              height: convertMillimetersToTwip(297),
            },
            margin: {
              top: convertMillimetersToTwip(18),
              bottom: convertMillimetersToTwip(18),
              left: convertMillimetersToTwip(18),
              right: convertMillimetersToTwip(18),
              header: convertMillimetersToTwip(10),
              footer: convertMillimetersToTwip(10),
            },
          },
        },
        headers: {
          default: new Header({
            children: [
              new Paragraph({
                children: [
                  new TextRun({
                    text: `${cleaned.title}　/　`,
                    font: FONT_CONFIG,
                    size: 17,
                    color: MUTED_HEX,
                  }),
                  new TextRun({
                    text: `${BRAND_SHORT} ${BRAND_TAGLINE}`,
                    font: FONT_CONFIG,
                    size: 17,
                    bold: true,
                    color: PRIMARY_HEX,
                  }),
                ],
              }),
            ],
          }),
        },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({
                    text: `${BRAND_DISCLAIMER}　 /　 `,
                    font: FONT_CONFIG,
                    size: 18,
                    color: MUTED_HEX,
                  }),
                  new TextRun({
                    children: [PageNumber.CURRENT],
                    font: FONT_CONFIG,
                    size: 18,
                    color: MUTED_HEX,
                  }),
                ],
              }),
            ],
          }),
        },
        children,
      },
    ],
  });

  const buffer = await Packer.toBuffer(doc);
  return new Uint8Array(buffer);
}
