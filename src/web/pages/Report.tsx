/**
 * Interactive report reader with sticky TOC sidebar, inline SVG charts + collapsible
 * data tables, heatmap tables, clickable superscript citations, browser Print/Save-as-PDF,
 * and HTML/DOCX/Markdown exports (zero server-side PDF).
 */

import { useMemo, useRef } from "preact/hooks";
import { chartToTableRows, renderChartSvg, validateChart } from "../../shared/charts.js";
import {
  collectReferences,
  parseSourceLine,
  splitCitationSegments,
} from "../../shared/citations.js";
import { BRAND_SHORT, BRAND_TAGLINE, THEME_COLORS } from "../../shared/constants.js";
import type {
  ChartSpec,
  CitationLink,
  JobRecord,
  PreviousReport,
  ReportDoc,
  ReportSection,
  TableBlock,
} from "../../shared/contracts.js";
import { computeHeatmap, heatmapKey } from "../../shared/heatmap.js";
import { ICON_PATHS, isSafeHttpUrl, jobModeLabel, STATUS_LABELS } from "../api.js";

function PrintIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={ICON_PATHS.print} />
    </svg>
  );
}

interface CitationContext {
  refs: Record<string, CitationLink>;
  citationsMap: Record<string, string>;
  legacyNewsLinks: Array<{ url: string; title: string }>;
}

function CitedText({ text, ctx }: { text: string; ctx: CitationContext }) {
  const segments = splitCitationSegments(text, "all");
  return (
    <>
      {segments.map((seg, i) => {
        if (seg.kind === "text") {
          return <span key={i}>{seg.text}</span>;
        }
        if (seg.id === "news") {
          if (ctx.legacyNewsLinks.length === 0) return <span key={i}>{seg.raw}</span>;
          return (
            <span key={i}>
              {ctx.legacyNewsLinks.map((lnk, li) => (
                <span key={li}>
                  {li > 0 ? " " : ""}
                  <a href={lnk.url} title={lnk.title} target="_blank" rel="noreferrer">
                    [来源 {li + 1}]
                  </a>
                </span>
              ))}
            </span>
          );
        }
        const mappedKey = ctx.citationsMap[seg.id] ?? seg.id;
        const ref = ctx.refs[mappedKey];
        if (ref && isSafeHttpUrl(ref.url)) {
          return (
            <sup key={i}>
              <a href={ref.url} title={ref.title} target="_blank" rel="noreferrer">
                {seg.raw}
              </a>
            </sup>
          );
        }
        return <sup key={i}>{seg.raw}</sup>;
      })}
    </>
  );
}

function tableLayoutClass(table: TableBlock): string {
  if (table.narrative) return "narrative";
  const cols = table.rows[0]?.length ?? 0;
  if (
    table.slot === "technicals" ||
    table.slot === "forward_crosscheck" ||
    table.slot === "forward_valuation" ||
    (cols > 0 &&
      cols <= 3 &&
      table.rows.some((row) => row.some((cell) => String(cell).length > 26)))
  ) {
    return "mixed";
  }
  return "";
}

