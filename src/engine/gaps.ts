/**
 * Semantic gap deduplication, current-vs-future classification, and verification target
 * collection shared between the `verify` gap-closure step and the report audit compiler.
 */

import type { JobRecord, PeersSnapshot } from "../shared/contracts.js";

const URL_AND_BRACKET_RE = /https?:\/\/\S+|\[[^\]]*\]/gi;

/**
 * Indicators that a gap refers to an already-published filing, historical valuation metric,
 * or current market consensus — NOT a future unannounced reporting event.
 */
const CURRENT_DISCLOSURE_RE =
  /(?:10-[KQ]|Form\s*4|Section\s*16|13F|maturity\s*schedule|purchase\s*obligations|lease\s*maturity|guarantees|percentile|historical|trailing|consensus|forward\s*PE|EV\s*\/\s*Sales|EV\s*\/\s*EBITDA|ROIC|分位|历史|到期|采购承诺|租赁|担保|内部人|口径|实测|规格|份额|同业)/i;

/**
 * Explicit future reporting or milestone tracking cues (unannounced future quarters,
 * upcoming S-1 filings, expected future deliveries/payments).
 */
const EXPLICIT_FUTURE_RE =
  /(?:Q\+[1-4]|财报发布后|下季(?:财报|指引|业绩|验证)|下半年(?:量产|发布|验证)|首次公开\s*S-1|预计交付|预计到账|未来[一二三四两\d]+(?:季|个季度)|待(?:下期|后续)财报|后续季度)/i;

const ENGLISH_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "latest",
  "chart",
  "filings",
  "sec",
  "edgar",
  "december",
  "november",
  "october",
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
]);

/** Clean raw URLs and inline citation brackets from a gap string. */
export function cleanGapText(raw: string): string {
  return raw.replace(URL_AND_BRACKET_RE, "").replace(/\s+/g, " ").trim();
}

/**
 * Classify whether an unresolved item represents a future event to track (`true`)
 * rather than a currently verifiable public-disclosure gap (`false`).
 *
 * Fixes false positives where published 10-K maturity schedules (`2027-2031`) or
 * current consensus forecasts (`FY2027 consensus EPS`) were misclassified as future events.
 */
export function isFutureTrackingItem(text: string): boolean {
  const clean = cleanGapText(text);
  if (!clean) return false;
  if (EXPLICIT_FUTURE_RE.test(clean)) return true;
  if (CURRENT_DISCLOSURE_RE.test(clean)) return false;
  return /(?:后续|未来|下季|下半年)/.test(clean);
}

/** Extract normalized semantic tokens (alphanumeric words + CJK bigrams) for deduplication. */
export function gapTokens(text: string): Set<string> {
  const clean = cleanGapText(text).toLowerCase();
  const tokens = new Set<string>();

  for (const m of clean.matchAll(/[a-z0-9][a-z0-9._/-]{1,}/g)) {
    const word = m[0].replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
    if (word.length < 2) continue;
    if (/^\d{4}$/.test(word) || ENGLISH_STOPWORDS.has(word)) continue;
    tokens.add(word);
  }

  for (const m of clean.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0];
    if (seg.length === 2) {
      tokens.add(seg);
    } else {
      for (let i = 0; i < seg.length - 1; i++) {
        tokens.add(seg.slice(i, i + 2));
      }
    }
  }

  return tokens;
}

/** Compute overlap similarity between two gap descriptions (max of Jaccard and subset containment). */
export function gapSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const tok of smaller) {
    if (larger.has(tok)) intersection += 1;
  }
  if (intersection === 0) return 0;
  const union = a.size + b.size - intersection;
  const jaccard = intersection / union;
  const containment = intersection / smaller.size;
  return containment >= 0.72 && smaller.size >= 3 ? Math.max(jaccard, containment) : jaccard;
}

/**
 * Semantically deduplicate a prioritized list of gap strings, preserving the earliest
 * (highest-priority) phrasing whenever two entries describe the same underlying gap.
 */
export function dedupeSemanticGaps(items: readonly string[], threshold = 0.5): string[] {
  const kept: Array<{ text: string; norm: string; tokens: Set<string> }> = [];
  for (const raw of items) {
    const text = cleanGapText(raw);
    if (!text) continue;
    const norm = text.toLowerCase();
    const tokens = gapTokens(text);
    const isDup = kept.some(
      (existing) =>
        existing.norm === norm ||
        (existing.tokens.size > 0 &&
          tokens.size > 0 &&
          gapSimilarity(existing.tokens, tokens) >= threshold),
    );
    if (!isDup) {
      kept.push({ text, norm, tokens });
    }
  }
  return kept.map((entry) => entry.text);
}

export interface VerificationTarget {
  readonly sourceStep: string;
  readonly kind: "gap" | "peer_anomaly";
  readonly question: string;
}

