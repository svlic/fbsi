/**
 * Standalone UTF-8 HTML report renderer with inline vector SVG charts,
 * 5-bucket numeric heatmaps, collapsible chart data tables, and print CSS
 * for crisp browser Save-as-PDF (replacing legacy server-side PDF rendering).
 */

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
  THEME_COLORS,
  validateChart,
} from "../shared/index.js";

const CSS = `
@page {
  size: A4;
  margin: 18mm 18mm 17mm;
  @top-left { content: string(report); color: ${THEME_COLORS.muted}; font-size: 8pt; }
  @top-right { content: '${BRAND_SHORT}  /  ${BRAND_TAGLINE}'; color: ${THEME_COLORS.primary}; font-size: 8pt; }
  @bottom-left { content: '${BRAND_DISCLAIMER}'; color: #65788b; font-size: 8pt; }
  @bottom-right { content: counter(page) ' / ' counter(pages); color: #65788b; font-size: 9pt; }
}
body {
  font: 16px/1.85 'Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', 'WenQuanYi Zen Hei', sans-serif;
  margin: 0 auto;
  max-width: 860px;
  color: ${THEME_COLORS.ink};
  overflow-wrap: anywhere;
}
header { border-top: 5px solid ${THEME_COLORS.primary}; padding-top: 1em; color: ${THEME_COLORS.muted}; }
strong { color: ${THEME_COLORS.accentAlert}; }
h1, h2, h3 { line-height: 1.4; break-after: avoid; color: ${THEME_COLORS.navy}; margin: 1.5em 0 .55em; }
h1 { font-size: 2.2em; margin: 0; string-set: report content(); }
h2 { font-size: 1.6em; margin: 1em 0 .4em; }
h3 { font-size: 1.15em; margin: 1em 0 .35em; }
p { white-space: pre-wrap; orphans: 2; widows: 2; margin: .5em 0; }
.brand-tag { font-size: .8em; font-weight: 700; letter-spacing: .08em; color: ${THEME_COLORS.primary}; margin: 0 0 .35em; }
.headline, .kicker { font-weight: bold; line-height: 1.35; color: ${THEME_COLORS.primary}; break-after: avoid; }
.headline { font-size: 1.45em; margin: .25em 0; }
.kicker { font-size: .95em; margin: 1.6em 0 .3em; }
.kicker + h2 { margin-top: 0; }
.note, .sources p { font-size: .82em; color: #5a6e80; line-height: 1.45; break-before: avoid; }
.sources p { break-before: auto; break-inside: avoid; margin: .3em 0; }
a, summary { color: ${THEME_COLORS.primary}; cursor: pointer; }
sup { font-size: .7em; color: ${THEME_COLORS.mutedLight}; line-height: 0; }
th sup { color: inherit; }
table { border-collapse: collapse; width: 100%; font-size: .9em; font-variant-numeric: tabular-nums; }
th, td { text-align: right; padding: .45em .7em; border-bottom: 1px solid ${THEME_COLORS.grid}; }
th { background: ${THEME_COLORS.navyTable}; color: white; }
tr { break-inside: avoid; }
tr:nth-child(even) { background: ${THEME_COLORS.zebra}; }
th:first-child, td:first-child { text-align: left; }
.narrative :is(th, td) { text-align: left; vertical-align: top; }
.narrative :is(th, td):first-child { width: 18%; }
.mixed :is(th, td) { white-space: normal; vertical-align: top; overflow-wrap: anywhere; }
.mixed :is(th, td):first-child { width: 24%; }
.mixed :is(th, td):last-child { text-align: left; }
.chart-svg { margin: .4em auto .6em; break-inside: avoid; }
.chart-svg svg { display: block; width: 100%; height: auto; }
.track { width: 52%; }
.track div { background: ${THEME_COLORS.trackBg}; }
.track i { display: block; height: .85em; background: ${THEME_COLORS.primary}; }
.track .negative { background: ${THEME_COLORS.accentRust}; }
@media screen {
  body { padding: 4vw; }
  .scroll { overflow-x: auto; }
  th, td { min-width: 4em; }
}
@media print {
  body { font-size: 10pt; line-height: 1.6; }
  table { print-color-adjust: exact; -webkit-print-color-adjust: exact; line-height: 1.35; }
  th, td { padding: .3em .42em; }
  .dense { font-size: 8pt; }
  header { padding-top: .65em; border-width: 2pt; }
  .topic { break-before: page; }
  .topic > :first-child { margin-top: 0; }
  details { display: none; }
  .chart-svg + details .scroll :is(th, td) { padding: .18em .7em; line-height: 1.65; }
}
`;

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function citedHtml(value: unknown): string {
  return splitCitationSegments(String(value ?? ""), "numeric")
    .map((seg) =>
      seg.kind === "citation" ? `<sup>${escapeHtml(seg.raw)}</sup>` : escapeHtml(seg.text),
    )
    .join("");
}

