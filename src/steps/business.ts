/**
 * Vertical slice for the `business` research step (公司与行业分析师 · 分析商业模式与事件).
 */

import { z } from "zod";
import type { FieldSpec, StepSlice } from "./registry.js";

export const FINDINGS_COLUMNS = [
  "专题标题",
  "直接回答",
  "关键证据及口径",
  "反证或风险边界",
  "核心结论与经营影响",
] as const;

export const BUSINESS_FIELDS: Readonly<Record<string, FieldSpec>> = {
  company: {
    kind: "prose",
    name: "company",
    description:
      "聚焦近3—5年直接重塑当前收入与成本结构的战略演进及重大并购（略去十余年前的早期并购，保持前后因果衔接），按业务分部说明客户结构、收费与收入确认条件、单品与整机/系统交付对毛利率与现金占用的差异；评价管理层稳定性与关键人物依赖时，须简要交代新任或核心高管的过往履历与业务背景，结合近8—12季指引偏差、薪酬KPI挂钩指标及回购抵消股权激励（SBC）净稀释效果；仅当高管出现实质性主动增减持（Form 4）或机构出现显著主动建仓/减仓（13F）时披露，略去常规纳税扣缴、例行小额10b5-1计划及被动指数基金微幅变动（具体产品规格与第三方性能实测交由 product 节点）",
    maxChars: 900,
  },
  segments: {
    kind: "table",
    name: "segments",
    columns: ["业务或产品", "谁付费、如何收费", "最新报告期表现与同比", "盈利驱动与当前判断"],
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
      "履约与盈利关键风险",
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
      "按时间对照近期关键经营事件、最新已披露单季实际兑现与中长期（1—3年）收入/订单/产能爬坡路径，明确剔除集中交付后的真实内生增长，用自然叙述区分公告事实、确定采购、规划意向与管理层指引（直接使用最新10-Q/业绩公告数据，勿在正文反复说明数据商季度标签缺失或EBIT差额）",
    maxChars: 900,
  },
};

export const businessStep: StepSlice = {
  key: "business",
  focus: [
    "核查近3—5年塑造当前格局的战略与重大并购、分部商业模式（含单品与整机差异）、增长来源与管理层治理（含核心高管履历背景、历史指引偏差、薪酬KPI及回购抵消SBC效果；仅在存在实质性主动交易信号时记录Form 4与13F）",
    "逐户核查核心大客户订单到回款时间线、履约与盈利关键风险及1—3年中长期爬坡路径",
  ],
  followUpRule:
    "仅当核心大客户已公开的合同/交付/退款安排，或近期存在实质性管理层变动/异常主动内部人交易且缺少一手披露时，才在末尾输出 FOLLOW_UP: 具体检索问题（每次最多一项；严禁为未公开私有合同条款或常规纳税扣缴 Form 4 发起追问）。",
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
    if ("segments" in fields) {
      out +=
        "segments 第4列「盈利驱动与当前判断」须给出基于当前数据的盈利驱动分析与结论（如定价权、毛利拖累项、增长韧性），严禁仅罗列未经分析的未来跟踪指标名词（未来跟踪统一交由终审章节）。";
    }
    if ("customers" in fields) {
      out +=
        "customers 逐户列示核心大客户或重大项目从规划意向、确定采购、交付、验收到收入确认与回款的时间节点；第4列「履约与盈利关键风险」只写该客户实际存在的具体风险（如权证摊薄、客户融资依赖、主机周期波动、高集中度或退款义务），不适用项直接略过，严禁每行机械堆砌“未披露权证/融资/取消条款”等无效负向说明；无大客户披露或面向分散零售客户时返回 [] 并在 company/events 说明。";
    }
    if ("findings" in fields) {
      out +=
        "findings 对 topic_sources 的每个标题原样填一行，没有分配则返回 []。证据列必须引用该标题对应的网页编号。四个内容列将按顺序连贯渲染为专题小节正文：须保持上下文逻辑顺畅，第5列写成面向读者的自然收束判断与业务影响，严禁写成生硬的内部建模指令（如“提高某权重、基准假设宜维持某值”）。其余正文不重复专题。";
    }
    return out;
  },
};
