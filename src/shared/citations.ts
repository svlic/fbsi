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
