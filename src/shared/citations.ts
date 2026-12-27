/**
 * Shared text sanitization, citation normalization, source-line parsing,
 * and reference collection helpers used by validators, workflow, web UI, and exports.
 */

import type { CitationLink, StepState } from "./contracts.js";

/**
 * XML 1.0 excludes C0 control characters (except TAB, LF, CR),
 * UTF-16 surrogates, and U+FFFE / U+FFFF.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional XML 1.0 control-char sanitizer
export const INVALID_TEXT_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g;

const HTTP_URL_RE = /https?:\/\//i;
const SOURCE_URL_RE = /^https?:\/\/[^\s<>"\\]+$/i;
const CITATION_BRACKET_RE = /\[[^[\]]*\]|［[^［］]*］|【\s*[a-zA-Z0-9][^【】]*】|[[［］\]]/g;
const NUMERIC_CITATION_RE = /(\[\d+\])/g;
const ALL_CITATION_RE = /(\[(?:news|[a-z]+:\d+|\d+)\])/g;

/**
 * Recursively replace XML-illegal control characters and lone surrogates with U+FFFD,
 * preserving valid UTF-16 surrogate pairs (such as supplementary CJK glyphs and emoji).
 */
export function cleanText<T>(value: T): T {
  if (typeof value === "string") {
    return value.toWellFormed().replace(INVALID_TEXT_RE, "\ufffd") as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cleanText(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = cleanText(v);
    }
    return out as T;
  }
  return value;
}

const PROVENANCE_STAMP_RE =
  /【(?:公司披露|管理层指引|一致预期|第三方实测|第三方研究|媒体转述|自主估算|自主测算|公告披露|公开披露|实际披露值|基准预测假设|高置信度|中置信度|低置信度)(?:[｜|／/、][^】]{1,20})?】\s*/g;

/**
 * Strip repetitive robotic provenance rubber-stamp prefixes such as `【公司披露】`
 * or `【自主估算】` while keeping the underlying prose and citations intact.
 */
export function stripProvenanceStampTags(text: string): string {
  const cleaned = text.replace(PROVENANCE_STAMP_RE, "").trim();
  return cleaned.length > 0 ? cleaned : text.trim();
}

/**
 * Validate and canonicalize inline bracket citations (`[plan:1]`, `[profile]`, etc.).
 * Throws an Error with a user-safe Chinese message on malformed or unknown citations.
 */
export function normalizeCitations(
  text: unknown,
  allowed: ReadonlySet<string>,
  where = "正文",
): string {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error(`${where}须为非空字符串`);
  }
  if (!text.isWellFormed()) {
    throw new Error(`${where}含无效字符，请重新输出文本`);
  }
  if (HTTP_URL_RE.test(text)) {
    throw new Error(`${where}含网址，请改用来源编号`);
  }

  return text.trim().replace(CITATION_BRACKET_RE, (matched) => {
    if (matched.length === 1) {
      throw new Error(`${where}的引用括号不配对`);
    }
    const group = matched.slice(1, -1).trim();
    const keys = group.split(/[,，、;；]/).map((part) => part.trim().replace(/\s*[:：]\s*/g, ":"));
    if (keys.length === 0 || keys.some((k) => !allowed.has(k))) {
      throw new Error(`${where}含未知引用，请使用本次提供的网页编号或数据来源`);
    }
    return keys.map((key) => `[${key}]`).join("");
  });
}

export interface ParsedSourceLine {
  label: string;
  host: string | null;
  url: string | null;
}

/**
 * Parse a `数据来源` line of the form `"[12] Title · https://example.com/path"`.
 */
export function parseSourceLine(line: string): ParsedSourceLine {
  const sep = " · ";
  const idx = line.lastIndexOf(sep);
  if (idx > 0) {
    const prefix = line.slice(0, idx);
    const candidate = line.slice(idx + sep.length);
    if (prefix && SOURCE_URL_RE.test(candidate)) {
      try {
        const parsed = new URL(candidate);
        if (parsed.hostname) {
          return {
            label: `${prefix}${sep}`,
            host: parsed.hostname,
            url: candidate,
          };
        }
      } catch {
        // Fall through to plain text.
      }
    }
  }
  return { label: line, host: null, url: null };
}

export type CitationSegment =
  { kind: "text"; text: string } | { kind: "citation"; raw: string; id: string };

