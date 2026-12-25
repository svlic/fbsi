/**
 * Vertical slice for the `industry` research step (公司与行业分析师 · 比较行业与选择估值方法).
 * Fixes Drift #1: enforces `method_rationale` <= 200 chars to match the prompt contract.
 */

import { z } from "zod";
import { FINDINGS_COLUMNS } from "./business.js";
import type { FieldSpec, ProseFieldSpec, StepSlice } from "./registry.js";

const PERCENT_RE = /^[+-]?\d{1,4}(?:\.\d+)?%$/;

export const METHOD_RATIONALE_SPEC: ProseFieldSpec = {
  kind: "prose",
  name: "method_rationale",
  description: "选法依据",
  maxChars: 200,
};

export const INDUSTRY_FIELDS: Readonly<Record<string, FieldSpec>> = {
  industry: {
    kind: "prose",
    name: "industry",
    description: "从上下游公开数据检验市场空间、供需约束与周期位置，避免把公司收入当市场规模",
    maxChars: 450,
  },
  competition: {
    kind: "prose",
    name: "competition",
    description:
      "解释客户为何选择或替代这家公司、核心竞争壁垒、同业估值差异及口径局限（估值选法理由单列于 method_rationale，勿混入本段）",
    maxChars: 450,
  },
  comparison: {
    kind: "table",
    name: "comparison",
    columns: ["可比公司或产品", "同期经营或产品证据", "可比边界和竞争影响"],
    minRows: 0,
    maxRows: 8,
  },
  balance: {
    kind: "table",
    name: "balance",
    columns: ["产品与期间", "有效供给同比", "需求同比", "统计范围与出处"],
    minRows: 0,
    maxRows: 8,
    requireWebCitation: true,
  },
  capacity: {
    kind: "table",
    name: "capacity",
    columns: ["投产或认证窗口", "厂商与项目", "有效供给及需求对照", "对价格和销量假设的影响"],
    minRows: 0,
    maxRows: 8,
  },
  findings: {
    kind: "table",
    name: "findings",
    columns: FINDINGS_COLUMNS,
    minRows: 0,
    maxRows: 8,
  },
};

export const industryStep: StepSlice = {
  key: "industry",
  focus: ["核查上下游供需变化", "核查核心对手同期可比经营或产品数据"],
  fields: INDUSTRY_FIELDS,

  buildSchema(fieldKeys, options) {
    const shape: Record<string, z.ZodType> = {};
    for (const k of fieldKeys) {
      const spec = INDUSTRY_FIELDS[k];
      if (!spec) continue;
      shape[k] = spec.kind === "prose" ? z.string() : z.array(z.array(z.string()));
    }
    if (fieldKeys.includes("competition") && options?.methodOptions?.length) {
      shape.method = z.enum(options.methodOptions as [string, ...string[]]);
      shape.method_rationale = z.string();
    }
    return z.strictObject(shape);
  },

  formatInstructions(fields) {
    let out = "";
    if ("findings" in fields) {
      out +=
        "findings 对 topic_sources 的每个标题原样填一行，没有分配则返回 []。证据列必须引用该标题对应的网页编号。用同口径数据检验问题，解释影响的方向与机制。证据不足时写明已查到什么、还缺什么、暂不能得出的结论。其余正文不重复专题。";
    }
    if ("balance" in fields) {
      out +=
        "balance 仅列同一口径、同一期间的行业供给和需求增速，存储业区分普通DRAM与HBM位元。第二三列仅填带%数字，第四列写实际或预测、范围与网页引用；尽量覆盖至少两个可比期间以呈现变化趋势；不能匹配返回[]，并在industry解释。";
    }
    if ("competition" in fields) {
      out +=
        `有 method_options 时另给顶层 method（从中选一个键决定后续财务研究）与顶层 method_rationale（非空字符串，限${METHOD_RATIONALE_SPEC.maxChars}字，专门阐述估值方法选择依据，勿混入 competition 竞争正文）。` +
        "在 method_rationale 中引用 [industry:编号]，说明机构原文、日期和口径，结合盈利质量、资本结构和周期位置判断为何适用，说明与替代方法的取舍。没有直接证据时标明缺口，引用经营事实说明自主判断。" +
        "程序只支持列出的引擎。倍数法取可比样本滚动正倍数中位数及本公司同期基数，市净率用期末权益，不能照搬机构前瞻倍数。没有合适方法选 none。";
    }
    return out;
  },

  validateField(field, rawValues, parsedValue, ctx, allowed, result, helpers) {
    if (field === "balance") {
      const rows = parsedValue as string[][];
      for (const row of rows) {
        const citations = helpers.extractCitations(row.join(" "));
        const hasWeb = citations.some((c) => c in ctx.refs);
        const validPcts = [row[1], row[2]].every(
          (v) =>
            typeof v === "string" &&
            PERCENT_RE.test(v) &&
            Number.parseFloat(v.slice(0, -1)) >= -100,
        );
        if (!hasWeb || !validPcts) {
          throw helpers.outputError("供需增速须为百分数字符串并有网页来源，不能匹配返回[]");
        }
      }
      return rows;
    }

    if (field === "competition" && "financials" in ctx.data) {
      const selected = rawValues.method;
      const options = helpers.methodOptions(ctx.data);
      const optionKeys = Object.keys(options);
      if (typeof selected !== "string" || !(selected in options)) {
        throw helpers.outputError(`method 须从 ${optionKeys.join(", ")} 中选一个`);
      }
      const rawRationale = rawValues.method_rationale;
      if (rawRationale !== undefined && rawRationale !== null) {
        const rationale = helpers.validateProse(
          "method_rationale",
          METHOD_RATIONALE_SPEC,
          rawRationale,
          allowed,
        );
        if (!/\[industry:\d+\]/.test(rationale)) {
          throw helpers.outputError("选法依据须引用本节点网页 [industry:编号]");
        }
        result.method_rationale = rationale;
      } else if (!/\[industry:\d+\]/.test(String(parsedValue))) {
        throw helpers.outputError("选法依据须引用本节点网页 [industry:编号]");
      }
      result.method = selected;
    }

    return parsedValue;
  },
};
