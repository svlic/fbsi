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
      "梳理公司战略沿革与重大并购，按业务分部说明客户结构、收费与收入确认条件、成本与利润来源（区分单芯片/单品销售与整机/系统交付对毛利率与现金占用的差异），并评价核心管理层稳定性、关键人物依赖、近8—12季指引偏差、最新 Form 4 内部人交易与前五大机构股东变动、薪酬KPI挂钩指标及回购抵消SBC净稀释效果（具体产品规格与第三方性能实测交由 product 节点，勿在此重复展开）",
    maxChars: 900,
  },
  segments: {
    kind: "table",
    name: "segments",
    columns: ["业务或产品", "谁付费、如何收费", "最新报告期表现与同比", "跟踪指标"],
    minRows: 0,
    maxRows: 8,
  },
  customers: {
    kind: "table",
    name: "customers",
    columns: [
      "核心客户或项目",
      "规划与确定采购规模",
      "交付、验收、收入与回款节奏",
      "集中度、融资、权证或取消条款风险",
    ],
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
      "按时间对照近期关键经营事件、单季实际兑现与中长期（1—3年）收入/订单/产能爬坡路径，明确剔除集中交付后的真实内生增长，用自然叙述区分公告事实、确定采购、规划意向、管理层指引与测算推断",
    maxChars: 900,
  },
};

export const businessStep: StepSlice = {
  key: "business",
  focus: [
    "核查公司沿革、分部商业模式（含单品与整机差异）、增长来源与管理层治理（含历史指引偏差、Form 4 内部人交易与机构持股）",
    "逐户核查核心大客户订单到回款时间线、权证/集中度/取消条款及1—3年中长期爬坡路径",
  ],
  followUpRule:
    "仅当核心大客户合同/交付条款、最新 Form 4 高管内部人交易或前五大机构持股变动存在公开可查缺口时，才在末尾输出 FOLLOW_UP: 具体检索问题（每次最多一项）。",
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
    let out = "";
    if ("customers" in fields) {
      out +=
        "customers 逐户列示核心大客户或重大项目从规划意向、确定采购（PO）、交付、验收到收入确认与回款的时间节点，注明前五大客户集中度、融资能力、供应商融资、取消条款、交叉投资及权证折扣；无大客户披露或面向分散零售客户时返回 [] 并在 company/events 说明。";
    }
    if ("findings" in fields) {
      out +=
        "findings 对 topic_sources 的每个标题原样填一行，没有分配则返回 []。证据列必须引用该标题对应的网页编号。用同口径数据检验问题，解释影响的方向与机制。证据不足时写明已查到什么、还缺什么、暂不能得出的结论。其余正文不重复专题。";
    }
    return out;
  },
};
