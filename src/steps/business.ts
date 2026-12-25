/**
 * Vertical slice for the `business` research step (公司与行业分析师 · 分析商业模式与事件).
 */

import { z } from "zod";
import type { FieldSpec, StepSlice } from "./registry.js";

export const FINDINGS_COLUMNS = [
  "专题标题",
  "直接回答",
  "关键证据及口径",
  "反证或证据缺口",
  "对经营或估值假设的影响",
] as const;

export const BUSINESS_FIELDS: Readonly<Record<string, FieldSpec>> = {
  company: {
    kind: "prose",
    name: "company",
    description:
      "先概述公司业务板块构成、客户与收费机制及盈利引擎，再解释最新季报或中报中哪些业务贡献增量利润及管理层资本配置逻辑",
    maxChars: 450,
  },
  segments: {
    kind: "table",
    name: "segments",
    columns: ["业务或产品", "谁付费、如何收费", "最新报告期表现与同比", "跟踪指标"],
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
  events: {
    kind: "prose",
    name: "events",
    description:
      "按时间对照近期关键经营事件、单季实际兑现及中长期（1-3年）业绩展望/指引/订单与产能爬坡路径，区分公告、预期和推断",
    maxChars: 450,
  },
};

export const businessStep: StepSlice = {
  key: "business",
  focus: [
    "核查最新分部披露、增长来源与1-3年中长期指引",
    "核查影响定价的产品、订单或项目爬坡时间线",
  ],
  fields: BUSINESS_FIELDS,

  buildSchema(fieldKeys) {
    const shape: Record<string, z.ZodType> = {};
    for (const k of fieldKeys) {
      const spec = BUSINESS_FIELDS[k];
      if (!spec) continue;
      shape[k] = spec.kind === "prose" ? z.string() : z.array(z.array(z.string()));
    }
    return z.strictObject(shape);
  },

  formatInstructions(fields) {
    if ("findings" in fields) {
      return "findings 对 topic_sources 的每个标题原样填一行，没有分配则返回 []。证据列必须引用该标题对应的网页编号。用同口径数据检验问题，解释影响的方向与机制。证据不足时写明已查到什么、还缺什么、暂不能得出的结论。其余正文不重复专题。";
    }
    return "";
  },
};
