/**
 * Composable single-step analyst runner with per-step search budgets, depth limits,
 * FOLLOW_UP scheduling, timeout/complexity splitting (per-step search budgets),
 * Strict Structured Outputs, Retry-After handling, partial field preservation,
 * and full raw LLM trace capture.
 */

import {
  type ClockPort,
  ComplexityError,
  LlmHttpError,
  type LlmPort,
  type LlmResponse,
  LlmTransportError,
  ResearchError,
} from "../ports/index.js";
import { collectReferences } from "../shared/citations.js";
import {
  DEFAULT_SEARCH_BUDGETS,
  MAX_DEPTH,
  MAX_REQUESTS,
  MAX_SEARCHES,
} from "../shared/constants.js";
import type {
  JobRecord,
  ResearchUnit,
  SearchCall,
  SearchRound,
  Settings,
  StepState,
  TraceEntry,
} from "../shared/contracts.js";
import {
  buildInstructions,
  buildStepJsonSchema,
  DEFAULT_VALUATION_HOOKS,
  FOCUS,
  METHODS,
  methodFor,
  OutputError,
  type PlanTopic,
  resolvePrompts,
  type StepKey,
  type StepValuationHooks,
  scopeFor,
  validateStepOutput,
} from "../steps/index.js";
import { contextFor } from "./context.js";
import { collectVerificationTargets } from "./gaps.js";

export const READ_TIMEOUT = "读取空闲超时，原请求状态未知";
export const DEADLINE = "执行时限已到";
export const GATEWAY_TIMEOUT = "网关超时，原请求状态未知";

const FOLLOW_UP_SPLIT_RE = /^[ \t]*FOLLOW_UP[:：][ \t]*/m;

export interface RunnerPorts {
  llm: LlmPort;
  clock: ClockPort;
  valuation?: StepValuationHooks;
}

export type ConcurrencyScheduler = <T>(fn: () => Promise<T>) => Promise<T>;

export interface AnalyzeStepOptions {
  prompts?: Record<string, string> | null;
  signal?: AbortSignal;
  maxRequests?: number;
  /** Optional fine-grained concurrency limiter shared across the DAG workflow. */
  schedule?: ConcurrencyScheduler;
}

export function createUnit(
  title: string,
  depth = 0,
  fields?: Record<string, string | string[]> | null,
  opts?: { topic?: string | null; dedicated?: boolean; brief?: boolean },
): ResearchUnit {
  const u: ResearchUnit = {
    title,
    topic: opts?.topic ?? null,
    depth,
    fields: fields ?? null,
    kind: fields ? "format" : "search",
    status: "Pending",
    attempts: 0,
  };
  if (opts?.dedicated) u.dedicated = true;
  if (opts?.brief) u.brief = true;
  return u;
}

export function searchLimit(
  step: StepKey,
  cfg: Partial<Settings>,
  data: Record<string, unknown>,
  valuationHooks: StepValuationHooks = DEFAULT_VALUATION_HOOKS,
): number {
  const budgets = cfg.search_budgets as Record<string, number> | undefined;
  let limit =
    budgets && typeof budgets[step] === "number"
      ? Math.trunc(budgets[step])
      : (DEFAULT_SEARCH_BUDGETS[step] ?? MAX_SEARCHES);
  if (step === "quality" && methodFor(data, valuationHooks) === "cycle") {
    // Cycle DCF schedules 2 dedicated search units alongside topic searches.
    limit = Math.max(limit, 4);
  }
  return Math.min(MAX_SEARCHES, Math.max(1, limit));
}

export function depthLimit(cfg: Partial<Settings>): number {
  if (cfg.max_depth !== undefined && cfg.max_depth !== null) {
    return Math.min(MAX_DEPTH, Math.max(0, Math.trunc(cfg.max_depth)));
  }
  return MAX_DEPTH;
}

export function remainingSearches(state: StepState, maxSearches = MAX_SEARCHES): number {
  const used = (state.units ?? []).filter((u) => u.kind === "search").length;
  return Math.max(0, maxSearches - used);
}