function ReportTable({ table, ctx }: { table: TableBlock; ctx: CitationContext }) {
  const fills = useMemo(() => computeHeatmap(table), [table]);
  if (!table.rows || table.rows.length === 0) return null;

  return (
    <>
      {table.title && <h4>{table.title}</h4>}
      <div class="scroll">
        <table class={tableLayoutClass(table)}>
          <tbody>
            {table.rows.map((row, j) => (
              <tr key={j}>
                {row.map((cell, i) => {
                  if (j === 0) {
                    return (
                      <th key={i}>
                        <CitedText text={String(cell)} ctx={ctx} />
                      </th>
                    );
                  }
                  const bg = fills.get(heatmapKey(j, i));
                  return (
                    <td
                      key={i}
                      style={bg ? { background: bg, color: THEME_COLORS.heatmapText } : undefined}
                    >
                      <CitedText text={String(cell)} ctx={ctx} />
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {table.note && (
        <p class="note">
          <CitedText text={table.note} ctx={ctx} />
        </p>
      )}
      {table.after && (
        <p>
          <CitedText text={table.after} ctx={ctx} />
        </p>
      )}
    </>
  );
}

function ChartFigure({ chart }: { chart: ChartSpec }) {
  const rendered = useMemo(() => {
    try {
      validateChart(chart);
      return {
        svg: renderChartSvg(chart, { width: 720, plotHeight: 200, background: null }),
        rows: chartToTableRows(chart),
      };
    } catch {
      return null;
    }
  }, [chart]);

  if (!rendered) return null;

  return (
    <figure>
      <h4>{chart.title}</h4>
      <div class="scroll" dangerouslySetInnerHTML={{ __html: rendered.svg }} />
      <details>
        <summary>查看图表数据</summary>
        <div class="scroll">
          <table>
            <tbody>
              {rendered.rows.map((row, j) => (
                <tr key={j}>
                  {row.map((cell, i) =>
                    j === 0 ? <th key={i}>{cell}</th> : <td key={i}>{cell}</td>,
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

function isSourcesSection(section: ReportSection): boolean {
  return (
    section.kind === "sources" ||
    section.title === "数据来源" ||
    (section.kicker ?? "").includes("数据来源")
  );
}

export interface ReportPageProps {
  job: JobRecord;
  previous?: PreviousReport;
  onRedo: (job: JobRecord) => void;
}

export function ReportPage({ job, previous, onRedo }: ReportPageProps) {
  const sectionRefs = useRef<Array<HTMLElement | null>>([]);
  const report = (previous?.result ?? job.steps.report?.result) as ReportDoc | undefined;

  const citationCtx = useMemo<CitationContext>(() => {
    const refs = previous?.references ?? collectReferences(job.steps);
    const newsResult = job.steps.news?.result ?? {};
    const legacyNewsLinks = Object.entries(newsResult)
      .filter(([url]) => isSafeHttpUrl(url))
      .map(([url, title]) => ({ url, title: String(title ?? url) }));
    return {
      refs,
      citationsMap: report?.citations ?? {},
      legacyNewsLinks,
    };
  }, [job.steps, previous, report]);

  if (!report) {
    return (
      <div class="empty">
        报告尚未生成 <a href={`#task/${job.id}`}>查看研究过程</a>
      </div>
    );
  }

  const statusBadgeClass = previous ? "Partial" : job.status;
  const statusBadgeLabel = previous ? "刷新前的报告" : (STATUS_LABELS[job.status] ?? job.status);

  const handleExportChange = (e: Event) => {
    const sel = e.currentTarget as HTMLSelectElement;
    const fmt = sel.value;
    if (fmt) {
      window.location.href = `/api/jobs/${job.id}/export/${fmt}${previous ? "?previous=true" : ""}`;
    }
    sel.value = "";
  };

  return (
    <div class="reader">
      <aside>
        <h3>报告目录</h3>
        {report.sections.map((s, i) => (
          <button
            key={s.id ?? `${s.title}-${i}`}
            type="button"
            onClick={() => sectionRefs.current[i]?.scrollIntoView({ behavior: "smooth" })}
          >
            {s.kicker ? s.kicker : `${String(i + 1).padStart(2, "0")}\u3000${s.title}`}
          </button>
        ))}
      </aside>

      <article class={report.headline ? "brief" : ""}>
        <div class="row toolbar">
          <a href={`#task/${job.id}`}>研究过程</a>
          <a href={`#history/${encodeURIComponent(job.symbol)}`}>历史版本</a>
          <button type="button" id="again" onClick={() => onRedo(job)}>
            重新研究
          </button>
          <button
            type="button"
            class="outline"
            id="print-pdf"
            onClick={() => window.print()}
            title="使用浏览器原生打印保存高清矢量 PDF"
          >
            <PrintIcon />
            打印 / 存 PDF
          </button>
          <select aria-label="下载报告" id="export" defaultValue="" onChange={handleExportChange}>
            <option value="">下载报告</option>
            <option value="html">HTML</option>
            <option value="docx">Word (DOCX)</option>
            <option value="md">Markdown</option>
          </select>
        </div>

        <div class="eyebrow">
          {BRAND_SHORT} · {jobModeLabel(job)} · {job.mock ? "仅供演示，非真实研究" : BRAND_TAGLINE}{" "}
          <span class={`badge ${statusBadgeClass}`}>{statusBadgeLabel}</span>
        </div>
        <h1>{report.title}</h1>
        {report.headline && (
          <p class="headline">
            <CitedText text={report.headline} ctx={citationCtx} />
          </p>
        )}
        <p class="subtitle">{report.subtitle}</p>

        {report.sections.map((s, idx) => {
          const sources = isSourcesSection(s);
          const sectionCharts = [s.chart, ...(s.charts ?? [])].filter((c): c is ChartSpec =>
            Boolean(c),
          );
          const sectionCls = [s.kicker ? "topic" : "", sources ? "sources" : ""]
            .filter(Boolean)
            .join(" ");

          return (
            <section
              key={s.id ?? `${s.title}-${idx}`}
              class={sectionCls}
              ref={(el) => {
                sectionRefs.current[idx] = el;
              }}
            >
              {s.kicker && <p class="kicker">{s.kicker}</p>}
              <h2>{s.kicker ? s.title : `${String(idx + 1).padStart(2, "0")}\u3000${s.title}`}</h2>

              {sources ? (
                s.text
                  .split(/\r?\n/)
                  .filter((line) => line.trim())
                  .map((line, li) => {
                    const parsed = parseSourceLine(line);
                    if (parsed.url && parsed.host) {
                      return (
                        <p key={li}>
                          {parsed.label}
                          <a
                            href={parsed.url}
                            title={parsed.label}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {parsed.host}
                          </a>
                        </p>
                      );
                    }
                    return <p key={li}>{line}</p>;
                  })
              ) : (
                <p>
                  <CitedText text={s.text} ctx={citationCtx} />
                </p>
              )}

              {(s.subsections ?? []).map((sub, si) => (
                <div key={`${sub.title}-${si}`}>
                  <h3>
                    <CitedText text={sub.title} ctx={citationCtx} />
                  </h3>
                  {sub.text
                    .split(/\r?\n/)
                    .filter((line) => line.trim())
                    .map((line, li) => (
                      <p key={li}>
                        <CitedText text={line} ctx={citationCtx} />
                      </p>
                    ))}
                </div>
              ))}

              {(s.tables ?? []).map((t, ti) => {
                const pairedCharts = [t.chart, ...(t.charts ?? [])].filter((c): c is ChartSpec =>
                  Boolean(c),
                );
                return (
                  <div key={t.id ?? `${t.title}-${ti}`}>
                    <ReportTable table={t} ctx={citationCtx} />
                    {pairedCharts.map((c, ci) => (
                      <ChartFigure key={`${c.title}-${ci}`} chart={c} />
                    ))}
                  </div>
                );
              })}

              {sectionCharts.map((c, ci) => (
                <ChartFigure key={`${c.title}-${ci}`} chart={c} />
              ))}
            </section>
          );
        })}
      </article>
    </div>
  );
}
