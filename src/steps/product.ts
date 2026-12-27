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
      "覆盖占总收入≥15%或贡献核心利润/增量的全部主要产品线（严禁只分析单一热点业务而遗漏传统基本盘），评估各主线在售代与未来1—2代路线图、技术架构/制程/管线节奏，结合同负载第三方实测性能、能效、总拥有成本(TCO)与生态迁移成本，判断产品护城河、定价权与份额演进方向",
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
    columns: ["可比公司或产品", "同期经营或产品证据", "可比边界和竞争影响"],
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
    "核查占总收入≥15%或核心增量的全部产品线在售代与未来1—2代路线图、架构/制程节点、平台导入与量产窗口",
    "核查公司技术日及权威第三方同负载实测性能、能效、总拥有成本(TCO)与主要竞品及客户自研方案的同代对比",
  ],
  followUpRule:
    "仅当占总收入≥15%的核心产品线缺少下一代规格/量产节奏，或缺少权威第三方同负载竞品性能/能效/TCO实测对比时，才在末尾输出 FOLLOW_UP: 具体检索问题（每次最多一项）。",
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
        "roadmap 按业务分部逐一列出占总收入≥15%或贡献核心增量的全部主线产品（如半导体的服务器CPU、客户端CPU、AI加速器、代工节点；医药核心在研管线；车企/消费电子主力车型或机型），写明在售代与下一代架构/制程/量产窗口、与主要对手及客户自研方案同代的性能/能效/TCO实测或规格对比（正文自然注明来源，不使用方括号来源标签），以及对未来1—3年份额、ASP与毛利率的传导；无产品迭代属性的纯金融/公用事业标的返回 [] 并在 product 说明平台与服务壁垒。";
    }
    if ("comparison" in fields) {
      out +=
        "comparison 按实际产品竞争分组对比核心对手及客户自研方案的同期分部收入、出货/份额、产品实测差异与可比边界；存储制造商须区分普通DRAM与HBM口径，不混用集团整体口径。";
    }
    if ("findings" in fields) {
      out +=
        "findings 对 topic_sources 的每个标题原样填一行，没有分配则返回 []。证据列必须引用该标题对应的网页编号。用同口径数据检验问题，解释影响的方向与机制。证据不足时写明已查到什么、还缺什么、暂不能得出的结论。其余正文不重复专题。";
    }
    return out;
  },
};