export function recordSearch(
  step: StepKey,
  state: StepState,
  current: ResearchUnit,
  text: string,
  calls: SearchCall[],
  links: Record<string, string>,
  refs: Readonly<Record<string, { url: string; title: string }>>,
  opts?: { maxSearches?: number; maxDepth?: number; maxRequests?: number },
): void {
  const maxSearches = opts?.maxSearches ?? MAX_SEARCHES;
  const maxDepth = opts?.maxDepth ?? MAX_DEPTH;
  const maxRequests = opts?.maxRequests ?? MAX_REQUESTS;

  if (!calls.some((c) => c.status === "completed")) {
    throw new ResearchError(
      "未收到已完成的 web_search_call，无法确认原生联网，请检查模型和接口支持",
    );
  }

  const parts = text.split(FOLLOW_UP_SPLIT_RE);
  const notes = (parts[0] ?? "").trim();
  if (!notes || Object.keys(links).length === 0) {
    throw new ResearchError("联网请求未返回有效笔记和 url_citation 网页引用，无法核验来源");
  }

  const ids = new Map<string, string>();
  const prefix = `${step}:`;
  for (const [ref, link] of Object.entries(refs)) {
    if (ref.startsWith(prefix)) {
      ids.set(link.url, ref);
    }
  }

  const turn: SearchRound = {
    topic: current.title,
    calls,
    citations: {},
  };
  if (current.topic) {
    turn.assignment = current.topic;
  }
  for (const [url, title] of Object.entries(links)) {
    let ref = ids.get(url);
    if (!ref) {
      ref = `${step}:${ids.size + 1}`;
      ids.set(url, ref);
    }
    turn.citations[ref] = refs[ref] ?? { url, title };
  }

  current.notes = notes;
  state.rounds ??= [];
  state.rounds.push(turn);

  const questions = parts
    .slice(1)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (questions.length > 0) {
    turn.follow_up = questions.join("；");
  }

  state.units ??= [];
  const units = state.units;
  const seen = new Set<string>();
  for (const u of units) {
    if (u !== current) seen.add(u.title.toLowerCase());
  }
  for (const q of state.unresolved ?? []) {
    seen.add(q.toLowerCase());
  }

  const pending = units.filter((u) => u.status === "Pending").length;
  const perRoundCap = maxDepth <= 1 ? 1 : 2;
  const slots = Math.min(
    perRoundCap,
    remainingSearches(state, maxSearches),
    maxRequests - (state.requests ?? 0) - pending - 1,
  );

  let scheduled = 0;
  for (const question of questions) {
    const truncated = question.slice(0, 300);
    const key = truncated.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    if (
      key === current.title.toLowerCase() ||
      scheduled >= slots ||
      current.depth >= maxDepth ||
      question.length > 300
    ) {
      if (!state.unresolved || state.unresolved.length === 0) {
        state.events ??= [];
        state.events.push("重复或超出拆解范围的追问已列入待核实问题，整理时披露");
      }
      state.unresolved ??= [];
      state.unresolved.push(truncated);
    } else {
      scheduled += 1;
      units.push(createUnit(question, current.depth + 1, null, { topic: current.topic ?? null }));
    }
  }
}

export function deferFollowUp(state: StepState, current: ResearchUnit): boolean {
  const hasTopicEvidence = (state.rounds ?? []).some(
    (turn) =>
      (turn.assignment ?? null) === (current.topic ?? null) &&
      Object.keys(turn.citations).length > 0,
  );
  if (
    current.kind !== "search" ||
    current.depth === 0 ||
    current.response_id ||
    !hasTopicEvidence
  ) {
    return false;
  }
  current.status = "Partial";
  current.deferred = true;
  state.unresolved ??= [];
  if (!state.unresolved.includes(current.title)) {
    state.unresolved.push(current.title);
  }
  state.events ??= [];
  state.events.push("补充核查未完成，已列为待核实问题，保留已有证据继续研究");
  return true;
}

