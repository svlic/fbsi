/**
 * Pure deterministic SVG chart renderer shared across Web SPA, HTML export,
 * and DOCX export (rasterized via @resvg/resvg-wasm).
 * Supports single-line, multi-series line, waterfall, and OHLC candlestick charts.
 */

import { cleanText } from "./citations.js";
import { CHART_COLORS, CHART_FONT_FAMILY, THEME_COLORS } from "./constants.js";
import type { ChartKind, ChartSpec } from "./contracts.js";

export { CHART_COLORS };

export interface ValidatedChartSeries {
  name: string;
  values: number[];
}

export interface ValidatedChart {
  title: string;
  kind: ChartKind;
  labels: string[];
  series: ValidatedChartSeries[];
}

export interface ChartRenderOptions {
  width?: number;
  plotHeight?: number;
  background?: string | null;
  includeLegend?: boolean;
  includeTitle?: boolean;
  fontFamily?: string;
}

const CANDLE_DEFAULTS = ["收盘", "开盘", "最高", "最低"] as const;

function escapeXml(value: string): string {
  return cleanText(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function approxTextWidth(text: string, fontSize: number): number {
  let units = 0;
  for (const ch of text) {
    units += ch.charCodeAt(0) <= 0x7f ? 0.58 : 1.05;
  }
  return units * fontSize;
}

function fitLabel(raw: string, maxPx: number, fontSize: number): string {
  let text = raw.replace(/\s+/g, " ").trim().slice(0, 100);
  if (approxTextWidth(text, fontSize) <= maxPx) {
    return text;
  }
  const chars = Array.from(text);
  while (chars.length > 1 && approxTextWidth(`${chars.join("")}…`, fontSize) > maxPx) {
    chars.pop();
  }
  text = chars.join("");
  return `${text}…`;
}

function formatTickValue(value: number): string {
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 100_000 && abs < 1_000_000_000) {
    return Math.round(value).toLocaleString("en-US");
  }
  return value.toLocaleString("en-US", { maximumSignificantDigits: 5 });
}

function fmtCoord(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/**
 * Validate chart structure, finite numbers, series lengths, and kind-specific constraints.
 */
export function validateChart(chart: ChartSpec): ValidatedChart {
  if (!chart || !Array.isArray(chart.labels) || chart.labels.length === 0) {
    throw new Error("图表缺少有效的标签");
  }
  if (!Array.isArray(chart.values) || chart.values.length === 0) {
    throw new Error("图表缺少有效的数值");
  }

  const kind: ChartKind = chart.kind ?? "line";
  const rawSeries = [{ name: chart.name, values: chart.values }, ...(chart.series ?? [])];

  const count = chart.labels.length;
  for (const s of rawSeries) {
    if (!Array.isArray(s.values) || s.values.length !== count) {
      throw new Error("图表序列长度与标签数量不一致");
    }
    if (!s.values.every((v) => typeof v === "number" && Number.isFinite(v))) {
      throw new Error("图表数值必须为有限数字");
    }
  }

  if (kind === "candles" && rawSeries.length !== 4) {
    throw new Error("K线需要收盘、开盘、最高和最低价");
  }
  if (kind === "waterfall" && (rawSeries.length !== 1 || count < 2)) {
    throw new Error("瀑布图需要期初和期末总额");
  }

  const series: ValidatedChartSeries[] = rawSeries.map((s, idx) => ({
    name: s.name ?? (kind === "candles" ? CANDLE_DEFAULTS[idx] : "数值"),
    values: s.values,
  }));

  return {
    title: chart.title,
    kind,
    labels: chart.labels,
    series,
  };
}

/**
 * Convert a validated chart into a tabular data grid (`[["项目", ...names], ...]`).
 */
export function chartToTableRows(chart: ChartSpec): string[][] {
  const validated = validateChart(chart);
  const header = ["项目", ...validated.series.map((s) => s.name)];
  const body = validated.labels.map((label, i) => [
    label,
    ...validated.series.map((s) => String(s.values[i])),
  ]);
  return [header, ...body];
}

/**
 * Render a deterministic, self-contained SVG chart with Fenbushi palette,
 * CJK-safe font stack, and interactive `<title>` tooltips.
 */
export function renderChartSvg(chart: ChartSpec, options: ChartRenderOptions = {}): string {
  const validated = validateChart(chart);
  const { title, kind, labels, series } = validated;
  const count = labels.length;
  const width = options.width ?? 760;
  const plotHeight = options.plotHeight ?? 210;
  const background = options.background === undefined ? THEME_COLORS.paper : options.background;
  const includeLegend = options.includeLegend ?? true;
  const includeTitle = options.includeTitle ?? false;
  const fontFamily = options.fontFamily ?? CHART_FONT_FAMILY;

  const isWaterfall = kind === "waterfall";
  const isCandles = kind === "candles";

  let legend: string[] = series.length > 1 ? series.map((s) => s.name) : [];
  const totals: number[] = [0];
  let boundValues: number[];

  if (isWaterfall) {
    legend = ["增加", "减少", "总额"];
    const firstSeries = series[0].values;
    for (let i = 0; i < count - 1; i++) {
      totals.push(totals[totals.length - 1] + firstSeries[i]);
    }
    boundValues = [...totals, firstSeries[count - 1]];
  } else {
    if (isCandles) {
      legend = ["收高于开", "收低于开", "平盘"];
    }
    boundValues = series.flatMap((s) => s.values);
  }

  let scale = 0;
  for (const v of boundValues) {
    const abs = Math.abs(v);
    if (abs > scale) scale = abs;
  }
  if (scale === 0) scale = 1;

  let low = Math.min(...boundValues) / scale;
  let high = Math.max(...boundValues) / scale;
  if (low === high) {
    low = Math.min(0, low);
    high = Math.max(1, high);
  }

  const ticks = Array.from({ length: 5 }, (_, i) => low + ((high - low) * i) / 4);
  const captions = ticks.map((tick) => formatTickValue(tick * scale));

  const tickFontSize = 12;
  const legendFontSize = 12.5;
  const titleFontSize = 14;
  const maxCaptionWidth = Math.max(...captions.map((c) => approxTextWidth(c, tickFontSize)));

  const left = Math.max(76, Math.ceil(maxCaptionWidth) + 22);
  const right = width - 24;
  const plotWidth = Math.max(120, right - left);

  const titleHeight = includeTitle && title ? 26 : 0;
  const legendRows = includeLegend && legend.length > 0 ? Math.ceil(legend.length / 3) : 0;
  const top = 18 + titleHeight + (legendRows > 0 ? 10 + legendRows * 22 : 0);
  const bottom = top + plotHeight;
  const height = bottom + 40;

  const xPos = (i: number): number => {
    if (isWaterfall || isCandles) {
      return left + (plotWidth * (i + 0.5)) / count;
    }
    return count > 1 ? left + (plotWidth * i) / (count - 1) : left + plotWidth / 2;
  };

  const yPos = (normalized: number): number =>
    bottom - ((normalized - low) / (high - low)) * (bottom - top);

  const elements: string[] = [];

  if (background) {
    elements.push(
      `<rect x="0" y="0" width="${width}" height="${height}" fill="${escapeXml(background)}"/>`,
    );
  }

  if (includeTitle && title) {
    elements.push(
      `<text x="${fmtCoord(left)}" y="22" font-size="${titleFontSize}" font-weight="700" fill="${THEME_COLORS.navy}">${escapeXml(fitLabel(title, plotWidth, titleFontSize))}</text>`,
    );
  }

  // Legend
  if (includeLegend && legend.length > 0) {
    const colWidth = Math.floor((width - 40) / Math.min(3, legend.length));
    const legendStartY = 18 + titleHeight;
    for (let j = 0; j < legend.length; j++) {
      const color = CHART_COLORS[j % CHART_COLORS.length];
      const col = j % 3;
      const row = Math.floor(j / 3);
      const lx = 24 + col * colWidth;
      const ly = legendStartY + row * 22;
      const maxTextW = Math.max(80, colWidth - 36);
      elements.push(
        `<line x1="${fmtCoord(lx)}" y1="${fmtCoord(ly)}" x2="${fmtCoord(lx + 22)}" y2="${fmtCoord(ly)}" stroke="${color}" stroke-width="3.5" stroke-linecap="round"/>` +
          `<text x="${fmtCoord(lx + 30)}" y="${fmtCoord(ly + 4)}" font-size="${legendFontSize}" fill="${color}">${escapeXml(fitLabel(legend[j], maxTextW, legendFontSize))}</text>`,
      );
    }
  }

  // Horizontal gridlines & Y-axis labels
  for (let i = 0; i < ticks.length; i++) {
    const py = yPos(ticks[i]);
    elements.push(
      `<line x1="${fmtCoord(left)}" y1="${fmtCoord(py)}" x2="${fmtCoord(right)}" y2="${fmtCoord(py)}" stroke="${THEME_COLORS.grid}" stroke-width="1"/>` +
        `<text x="${fmtCoord(left - 10)}" y="${fmtCoord(py + 4)}" text-anchor="end" font-size="${tickFontSize}" fill="${THEME_COLORS.axis}">${escapeXml(captions[i])}</text>`,
    );
  }

  // Zero axis line
  if (low <= 0 && high >= 0) {
    const zy = yPos(0);
    elements.push(
      `<line x1="${fmtCoord(left)}" y1="${fmtCoord(zy)}" x2="${fmtCoord(right)}" y2="${fmtCoord(zy)}" stroke="${THEME_COLORS.zeroLine}" stroke-width="1.75"/>`,
    );
  }

  // X-axis labels with anti-overlap stride
  const displayLabels = labels.map((lbl) => lbl.replace(/^(\d{4}-\d\d)-\d\d$/, "$1"));
  const maxLabelPx = isCandles ? 56 : isWaterfall ? 86 : 108;
  const maxRawLabelW = Math.max(
    ...displayLabels.map((lbl) => Math.min(maxLabelPx, approxTextWidth(lbl, tickFontSize))),
  );
  const spacing = maxRawLabelW + 14;
  const stepX = count > 1 ? xPos(1) - xPos(0) : plotWidth;
  const stride = count > 1 && stepX > 0 ? Math.max(1, Math.ceil(spacing / stepX)) : 1;

  for (let i = count - 1; i >= 0; i -= stride) {
    const labelText = fitLabel(displayLabels[i], maxLabelPx, tickFontSize);
    elements.push(
      `<text x="${fmtCoord(xPos(i))}" y="${fmtCoord(bottom + 24)}" text-anchor="middle" font-size="${tickFontSize}" fill="${THEME_COLORS.axis}">${escapeXml(labelText)}</text>`,
    );
  }

  // Data geometry
  if (isWaterfall || isCandles) {
    const half = Math.min(38, (plotWidth * 0.31) / count);
    const primary = series[0].values;

    for (let i = 0; i < count; i++) {
      const cx = xPos(i);
      const val = primary[i];
      let startVal: number;
      let endVal: number;
      let color: string;

      if (isCandles) {
        startVal = series[1].values[i];
        endVal = val;
        const highVal = series[2].values[i];
        const lowVal = series[3].values[i];
        color =
          startVal === endVal
            ? CHART_COLORS[2]
            : endVal > startVal
              ? CHART_COLORS[0]
              : CHART_COLORS[1];
        elements.push(
          `<line x1="${fmtCoord(cx)}" y1="${fmtCoord(yPos(highVal / scale))}" x2="${fmtCoord(cx)}" y2="${fmtCoord(yPos(lowVal / scale))}" stroke="${color}" stroke-width="2"/>`,
        );
      } else {
        const isFinal = i === count - 1;
        startVal = isFinal ? 0 : totals[i];
        endVal = isFinal ? val : totals[i + 1];
        color = i === 0 || isFinal ? CHART_COLORS[2] : val < 0 ? CHART_COLORS[1] : CHART_COLORS[0];
        if (!isFinal) {
          const level = yPos(endVal / scale);
          elements.push(
            `<line x1="${fmtCoord(cx + half)}" y1="${fmtCoord(level)}" x2="${fmtCoord(xPos(i + 1) - half)}" y2="${fmtCoord(level)}" stroke="${THEME_COLORS.zeroLine}" stroke-width="1.25"/>`,
          );
        }
      }

      const tip = series.map((s) => `${s.name}: ${s.values[i]}`).join(" · ");
      const ya = yPos(startVal / scale);
      const yb = yPos(endVal / scale);
      const rectY = Math.min(ya, yb);
      const rectH = Math.max(1.5, Math.abs(ya - yb));
      elements.push(
        `<rect x="${fmtCoord(cx - half)}" y="${fmtCoord(rectY)}" width="${fmtCoord(half * 2)}" height="${fmtCoord(rectH)}" fill="${color}"><title>${escapeXml(`${labels[i]} · ${tip}`)}</title></rect>`,
      );
    }
  } else {
    for (let j = 0; j < series.length; j++) {
      const s = series[j];
      const color = CHART_COLORS[j % CHART_COLORS.length];
      const pts = s.values
        .map((v, i) => `${fmtCoord(xPos(i))},${fmtCoord(yPos(v / scale))}`)
        .join(" ");
      elements.push(
        `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.75" stroke-linejoin="round" stroke-linecap="round"/>`,
      );
      if (count <= 30) {
        for (let i = 0; i < count; i++) {
          const v = s.values[i];
          elements.push(
            `<circle cx="${fmtCoord(xPos(i))}" cy="${fmtCoord(yPos(v / scale))}" r="4.25" fill="${color}" stroke="${THEME_COLORS.paper}" stroke-width="1.5"><title>${escapeXml(`${labels[i]} · ${s.name}: ${v}`)}</title></circle>`,
          );
        }
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title)}" font-family="${escapeXml(fontFamily)}">` +
    elements.join("") +
    "</svg>"
  );
}