function firstColWidth(rows: string[][], narrative?: boolean): number {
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

function renderBarCells(values: number[]): string[] {
  let scale = 0;
  for (const v of values) {
    const abs = Math.abs(v);
    if (abs > scale) scale = abs;
  }
  if (scale === 0) scale = 1;
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const left = Math.max(0, -minVal / scale);
  const span = left + Math.max(0, maxVal / scale) || 1;
  return values.map((value) => {
    const start = ((left + Math.min(0, value / scale)) / span) * 100;
    const width = (Math.abs(value / scale) / span) * 100;
    const cls = value < 0 ? ' class="negative"' : "";
    return `<td class="track"><div><i${cls} style="margin-left:${start.toFixed(4)}%;width:${width.toFixed(4)}%"></i></div></td>`;
  });
}

function isSourcesSection(section: ReportSection): boolean {
  return (
    section.kind === "sources" ||
    section.title === "数据来源" ||
    (section.kicker ?? "").includes("数据来源")
  );
}

interface ChartBlockItem {
  kind: "chart";
  chart: ChartSpec;
  rows: string[][];
  columns: number[][];
}

interface TableBlockItem {
  kind: "table";
  table: TableBlock;
}

type SectionBlock = TableBlockItem | ChartBlockItem;

function collectSectionBlocks(section: ReportSection): SectionBlock[] {
  const blocks: SectionBlock[] = [];
  const pushChart = (chart: ChartSpec | undefined) => {
    if (!chart?.values?.length) return;
    const validated = validateChart(chart);
    const rows = chartToTableRows(chart);
    blocks.push({
      kind: "chart",
      chart,
      rows,
      columns: validated.series.map((s) => s.values),
    });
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
 * Render a ReportDoc into a standalone UTF-8 HTML document with inline SVG charts
 * and print CSS suitable for browser Save-as-PDF.
 */
export function renderHtml(report: ReportDoc): string {
  const cleaned = cleanText(report);
  const title = escapeHtml(cleaned.title);
  const parts: string[] = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${title}</title><style>${CSS}</style></head><body><header>`,
    `<p class="brand-tag">${BRAND_SHORT} · ${BRAND_TAGLINE}</p>`,
    cleaned.mock ? `<strong>${escapeHtml(MOCK_BANNER)}</strong>` : "",
    `<h1>${title}</h1>`,
  ];
  if (cleaned.headline) {
    parts.push(`<p class="headline">${escapeHtml(cleaned.headline)}</p>`);
  }
  parts.push(`<p class="note">${escapeHtml(cleaned.subtitle)}</p></header>`);

  cleaned.sections.forEach((section, idx) => {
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

    const cls = [topic ? "topic" : "", sources ? "sources" : ""].filter(Boolean).join(" ");
    parts.push(`<section class="${cls}">`);
    if (section.kicker) {
      parts.push(`<p class="kicker">${escapeHtml(section.kicker)}</p>`);
    }
    parts.push(`<h2>${escapeHtml(secTitle)}</h2>`);

    for (const line of section.text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let htmlLine = sources ? escapeHtml(line) : citedHtml(line);
      if (sources) {
        const parsed = parseSourceLine(line);
        if (parsed.url && parsed.host) {
          htmlLine = `${escapeHtml(parsed.label)}<a href="${escapeHtml(parsed.url)}">${escapeHtml(parsed.host)}</a>`;
        }
      }
      parts.push(`<p>${htmlLine}</p>`);
    }

    for (const sub of section.subsections ?? []) {
      parts.push(`<h3>${citedHtml(sub.title)}</h3>`);
      for (const line of sub.text.split(/\r?\n/)) {
        if (line.trim()) {
          parts.push(`<p>${citedHtml(line)}</p>`);
        }
      }
    }

    for (const block of collectSectionBlocks(section)) {
      if (block.kind === "table") {
        const { table } = block;
        const rows = table.rows;
        const styleClasses: string[] = [];
        if (table.narrative) {
          styleClasses.push("narrative");
        } else if (
          table.slot === "technicals" ||
          table.slot === "forward_crosscheck" ||
          table.slot === "forward_valuation" ||
          ((rows[0]?.length ?? 0) > 0 &&
            (rows[0]?.length ?? 0) <= 3 &&
            rows.some((row) => row.some((cell) => String(cell).length > 26)))
        ) {
          styleClasses.push("mixed");
        }
        if ((rows[0]?.length ?? 0) >= 7) styleClasses.push("dense");
        const fills = computeHeatmap(table);
        if (table.title) {
          parts.push(`<h3>${escapeHtml(table.title)}</h3>`);
        }
        parts.push(`<div class="scroll"><table class="${styleClasses.join(" ")}">`);
        const widthPct = Number(firstColWidth(rows, table.narrative).toFixed(2));
        parts.push(`<colgroup><col style="width:${widthPct}%"></colgroup>`);
        parts.push("<thead><tr>");
        for (const cell of rows[0]) {
          parts.push(`<th>${citedHtml(cell)}</th>`);
        }
        parts.push("</tr></thead><tbody>");
        for (let j = 1; j < rows.length; j++) {
          parts.push("<tr>");
          const row = rows[j];
          for (let i = 0; i < row.length; i++) {
            const fill = fills.get(heatmapKey(j, i));
            const bg = fill ? ` style="background:${fill};color:${THEME_COLORS.heatmapText}"` : "";
            parts.push(`<td${bg}>${citedHtml(row[i])}</td>`);
          }
          parts.push("</tr>");
        }
        parts.push("</tbody></table></div>");
        if (table.note) {
          parts.push(`<p class="note">${citedHtml(table.note)}</p>`);
        }
        if (table.after) {
          parts.push(`<p>${citedHtml(table.after)}</p>`);
        }
      } else {
        const { chart, rows, columns } = block;
        if (chart.title) {
          parts.push(`<h3>${escapeHtml(chart.title)}</h3>`);
        }
        const svg = renderChartSvg(chart, { width: 760, plotHeight: 210 });
        parts.push(`<div class="chart-svg">${svg}</div>`);
        parts.push("<details><summary>查看图表数据</summary>");
        const styleClasses = (rows[0]?.length ?? 0) >= 7 ? "dense" : "";
        parts.push(`<div class="scroll"><table class="${styleClasses}"><thead><tr>`);
        for (const cell of rows[0]) {
          parts.push(`<th>${citedHtml(cell)}</th>`);
        }
        const showBars = columns.length === 1 && chart.kind !== "waterfall";
        const barCells = showBars ? renderBarCells(columns[0]) : null;
        if (showBars) {
          parts.push('<th class="track">相对大小</th>');
        }
        parts.push("</tr></thead><tbody>");
        for (let j = 1; j < rows.length; j++) {
          parts.push("<tr>");
          for (const cell of rows[j]) {
            parts.push(`<td>${citedHtml(cell)}</td>`);
          }
          if (barCells) {
            parts.push(barCells[j - 1]);
          }
          parts.push("</tr>");
        }
        parts.push("</tbody></table></div></details>");
      }
    }

    parts.push("</section>");
  });

  parts.push("</body></html>");
  return parts.join("");
}

export function renderHtmlBytes(report: ReportDoc): Uint8Array {
  return new TextEncoder().encode(renderHtml(report));
}