export function splitUnit(
  step: StepKey,
  state: StepState,
  current: ResearchUnit,
  opts?: { maxSearches?: number; maxRequests?: number },
): boolean {
  const maxSearches = opts?.maxSearches ?? MAX_SEARCHES;
  const maxRequests = opts?.maxRequests ?? MAX_REQUESTS;
  const depth = current.depth + 1;
  if (depth > MAX_DEPTH) return false;

  const fields = current.fields;
  state.units ??= [];
  const units = state.units;
  const pending = units.filter((u) => u.status === "Pending").length;
  const available = maxRequests - (state.requests ?? 0) - pending;

  let children: ResearchUnit[];
  if (fields && Object.keys(fields).length > 1 && available >= 2) {
    const keys = Object.keys(fields);
    const middle = Math.floor(keys.length / 2);
    children = [keys.slice(0, middle), keys.slice(middle)].map((group) => {
      const subset: Record<string, string | string[]> = {};
      const labels: string[] = [];
      for (const k of group) {
        const spec = fields[k]!;
        subset[k] = Array.isArray(spec) ? [...spec] : spec;
        labels.push(Array.isArray(spec) ? (spec[0] ?? k) : spec);
      }
      return createUnit(`整理：${labels.join("、")}`, depth, subset);
    });
  } else if (fields && available >= 1 && !current.brief) {
    children = [createUnit(`精简整理：${current.title}`, depth, fields, { brief: true })];
  } else if (!fields && remainingSearches(state, maxSearches) > 0) {
    let topics: readonly string[] =
      depth === 1 ? FOCUS[step] : [`只查一份原始披露中的一项事实：${current.title}`];
    if (depth === 1 && current.topic) {
      topics = [`查本期与可比期披露：${current.title}`, `查反证及替代解释：${current.title}`];
    }
    const rem = remainingSearches(state, maxSearches);
    children = topics
      .slice(0, rem)
      .map((t) => createUnit(t, depth, null, { topic: current.topic ?? null }));
  } else {
    return false;
  }

  const idx = units.indexOf(current);
  units.splice(idx + 1, 0, ...children);
  current.status = "Partial";
  state.events ??= [];
  state.events.push(
    `缩小范围，改为 ${children.length} 个子任务${fields ? "，长笔记按轮节选，原文已保留" : ""}`,
  );
  return true;
}

export type FailureAction = "retry" | "split" | "stop";

export function classifyFailure(
  exc: unknown,
  current: ResearchUnit,
  background: boolean,
): [string, FailureAction] {
  if (exc instanceof OutputError) {
    return [exc.message, "retry"];
  }
  if (exc instanceof ComplexityError) {
    delete current.response_id;
    return [exc.message, "split"];
  }
  if (exc instanceof ResearchError) {
    if (exc.terminal) {
      delete current.response_id;
    }
    return [exc.message, "stop"];
  }
  if (current.response_id) {
    if (exc instanceof LlmHttpError && ![429, 500, 502, 503, 504].includes(exc.status)) {
      return [`后台查询返回 HTTP ${exc.status}`, "stop"];
    }
    return ["后台查询中断或超时，已保留原请求", "retry"];
  }
  if (
    background &&
    exc instanceof LlmTransportError &&
    (exc.code === "read_timeout" || exc.code === "deadline")
  ) {
    return ["后台提交超时，未取得响应 ID，请核实计费后恢复", "stop"];
  }
  if (exc instanceof LlmTransportError) {
    if (exc.code === "read_timeout") return [READ_TIMEOUT, "split"];
    if (exc.code === "deadline") return [DEADLINE, "split"];
    if (exc.code === "connect_error") return ["网络连接失败或连接超时", "retry"];
    return ["网络中断，原请求状态未知", "stop"];
  }
  if (exc instanceof LlmHttpError) {
    const code = exc.status;
    if (code === 504) {
      return [GATEWAY_TIMEOUT, background ? "stop" : "split"];
    }
    const retryable =
      code === 429 || code === 503 || (!background && (code === 500 || code === 502));
    return [`服务返回 HTTP ${code}`, retryable ? "retry" : "stop"];
  }
  return ["模型输出未通过格式、引用或估值参数检查", "retry"];
}

