/**
 * Vertical slice for the `product` research step (产品与技术分析师 · 分析产品矩阵与竞争力).
 * Dedicated parallel pillar isolating product roadmaps, architecture/process nodes,
 * and third-party performance/power/TCO benchmarks from macro industry supply-demand.
 */

import { z } from "zod";
import { FINDINGS_COLUMNS } from "./business.js";
import type { FieldSpec, StepSlice } from "./registry.js";

export const PRODUCT_FIELDS: Readonly<Record<string, FieldSpec>> = {
  product: {
    kind: "prose",
    name: "product",
    description:
      "覆盖占总收入≥15%或贡献核心利润/增量的全部主要产品线（严禁只分析单一热点业务而遗漏传统基本盘），评估各主线在售代与未来1—2代路线图、技术架构/制程/管线节奏，结合同负载第三方实测性能、能效、总拥有成本（TCO）与生态迁移成本，明确判断各条线的产品护城河、定价权与份额演进方向（不能直接计算的指标直接略去，勿在正文反复写“边界不同不能相除”等无效说明）",
    maxChars: 900,
  },
  roadmap: {
    kind: "table",
    name: "roadmap",
    columns: [
      "业务分部与产品线",
      "在售代与下一代路线图",
      "关键性能/能效/成本对标（含竞品同代）",
      "量产窗口与份额/毛利影响",
    ],
    minRows: 0,
    maxRows: 8,
  },
  comparison: {
    kind: "table",
    name: "comparison",
    columns: ["可比公司或产品", "同期经营或产品证据", "竞争格局与份额/定价影响"],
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

export const productStep: StepSlice = {
  key: "product",
  focus: [
    "核查占总收入≥15%或核心增量的全部产品线在售代与未来1—2代产品路线图、架构/制程节点、平台导入与量产窗口",
    "核查公司技术日及权威第三方同负载实测性能、能效、总拥有成本（TCO）与主要竞品及客户自研方案的同代对比",
  ],
  followUpRule:
    "仅当占总收入≥15%的核心在售/已官宣产品线缺少公开可查的官方发布规格或已有权威第三方评测数据时，才在末尾输出 FOLLOW_UP: 具体检索问题（每次最多一项；严禁追问尚未官宣的远期未发布产品规格或公开市场不存在的跨厂商统一机柜TCO实测）。",
  fields: PRODUCT_FIELDS,

  buildSchema(fieldKeys) {
    const shape: Record<string, z.ZodType> = {};
    for (const k of fieldKeys) {
      const spec = PRODUCT_FIELDS[k];
      if (!spec) continue;
      shape[k] = spec.kind === "prose" ? z.string() : z.array(z.array(z.string()));
    }
    return z.strictObject(shape);
  },

  formatInstructions(fields) {
    let out = "";
    if ("roadmap" in fields) {
      out +=
        "roadmap 按业务分部逐一列出占总收入≥15%或贡献核心增量的全部主线产品，聚焦已确认的在售代与下一代路线图、核心性能/能效/成本对标及对未来1—3年份额、平均售价（ASP）与毛利率的实际传导。未公开或非必要的次要缺失项直接省略，不要在每一格重复写“未核实下一代商业化日期/缺少独立TCO横测”（真正影响主逻辑的重大缺口统一归入附录待确认事项）；无产品迭代属性的纯金融/公用事业标的返回 []。";
    }
    if ("comparison" in fields) {
      out +=
        "comparison 按实际产品竞争分组对比核心对手及客户自研方案的同期分部经营或产品实测证据；第3列「竞争格局与份额/定价影响」必须给出直接、有判断力的竞争结论（明确谁在何种场景占优、对本公司定价权/份额/毛利率的实质压力或护城河），严禁把第3列写成“样本不同/单次测试不能代表/缺少横测因此无法判断”式的纯免责声明；存储制造商须区分普通DRAM与HBM口径。";
    }
    if ("findings" in fields) {
      out +=
        "findings 对 topic_sources 的每个标题原样填一行，没有分配则返回 []。证据列必须引用该标题对应的网页编号。四个内容列将按顺序连贯渲染为专题小节正文：须保持逻辑衔接，第5列写成面向读者的清晰收束结论与业务影响，勿写成生硬的内部建模指令。其余正文不重复专题。";
    }
    return out;
  },
};
