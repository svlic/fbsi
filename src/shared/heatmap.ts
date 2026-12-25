/**
 * Shared 5-bucket numeric heatmap cell colorizer used by Web UI, HTML, and DOCX.
 */

import { HEATMAP_COLORS, HEATMAP_HEX } from "./constants.js";
import type { TableBlock } from "./contracts.js";

export { HEATMAP_COLORS, HEATMAP_HEX };

export function heatmapKey(row: number, col: number): string {
  return `${row},${col}`;
}

export function stripHexHash(color: string): string {
  return color.startsWith("#") ? color.slice(1) : color;
}

/**
 * Compute cell background colors for a heatmap-enabled table.
 * Returns a Map keyed by `"${row},${col}"` (1-indexed body rows & value columns)
 * mapped to `#RRGGBB` hex colors from `HEATMAP_COLORS`.
 */
export function computeHeatmap(table: Pick<TableBlock, "rows" | "heatmap">): Map<string, string> {
  const result = new Map<string, string>();
  if (!table.heatmap || table.rows.length < 2) {
    return result;
  }

  const numbers: Array<{ key: string; value: number }> = [];
  for (let j = 1; j < table.rows.length; j++) {
    const row = table.rows[j];
    for (let i = 1; i < row.length; i++) {
      const cleaned = String(row[i]).replaceAll(",", "").trim().replace(/%$/, "").trim();
      if (!cleaned) continue;
      const value = Number(cleaned);
      if (Number.isFinite(value)) {
        numbers.push({ key: heatmapKey(j, i), value });
      }
    }
  }

  if (numbers.length === 0) {
    return result;
  }

  let low = numbers[0].value;
  let high = numbers[0].value;
  for (const item of numbers) {
    if (item.value < low) low = item.value;
    if (item.value > high) high = item.value;
  }

  const span = high - low;
  for (const { key, value } of numbers) {
    const rawIdx = span > 0 ? Math.round(4 * ((value - low) / span)) : 2;
    const idx = Math.min(4, Math.max(0, rawIdx));
    result.set(key, HEATMAP_COLORS[idx]);
  }
  return result;
}
