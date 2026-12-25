/**
 * Vertical slice for the `plan` research step (研究主管 · 制定研究计划).
 */

import { z } from "zod";
import type { FieldSpec, StepSlice, StepValidationHelpers } from "./registry.js";

export interface PlanTopic {
  title: string;
  owner: "business" | "industry" | "quality";
  question: string;
  metric: string;
  basis: string;
}

const VALID_OWNERS = new Set(["business", "industry", "quality"]);

export const PLAN_FIELDS: Readonly<Record<string, FieldSpec>> = {
  plan: {
    kind: "prose",
    name: "plan",
    description:
      "核实公司收入模式、发展阶段和最新披露期，指出经营数据与市场定价之间最值得解释的矛盾",
    maxChars: 450,
  },
  topics: {
    kind: "table",
    name: "topics",
    columns: ["专题标题", "负责分支", "可证伪的核查问题", "复核指标", "选题依据及引用"],
    minRows: 1,
    maxRows: 3,
    requiredForCitation: true,
    objectRowKeys: ["title", "owner", "question", "metric", "basis"],
  },
};

/** Pure ticker symbol normalization. */
export function normalizeTicker(key: string): string {
  if (/^\d{1,5}\.HK$/.test(key)) {
    const num = Number.parseInt(key.slice(0, -3), 10);
    return `${String(num).padStart(4, "0")}.HK`;
  }
  const symbol = key.trim().toUpperCase();
  if (!/^[A-Z0-9.-]{1,12}$/.test(symbol)) {
    throw new Error(`Invalid ticker '${key}'. Use A-Z/0-9/./- up to 12 chars, e.g. AAPL or BRK.B`);
  }
  return symbol.replace(/^([A-Z][A-Z0-9]{0,5})\.([AB])$/, "$1-$2");
}

function validateTopicsRows(rows: string[][], helpers: StepValidationHelpers): PlanTopic[] {
  const topics: PlanTopic[] = [];
  for (let idx = 0; idx < rows.length; idx++) {
    const i = idx + 1;
    const [title, owner, question, metric, basis] = rows[idx]!;
    if (!VALID_OWNERS.has(owner)) {
      throw helpers.outputError(`第${i}行分支须为 business、industry 或 quality`);
    }
    if (title.length > 40 || question.length > 300 || metric.length > 60) {
      throw helpers.outputError(`第${i}行标题、问题、指标分别限40、300、60字`);
    }
    if (/[[\]\r\n]/.test(title + question + metric) || !/\[plan:\d+\]/.test(basis)) {
      throw helpers.outputError(`第${i}行仅在最后一列引用 [plan:编号]，其余列用单行文本`);
    }
    if (topics.some((t) => t.title === title || t.metric === metric || t.question === question)) {
      throw helpers.outputError(`第${i}行与前文的标题、问题或指标重复`);
    }
    topics.push({
      title,
      owner: owner as PlanTopic["owner"],
      question,
      metric,
      basis,
    });
  }
  return topics;
}

const COMPARABLES_SPEC: FieldSpec = {
  kind: "table",
  name: "comparables",
  columns: ["代码", "依据"],
  minRows: 0,
  maxRows: 5,
};

export const planStep: StepSlice = {
  key: "plan",
  focus: ["核实公司主营和最近披露期间", "核实与用户问题最相关的一项经营指标"],
  fields: PLAN_FIELDS,

  buildSchema(fieldKeys) {
    const shape: Record<string, z.ZodType> = {};
    if (fieldKeys.includes("plan")) {
      shape.plan = z.string();
    }
    if (fieldKeys.includes("topics")) {
      shape.topics = z.array(z.array(z.string()));
      shape.comparables = z.array(z.array(z.string())).nullable();
      shape.cyclical = z.boolean().nullable();
    }
    return z.strictObject(shape);
  },

  formatInstructions(fields) {
    let out = "";
    if ("topics" in fields) {
      out += "若产品量价和产能周期主导盈利（如存储制造商），另给顶层 cyclical:true。";
      out +=
        "另给顶层 comparables，尽量选 2 至 5 家上市同业（最多 5 行），每行是 [Yahoo 股票代码, 核心业务重合点、行业可比属性与边界（含 [plan:编号]）]。profile.peers 非空时优先从中筛选，不足时可结合网页证据补充同类型上市公司（兼顾直接产品竞争对手与同商业模式/同行业估值参照，并在依据中注明差异边界，避免仅选1家导致无法做同业倍数对照）。完全无上市可比样本才返回 []。";
      out +=
        "topics 按重要性列1至3个能改变判断的专题。用户明确问的优先，否则按公司发展阶段与经营矛盾选题。每行依次为公司专题标题（≤40字）、负责分支（业务产品用 business，供需竞争用 industry，财务资本用 quality）、具体可查的问题（≤300字）、下期可核对的指标名（≤60字）、含 [plan:编号] 的事实依据。仅最后一列放引用。各行标题、问题和指标分别唯一，不按分支凑数。";
    }
    return out;
  },

  validateField(field, rawValues, parsedValue, ctx, allowed, result, helpers) {
    if (field !== "topics") return parsedValue;
    const topics = validateTopicsRows(parsedValue as string[][], helpers);

    if ("comparables" in rawValues && rawValues.comparables !== null) {
      const peers: Record<string, string> = {};
      const profile = ctx.data.profile as { peers?: string[] } | undefined;
      const candidates =
        Array.isArray(profile?.peers) && profile.peers.length > 0 ? profile.peers : null;
      const compRows = helpers.validateTable(
        "comparables",
        COMPARABLES_SPEC,
        rawValues.comparables,
        allowed,
        ctx.refs,
      );
      for (const [ticker, basis] of compRows) {
        let code: string;
        try {
          code = normalizeTicker(ticker);
        } catch {
          throw helpers.outputError("同业股票代码格式错误");
        }
        if (code in peers || !/\[plan:\d+\]/.test(basis)) {
          throw helpers.outputError("同业代码须唯一且有 [plan:编号] 依据");
        }
        if (
          candidates !== null &&
          !candidates.includes(code) &&
          compRows.length <= candidates.length
        ) {
          // Allow supplementing when candidates has fewer than 2 entries or when expanding peer coverage
          if (candidates.length >= 3) {
            throw helpers.outputError("同业须优先来自候选清单，代码唯一且有 [plan:编号] 依据");
          }
        }
        peers[code] = basis;
      }
      result.comparables = peers;
    }

    if (rawValues.cyclical === true) {
      result.cyclical = true;
    }

    return topics;
  },
};