export function computeRetryDelay(exc: unknown, attempt: number, clock: ClockPort): number {
  const baseDelay = 2 ** attempt;
  if (exc instanceof LlmHttpError && exc.retryAfter) {
    const hint = exc.retryAfter.trim();
    if (hint) {
      if (/^\d+$/.test(hint)) {
        const seconds = Number.parseInt(hint, 10);
        if (Number.isFinite(seconds)) return Math.max(baseDelay, seconds);
      } else {
        const parsedMs = Date.parse(hint);
        if (Number.isFinite(parsedMs)) {
          const seconds = (parsedMs - clock.now().getTime()) / 1000;
          return Math.max(baseDelay, seconds);
        }
      }
    }
  }
  return baseDelay;
}

function isAbortError(exc: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return exc instanceof DOMException && exc.name === "AbortError";
}

function appendTrace(job: JobRecord, entry: TraceEntry): void {
  job.trace ??= [];
  job.trace.push(entry);
}

export async function analyzeStep(
  step: StepKey,
  job: JobRecord,
  data: Record<string, unknown>,
  apiKey: string,
  ports: RunnerPorts,
  save: (job: JobRecord) => void | Promise<void>,
  options?: AnalyzeStepOptions,
): Promise<Record<string, unknown>> {
  const cfg = (job.config ?? {}) as Partial<Settings>;
  const state = job.steps[step]!;
  const valHooks = ports.valuation ?? DEFAULT_VALUATION_HOOKS;
  const maxRequests = options?.maxRequests ?? MAX_REQUESTS;
  const signal = options?.signal;
  const schedule: ConcurrencyScheduler = options?.schedule ?? ((fn) => fn());
  const effectivePrompts = resolvePrompts(
    options?.prompts !== undefined ? options.prompts : job.prompts,
  );
  const stepScope = scopeFor(step, effectivePrompts);
  let maxSearches = searchLimit(step, cfg, data, valHooks);
  const maxDepth = step === "verify" ? 0 : depthLimit(cfg);
  const verificationTargets = step === "verify" ? collectVerificationTargets(job, data) : undefined;

  if (!state.units) {
    // Zero-cost fast-path for `verify` when upstream branches left no verifiable public gaps.
    if (step === "verify" && (!verificationTargets || verificationTargets.length === 0)) {
      state.units = [];
      state.rounds = [];
      state.events = ["上游各分支未遗留需补查的公开披露缺口，跳过额外联网检索"];
      state.requests = 0;
      state.draft = {};
      await save(job);
      return {
        summary: "上游各分支已闭环覆盖关键公开披露，无须额外补查的公开缺口。",
        resolved: [],
        remaining_gaps: [],
      };
    }

    const plan = data.plan as { topics?: PlanTopic[] } | undefined;
    const assigned = (plan?.topics ?? [])
      .filter((t) => t.owner === step)
      .map((t) => createUnit(t.question, 0, null, { topic: t.title }));
    state.units = assigned.length > 0 ? assigned : [createUnit(`核查关键证据：${state.title}`)];
    state.rounds = [];
    state.events = [];
    state.requests = 0;
    state.draft = {};

    if (step === "business") {
      state.units.push(
        createUnit(
          "核查近3—5年塑造当前格局的战略演进与重大并购，单品与整机商业模式对毛利及现金占用的差异，核心大客户从规划到回款的订单进度及实际履约风险，以及核心/新任管理层履历背景、稳定性、近8—12季指引偏差、薪酬激励一致性及回购抵消股权激励稀释效果（仅在出现实质性主动增减持或重大股权变动时记录 Form 4 与 13F）",
          0,
          null,
          { dedicated: true },
        ),
      );
    } else if (step === "product") {
      state.units.push(
        createUnit(
          "核查公司所有核心业务线（凡占总收入≥15%或贡献主要利润/增量的产品线，严禁只查单一热点业务而遗漏传统基本盘）的在售代与未来1—2代产品路线图、技术架构与制程节点、公司技术日及权威第三方同负载实测性能/能效/TCO与主要竞品及客户自研方案的同代对比，明确各自竞争优劣势与量产窗口",
          0,
          null,
          { dedicated: true },
        ),
      );
    } else if (step === "industry") {
      state.units.push(
        createUnit(
          "核查行业主流估值范式、3/5/10年历史估值分位、分组同业估值与盈利质量对齐（重点核实 peers 中口径存疑的异常远期倍数）以及多业务 SOTP/反向DCF/PEG/FCF收益率交叉参考",
          0,
          null,
          { dedicated: true },
        ),
      );
    } else if (step === "verify" && verificationTargets && verificationTargets.length > 0) {
      const cap = Math.max(1, maxSearches);
      const grouped: string[] = [];
      if (verificationTargets.length <= cap) {
        for (const t of verificationTargets) grouped.push(t.question);
      } else {
        for (let i = 0; i < cap - 1; i++) {
          grouped.push(verificationTargets[i]!.question);
        }
        grouped.push(
          verificationTargets
            .slice(cap - 1)
            .map((t) => t.question)
            .join("；"),
        );
      }
      state.units = grouped.map((q) => createUnit(q, 0, null, { dedicated: true }));
    } else if (step === "review") {
      state.units = [
        createUnit(
          "核查外部宏观与地缘压力测试（利率/出口限制/地缘风险/关税/能源）、核心反方论证（商业回报不足/资本开支见顶/自研替代/价格竞争/整机稀释毛利）、上行催化与估值方法复核",
        ),
        createUnit(
          "检索最新财报后4至6家署名券商及研究机构的评级、目标价、估值方法与核心假设（区分原报与媒体转述）",
          0,
          null,
          { dedicated: true },
        ),
      ];
    } else if (step === "quality" && methodFor(data, valHooks) === "cycle") {
      for (const question of [
        "用年报和行情复盘前两轮完整周期及本轮，查量价、毛利率峰值持续期、库存天数、扩产、EPS、FCF、股价领先期及高低点PE/PB，检验低PE是否预示回落",
        "查公司最新季报原表，核对年报后各单季收入、GAAP营业利润与EBIT差异、折旧、资本开支、营运资金增加、期末现金、债务和普通股数及下季指引。核对产品份额、锁价和返还条款、投产与维护预算、折旧寿命、回购限制及正常化再投资依据",
      ]) {
        state.units.push(createUnit(question, 0, null, { dedicated: true }));
      }
    } else if (step === "quality") {
      state.units.push(
        createUnit(
          "核查最新10-Q/10-K的GAAP与非GAAP核心调节表（股权激励、并购摊销、客户权证冲减、分部与集团费用）、单季与累计FCF及扣SBC所有者自由现金流、应收账龄/DSO-DIO-DPO营运资本变动、采购承诺/租赁/担保逐年到期表与OCF覆盖能力、ROIC/归一化增量ROIC与ROE杜邦、统一预测稀释股本桥，以及分业务量价驱动的新增收入桥与3—5年三表联动预测依据",
          0,
          null,
          { dedicated: true },
        ),
      );
    }
    const initialSearchCount = state.units.filter((u) => u.kind === "search").length;
    maxSearches = Math.min(MAX_SEARCHES, Math.max(maxSearches, initialSearchCount));
  } else {
    state.rounds ??= [];
    state.events ??= [];
    state.requests ??= 0;
    state.draft ??= {};
    state.events.push(
      `从检查点继续：复用 ${state.rounds.length} 轮联网笔记、${Object.keys(state.draft).length} 个字段`,
    );
  }

  const seconds = cfg.timeout ?? 300;
  const retries = cfg.retries ?? 1;
  const background = Boolean(cfg.background);
  const baseUrl = cfg.base ?? "";
  const model = cfg.model ?? "";

  const refreshStepStatus = () => {
    const anyRetrying = (state.units ?? []).some((u) => u.status === "Retrying");
    state.status = anyRetrying ? "Retrying" : "Running";
  };

  const runUnit = async (current: ResearchUnit, unitSignal?: AbortSignal): Promise<void> => {
    const search = current.kind === "search";
    if (
      current.status === "Failed" &&
      (current.error === READ_TIMEOUT ||
        current.error === DEADLINE ||
        current.error === GATEWAY_TIMEOUT) &&
      deferFollowUp(state, current)
    ) {
      await save(job);
      return;
    }

    for (let n = 0; n <= retries; n++) {
      if (unitSignal?.aborted) {
        throw unitSignal.reason ?? new DOMException("Aborted", "AbortError");
      }

      if (
        (state.requests ?? 0) >= maxRequests - 1 &&
        (current.status === "Pending" || current.status === "Retrying") &&
        deferFollowUp(state, current)
      ) {
        state.events ??= [];
        state.events.push("为整理结论保留最后一次生成请求");
        await save(job);
        return;
      }

      const context = contextFor(step, job, data, current, valHooks, verificationTargets);
      let prompt = buildInstructions(
        step,
        state,
        current,
        typeof context.valuation_method === "string" ? context.valuation_method : null,
        effectivePrompts,
      );
      if (step === "quality") {
        const category = valHooks.framework(data.profile as never, data.financials as never);
        if (category !== "dcf") {
          prompt += effectivePrompts[`method.${category}`] ?? METHODS[category] ?? "";
        }
      }
      if (current.feedback) {
        prompt += `上次输出未通过校验：${current.feedback}。只返回本次要求的键。`;
      }

      if (current.response_id) {
        state.events ??= [];
        state.events.push("查询供应商原请求，未重新提交");
      } else if ((state.requests ?? 0) >= maxRequests) {
        current.status = "Failed";
        current.error = "已达生成请求预算上限，请新建研究";
        throw new ResearchError(current.error);
      } else {
        state.requests = (state.requests ?? 0) + 1;
      }

      current.status = n > 0 ? "Retrying" : "Running";
      current.attempts += 1;
      delete current.error;
      refreshStepStatus();
      await save(job);

      const startMs = ports.clock.monotonicMs();
      let rawResponse: LlmResponse | null = null;

      try {
        const schemaBundle =
          !search && current.fields
            ? buildStepJsonSchema(step, Object.keys(current.fields), {
                method:
                  typeof context.valuation_method === "string" ? context.valuation_method : null,
                methodOptions:
                  context.method_options && typeof context.method_options === "object"
                    ? Object.keys(context.method_options as Record<string, unknown>)
                    : undefined,
              })
            : null;

        rawResponse = await schedule(() =>
          ports.llm.respond({
            baseUrl,
            apiKey,
            model,
            instructions: prompt,
            context,
            search,
            background,
            timeoutMs: seconds * 1000,
            responseId: current.response_id,
            signal: unitSignal,
            onResponseId: async (id) => {
              current.response_id = id;
              await save(job);
            },
            ...(schemaBundle
              ? { jsonSchema: schemaBundle.jsonSchema, schemaName: schemaBundle.schemaName }
              : {}),
          }),
        );

        delete current.response_id;
        const fullRefs = collectReferences(job.steps, [...Object.keys(data), step]);

        if (search) {
          recordSearch(
            step,
            state,
            current,
            rawResponse.text,
            rawResponse.calls,
            rawResponse.links,
            fullRefs,
            { maxSearches, maxDepth, maxRequests },
          );
        } else {
          const result = validateStepOutput(
            step,
            rawResponse.text,
            context.materials as Record<string, unknown>,
            context.references as Record<string, unknown>,
            current.fields ?? {},
            context.topic_sources as Record<string, readonly string[]> | undefined,
            { completed: state.draft, valuation: valHooks },
          );
          state.draft ??= {};
          Object.assign(state.draft, result);
        }

        appendTrace(job, {
          timestamp: ports.clock.nowIso(),
          step,
          unit: current.title,
          kind: search ? "llm_search" : "llm_format",
          input: {
            model,
            search,
            background,
            depth: current.depth,
            instructions: prompt,
            context,
          },
          output: rawResponse,
          duration_ms: Math.max(0, Math.round(ports.clock.monotonicMs() - startMs)),
        });
      } catch (exc) {
        if (isAbortError(exc, unitSignal)) {
          throw exc;
        }

        const [error, action] = classifyFailure(exc, current, background);

        // Always record trace entry (including raw failed LLM output on OutputError!).
        appendTrace(job, {
          timestamp: ports.clock.nowIso(),
          step,
          unit: current.title,
          kind: search ? "llm_search" : "llm_format",
          input: {
            model,
            search,
            background,
            depth: current.depth,
            instructions: prompt,
            context,
          },
          output: rawResponse,
          duration_ms: Math.max(0, Math.round(ports.clock.monotonicMs() - startMs)),
          error,
        });

        if (exc instanceof OutputError && current.fields) {
          state.draft ??= {};
          Object.assign(state.draft, exc.valid);
          const remainingFields: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(current.fields)) {
            if (!(k in exc.valid)) {
              remainingFields[k] = v;
            }
          }
          current.fields = remainingFields;
          current.feedback = error;
        }

        current.status = "Failed";
        current.error = error;
        state.events ??= [];
        const event = `${current.title}：${error}`;
        if (state.events.length === 0 || state.events[state.events.length - 1] !== event) {
          state.events.push(event);
        }

        // Pass per-step `maxSearches` instead of the global search budget.
        if (
          action === "split" &&
          (deferFollowUp(state, current) ||
            splitUnit(step, state, current, { maxSearches, maxRequests }))
        ) {
          await save(job);
          return;
        }

        const delay = computeRetryDelay(exc, n, ports.clock);
        if (action === "retry" && n < retries && delay <= seconds) {
          current.status = "Retrying";
          refreshStepStatus();
          if (delay > 2 ** n) {
            state.events.push(`服务要求等待，约 ${Math.round(delay)} 秒后重试`);
          }
          await save(job);
          await ports.clock.sleep(delay * 1000, unitSignal);
          continue;
        }

        const transient =
          (action === "retry" &&
            (exc instanceof LlmHttpError || exc instanceof LlmTransportError)) ||
          (!background && exc instanceof LlmTransportError && exc.code === "network_interrupted");
        if (search && transient && deferFollowUp(state, current)) {
          await save(job);
          return;
        }

        throw new ResearchError(error, { cause: exc });
      }

      delete current.feedback;
      current.status = "Completed";
      refreshStepStatus();
      await save(job);
      return;
    }
  };

  while (true) {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }

    // Run all ready sibling search units in the current wave concurrently under `schedule`.
    const pendingSearches = state.units.filter(
      (u) => u.kind === "search" && u.status !== "Completed" && u.status !== "Partial",
    );
    if (pendingSearches.length === 1) {
      await runUnit(pendingSearches[0]!, signal);
      continue;
    }
    if (pendingSearches.length > 1) {
      const waveController = new AbortController();
      const onParentAbort = () => waveController.abort(signal?.reason);
      signal?.addEventListener("abort", onParentAbort, { once: true });
      let firstError: unknown = null;
      try {
        await Promise.allSettled(
          pendingSearches.map((u) =>
            runUnit(u, waveController.signal).catch((err) => {
              if (firstError === null && !isAbortError(err, waveController.signal)) {
                firstError = err;
                waveController.abort(err);
              } else if (firstError === null && signal?.aborted) {
                firstError = err;
              }
            }),
          ),
        );
      } finally {
        signal?.removeEventListener("abort", onParentAbort);
      }
      if (firstError !== null) {
        throw firstError;
      }
      continue;
    }

    // Once all searches finish, run format units sequentially to keep `completed_fields` consistent.
    let current = state.units.find(
      (u) => u.kind === "format" && u.status !== "Completed" && u.status !== "Partial",
    );
    if (!current) {
      const missing: Record<string, string | string[]> = {};
      for (const [k, spec] of Object.entries(stepScope)) {
        if (!(k in (state.draft ?? {}))) {
          missing[k] = Array.isArray(spec) ? [...spec] : spec;
        }
      }
      if (step === "quality" && !("assumptions" in (state.draft ?? {}))) {
        missing.forecast = stepScope.forecast!;
      }
      if (Object.keys(missing).length === 0) {
        return state.draft ?? {};
      }
      current = createUnit("整理研究结论", 0, missing);
      state.units.push(current);
    }

    await runUnit(current, signal);
  }
}
