/**
 * Ticker symbol normalization and default peer lists.
 * Ticker normalization and default peer group lookup.
 */

import { DEFAULT_PEERS, MEMORY_SYMBOLS, STORAGE_SYMBOLS } from "../../shared/constants.js";

const MEMORY_SET = new Set<string>(MEMORY_SYMBOLS);
const STORAGE_SET = new Set<string>(STORAGE_SYMBOLS);

/**
 * Normalize a stock symbol to Yahoo Finance convention:
 * - Zero-pads 1–5 digit `.HK` codes to 4+ digits (`00700.HK` / `700.hk` -> `0700.HK`).
 * - Converts share-class dots (`BRK.B` -> `BRK-B`, `BF.A` -> `BF-A`) while keeping exchange
 *   suffixes like `RIO.L` or `000660.KS`.
 * - Rejects invalid characters or lengths > 12.
 */
export function normalizeSymbol(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (/^\d{1,5}\.HK$/.test(trimmed)) {
    const num = Number.parseInt(trimmed.slice(0, -3), 10);
    return `${String(num).padStart(4, "0")}.HK`;
  }
  if (!/^[A-Z0-9.-]{1,12}$/.test(trimmed)) {
    throw new Error(`Invalid ticker '${raw}'. Use A-Z/0-9/./- up to 12 chars, e.g. AAPL or BRK.B`);
  }
  // Yahoo uses BRK-B for share classes but keeps exchange suffixes like RIO.L.
  return trimmed.replace(/^([A-Z][A-Z0-9]{0,5})\.([AB])$/, "$1-$2");
}

/** Return default comparable peer tickers for a normalized symbol. */
export function defaultPeers(symbol: string): string[] {
  if (MEMORY_SET.has(symbol)) {
    return [...MEMORY_SYMBOLS.filter((peer) => peer !== symbol), "SNDK"];
  }
  if (STORAGE_SET.has(symbol)) {
    return STORAGE_SYMBOLS.filter((peer) => peer !== symbol);
  }
  return [...(DEFAULT_PEERS[symbol] ?? [])];
}

/** Whether a normalized symbol is a designated memory producer (MU / SK Hynix / Samsung). */
export function isMemoryProducer(symbol: string): boolean {
  return MEMORY_SET.has(symbol);
}