/**
 * Split prose or table cell text into alternating plain-text and citation segments.
 * Use `mode = "numeric"` for final numbered reports (`[1]`) or `"all"` for live/legacy views.
 */
export function splitCitationSegments(
  text: string,
  mode: "numeric" | "all" = "all",
): CitationSegment[] {
  const regex = mode === "numeric" ? NUMERIC_CITATION_RE : ALL_CITATION_RE;
  const parts = String(text).split(regex);
  const segments: CitationSegment[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) {
      segments.push({ kind: "citation", raw: part, id: part.slice(1, -1) });
    } else {
      segments.push({ kind: "text", text: part });
    }
  }
  return segments;
}

const TRACKING_QUERY_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "fbclid",
  "gclid",
  "msclkid",
  "srsltid",
  "ref",
  "ref_src",
  "igshid",
  "mc_cid",
  "mc_eid",
  "_hsenc",
  "_hsmi",
  "edition",
  "download",
]);

const SEC_ACCESSION_RE = /(?:^|\/)(\d{10})-?(\d{2})-?(\d{6})(?:\/|$)/;
const SEC_URL_HINT_RE = /(?:sec\.gov|sec-filings|edgar|10-[qk]|8-k)/i;

/**
 * Strip tracking query parameters from a URL for clean human-readable display
 * while preserving the original host, path, and meaningful query parameters.
 */
export function cleanCitationDisplayUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const kept: Array<[string, string]> = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (
        TRACKING_QUERY_PARAMS.has(lower) ||
        lower.startsWith("utm_") ||
        (lower === "source" && /^(?:openai|chatgpt)$/i.test(v.trim()))
      ) {
        continue;
      }
      kept.push([k, v]);
    }
    parsed.search = "";
    for (const [k, v] of kept) {
      parsed.searchParams.append(k, v);
    }
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

/**
 * Canonicalize a citation URL for deduplication:
 * - Normalizes SEC EDGAR accession numbers across sec.gov and corporate IR mirrors (.htm/.pdf)
 * - Normalizes scheme & host case and removes default ports
 * - Strips URL fragments (`#page=3`, `#section`) so citations to the same document merge
 * - Removes common tracking/edition query parameters and sorts remaining query keys
 * - Strips redundant trailing slashes on non-root paths
 */
export function canonicalizeCitationUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (SEC_URL_HINT_RE.test(`${parsed.hostname}${parsed.pathname}`)) {
      const acc = SEC_ACCESSION_RE.exec(parsed.pathname);
      if (acc) {
        return `sec:accession:${acc[1]}-${acc[2]}-${acc[3]}`;
      }
    }
    parsed.hash = "";
    const kept: Array<[string, string]> = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (
        TRACKING_QUERY_PARAMS.has(lower) ||
        lower.startsWith("utm_") ||
        (lower === "source" && /^(?:openai|chatgpt)$/i.test(v.trim()))
      ) {
        continue;
      }
      kept.push([k, v]);
    }
    kept.sort((a, b) =>
      a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
    );
    parsed.search = "";
    for (const [k, v] of kept) {
      parsed.searchParams.append(k, v);
    }
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

/**
 * Collapse duplicate numeric citation tags within contiguous runs (e.g. `[7][7]` -> `[7]`,
 * `[3][7][3]` -> `[3][7]`) after canonical URL merging.
 */
export function collapseDuplicateCitations(text: string): string {
  return text.replace(/(?:\[\d+\]){2,}/g, (run) => {
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const match of run.matchAll(/\[\d+\]/g)) {
      const tag = match[0];
      if (!seen.has(tag)) {
        seen.add(tag);
        unique.push(tag);
      }
    }
    return unique.join("");
  });
}

/**
 * Collect all web citation links from the selected workflow steps' search rounds.
 */
export function collectReferences(
  steps: Readonly<Record<string, Pick<StepState, "rounds"> | undefined>>,
  names?: Iterable<string>,
): Record<string, CitationLink> {
  const refs: Record<string, CitationLink> = {};
  const keys = names ? Array.from(names) : Object.keys(steps);
  for (const name of keys) {
    const step = steps[name];
    if (!step?.rounds) continue;
    for (const round of step.rounds) {
      for (const [ref, link] of Object.entries(round.citations)) {
        refs[ref] = link;
      }
    }
  }
  return refs;
}