const UPSTREAM_GAP_ORDER = ["quality", "business", "product", "industry"] as const;

/**
 * Public-filing / market-data verification cues that SHOULD still be verified even if a query
 * also mentions product/customer context (e.g. SEC 10-K/10-Q/Form 4, earnings calls, valuation multiples).
 */
const PUBLIC_FILING_OR_MARKET_CUE_RE =
  /(?:10-[KQ]|Form\s*4|Section\s*16|8-K|13F|SEC|EDGAR|电话会|业绩公告|年报|季报|附注|到期|采购承诺|租赁|担保|分位|历史估值|远期\s*PE|forward\s*PE|EV\s*\/\s*Sales|一致预期|共识|consensus|percentile)/i;

/**
 * Structurally non-public or non-existent data queries that waste `verify` search cycles
 * after upstream branches already searched at depth 0–1 (e.g. standardized multi-vendor full-rack
 * TCO / failure-recovery benchmarks, unannounced next-gen final process specs, confidential private terms).
 */
const UNVERIFIABLE_GAP_RE =
  /(?:相同模型.{0,24}(?:TCO|功耗|能耗)|统一(?:精度|条件|功耗|集群).{0,20}(?:TCO|能耗|实测)|含故障停机的完整\s*TCO|每百万\s*token\s*(?:TCO|能耗)|同功耗独立性能测试|正式制程.{0,12}量产窗口|未公开.{0,10}(?:取消赔偿|私有条款|客户身份))/i;

/**
 * Identify gaps that ask for structurally non-public / non-existent benchmarks or unreleased specs
 * without referencing an actual public filing or market-data source.
 */
export function isUnverifiablePrivateGap(text: string): boolean {
  const clean = cleanGapText(text);
  if (!clean) return true;
  if (PUBLIC_FILING_OR_MARKET_CUE_RE.test(clean)) return false;
  return UNVERIFIABLE_GAP_RE.test(clean);
}

/**
 * Deterministically collect high-impact, currently verifiable public-disclosure gaps
 * and unresolved peer data-quality anomalies for the `verify` gap-closure node.
 *
 * Returns an empty array when upstream branches left no verifiable gaps, enabling
 * `verify` to short-circuit cleanly with zero LLM calls.
 */
export function collectVerificationTargets(
  job: Pick<JobRecord, "steps">,
  data: Record<string, unknown>,
  maxTargets = 3,
): VerificationTarget[] {
  const candidates: VerificationTarget[] = [];

  for (const stepKey of UPSTREAM_GAP_ORDER) {
    const step = job.steps[stepKey];
    if (!step) continue;
    const deferred = (step.units ?? []).filter((u) => u.deferred).map((u) => u.title);
    const rawItems = [...deferred, ...(step.unresolved ?? [])];
    for (const raw of rawItems) {
      const clean = cleanGapText(raw);
      if (!clean || isFutureTrackingItem(clean) || isUnverifiablePrivateGap(clean)) continue;
      candidates.push({ sourceStep: stepKey, kind: "gap", question: clean });
    }
  }

  // Check if any peer had a Yahoo Finance anomaly_note that industry did not already reconcile.
  const peers = data.peers as Partial<PeersSnapshot> | undefined;
  const industryResult = data.industry as Record<string, unknown> | undefined;
  const industrySerialized = industryResult ? JSON.stringify(industryResult) : "";
  if (peers?.multiples && typeof peers.multiples === "object") {
    for (const [ticker, m] of Object.entries(peers.multiples)) {
      if (!m || typeof m.anomaly_note !== "string" || !m.anomaly_note) continue;
      // If industry did not even mention this ticker in its valuation rationale/benchmark,
      // add it as a targeted verification item.
      if (!industrySerialized.includes(ticker)) {
        candidates.push({
          sourceStep: "peers",
          kind: "peer_anomaly",
          question: `核实同业 ${ticker} 最新财年一致预期 EPS、真实远期市盈率与口径差异（数据源提示：${m.anomaly_note}）`,
        });
      }
    }
  }

  // Semantically deduplicate while preserving source metadata.
  const kept: Array<{ target: VerificationTarget; norm: string; tokens: Set<string> }> = [];
  for (const target of candidates) {
    const norm = target.question.toLowerCase();
    const tokens = gapTokens(target.question);
    const isDup = kept.some(
      (existing) =>
        existing.norm === norm ||
        (existing.tokens.size > 0 &&
          tokens.size > 0 &&
          gapSimilarity(existing.tokens, tokens) >= 0.5),
    );
    if (!isDup) {
      kept.push({ target, norm, tokens });
      if (kept.length >= maxTargets) break;
    }
  }
  return kept.map((entry) => entry.target);
}
