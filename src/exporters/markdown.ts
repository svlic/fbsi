/**
 * Escaped GFM Markdown report renderer.
 */

import type { ChartSpec, ReportDoc, ReportSection, TableBlock } from "../shared/index.js";
import { chartToTableRows, cleanText, MOCK_BANNER, validateChart } from "../shared/index.js";

function escapeMd(text: string): string {
  const flattened = String(text ?? "")
    .split(/\r?\n/)
    .join(" ");
  const htmlEscaped = flattened
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return htmlEscaped.replace(/([\\`*_{}[\]|#~$])/g, "\\$1");
}

interface MarkdownBlock {
  title: string;
  rows: string[][];
  narrative?: boolean;
  note?: string;
  after?: string;
}

function collectBlocks(section: ReportSection): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const pushChart = (chart: ChartSpec | undefined) => {
    if (!chart?.values?.length) return;
    validateChart(chart);
    blocks.push({
      title: chart.title,
      rows: chartToTableRows(chart),
    });
  };
  const pushTable = (table: TableBlock) => {
    if (table.rows && table.rows.length > 0) {
      blocks.push({
        title: table.title,
        rows: table.rows,
        narrative: table.narrative,
        note: table.note,
        after: table.after,
      });
    }
    pushChart(table.chart);
    for (const c of table.charts ?? []) pushChart(c);
  };

  for (const table of section.tables ?? []) {
    pushTable(table);
  }
  pushChart(section.chart);
  for (const c of section.charts ?? []) pushChart(c);
  return blocks;
}

/**
 * Render a ReportDoc into escaped Markdown text.
 */
export function renderMarkdown(report: ReportDoc): string {
  const cleaned = cleanText(report);
  const lines: string[] = [`# ${escapeMd(cleaned.title)}`];
  if (cleaned.headline) {
    lines.push(`**${escapeMd(cleaned.headline)}**`);
  }
  lines.push(escapeMd(cleaned.subtitle));
  if (cleaned.mock) {
    lines.push(`**${MOCK_BANNER}**`);
  }

  for (const section of cleaned.sections) {
    if (section.kicker) {
      lines.push(`**${escapeMd(section.kicker)}**`);
    }
    lines.push(`## ${escapeMd(section.title)}`);
    for (const line of section.text.split(/\r?\n/)) {
      if (line) lines.push(escapeMd(line));
    }
    for (const sub of section.subsections ?? []) {
      lines.push(`### ${escapeMd(sub.title)}`);
      for (const line of sub.text.split(/\r?\n/)) {
        if (line) lines.push(escapeMd(line));
      }
    }
    for (const block of collectBlocks(section)) {
      if (block.title) {
        lines.push(`### ${escapeMd(block.title)}`);
      }
      const rows = block.rows;
      const tableLines = rows.map(
        (row) => `| ${row.map((cell) => escapeMd(String(cell ?? ""))).join(" | ")} |`,
      );
      const align = block.narrative ? " :--- |" : " ---: |";
      const sep = `| :--- |${align.repeat(Math.max(0, (rows[0]?.length ?? 1) - 1))}`;
      tableLines.splice(1, 0, sep);
      lines.push(tableLines.join("\n"));
      if (block.note) {
        lines.push(`*${escapeMd(block.note)}*`);
      }
      if (block.after) {
        lines.push(escapeMd(block.after));
      }
    }
  }

  return `${lines.join("\n\n")}\n`;
}

export function renderMarkdownBytes(report: ReportDoc): Uint8Array {
  return new TextEncoder().encode(renderMarkdown(report));
}
