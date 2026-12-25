/**
 * Report exporter entrypoint.
 * Supports HTML (inline SVG + print CSS), Word (DOCX with resvg-wasm PNG charts),
 * and Markdown. Server-side PDF is intentionally removed in favor of browser print/Save-as-PDF.
 */

import type { ExportFormat, ReportDoc } from "../shared/index.js";
import { renderDocx } from "./docx.js";
import { renderHtml, renderHtmlBytes } from "./html.js";
import { renderMarkdown, renderMarkdownBytes } from "./markdown.js";

export { renderDocx, renderHtml, renderHtmlBytes, renderMarkdown, renderMarkdownBytes };

/**
 * Export a report document into UTF-8 HTML, Word DOCX, or Markdown bytes.
 * Rejects unsupported formats (including legacy `"pdf"`) with an explicit Error.
 */
export async function exportReport(
  report: ReportDoc,
  fmt: ExportFormat | (string & {}),
): Promise<Uint8Array> {
  if (fmt === "html") {
    return renderHtmlBytes(report);
  }
  if (fmt === "docx") {
    return renderDocx(report);
  }
  if (fmt === "md") {
    return renderMarkdownBytes(report);
  }
  throw new Error(`不支持的导出格式：${String(fmt)}（仅支持 html、docx、md）`);
}
