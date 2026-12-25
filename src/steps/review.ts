/**
 * Vertical slice for the `review` research step (研究主管 · 审查反证与投资判断).
 * Fixes Drift #2: aligns `strategy` cell limit cleanly at <= 60 chars across prompt & validator.
 */

import { z } from "zod";
import type { PlanTopic } from "./plan.js";
import type { FieldSpec, StepSlice } from "./registry.js";

export const STRATEGY_MAX_CELL_CHARS = 60;

export const REVIEW_FIELDS: Readonly<Record<string, FieldSpec>> = {
  risk: {
    kind: "prose",
    name: "risk",
    description:
      "直接分条列出【下行风险（利空证据与证伪阈值）】与【上行催化（利多证据与超预期阈值）】，说明各自的可观察触发条件及估值/仓位调整动作，避免使用“看多的反证/看空的反证”等双重否定表述",
    maxChars: 450,
  },
  gap: {
    kind: "prose",
    name: "gap",
    description:
      "将公开券商的估值方法、核心假设与本报告所选估值方法对齐比较，拆解目标价、共识、现价隐含预期与自主估值的分歧来源（增速、利润率、资本开支、折现率或倍数口径）。没有逐家可核实的研报时说明缺口",
    maxChars: 450,
  },
  brokers: {
    kind: "table",
    name: "brokers",
    columns: [
      "机构及日期",
      "评级与目标价（含币种）",
      "估值方法与核心假设",
      "与自主估值的口径/假设差异",
    ],
    minRows: 0,
    maxRows: 8,
    requireWebCitation: true,
  },
  technicals: {
    kind: "prose",
    name: "technicals",
    description:
      "结合 prices 的已收盘量价与事件，区分短期反弹和中期趋势；标明关键价位的日期依据、确认和失效条件，量能不足时不推断放量",
    maxChars: 450,
  },
  pricing: {
    kind: "prose",
    name: "pricing",
    description:
      "把估值情景与本公司经营条件对应起来：现价要求哪些指标兑现，哪项假设最脆弱，什么变化会令模型失效。若模型不适用，解释替代方法和缺失输入",
    maxChars: 450,
  },
  judgement: {
    kind: "prose",
    name: "judgement",
    description: "逐项回答研究问题，说明置信度与下一次财报怎样改变判断",
    maxChars: 450,
  },
  checkpoints: {
    kind: "table",
    name: "checkpoints",
    columns: ["关键指标", "本期基准及口径", "下期验证条件", "对估值或仓位的影响"],
    minRows: 2,
    maxRows: 8,
    requiredForCitation: true,
  },
  abstract: {
    kind: "prose",
    name: "abstract",
    description:
      "首句用结论式短标题（≤34字）同时概括基本面核心矛盾与技术面量价状态及当前行动。再写市场可能错在哪、什么条件才买入和下一验证窗口。限150字，程序另列估值与下行空间",
    maxChars: 150,
  },
  strategy: {
    kind: "table",
    name: "strategy",
    columns: ["情景", "触发条件与技术/基本面依据", "仓位动作", "失效或退出条件"],
    minRows: 3,
    maxRows: 5,
    maxCellChars: STRATEGY_MAX_CELL_CHARS,
    requiredForCitation: true,
  },
  calendar: {
    kind: "table",
    name: "calendar",
    columns: ["未来季度", "催化剂与时间依据", "确认与证伪信号", "影响的模型变量与动作"],
    minRows: 4,
    maxRows: 4,
  },
};

export const reviewStep: StepSlice = {
  key: "review",
  focus: [
    "核查最可能推翻增长假设的反证",
    "查找最新财报后4至6家不同署名券商的评级、日期、目标价、估值方法与核心假设",
  ],
  fields: REVIEW_FIELDS,

  buildSchema(fieldKeys) {
    const shape: Record<string, z.ZodType> = {};
    for (const k of fieldKeys) {
      const spec = REVIEW_FIELDS[k];
      if (!spec) continue;
      shape[k] = spec.kind === "prose" ? z.string() : z.array(z.array(z.string()));
    }
    return z.strictObject(shape);
  },

  formatInstructions(fields, _method, prompts) {
    let out =
      "同财年同币种才比较市场与自主预测，说明盈利口径差异、分歧驱动和验证时间，不能用跨周期EPS比较单年共识。摘要直接写本公司的关键分歧、判断和行动条件。信号冲突时说明哪个具体指标会改变动作。" +
      "只用 [valuation] 中所选方法的程序结果作估值，未算出时不补价。pricing 说明选法与机构或同业实践的关键差异、现价隐含预期及失效条件，不另列其他方法的估值；若 [valuation] 基准值与现价或一致目标价偏离超过40%，须在 pricing 与 gap 中明确拆解偏离来源（方法论与预测年份差异、资产负债/短期投资/少数股东权益口径差异，或真实定价分歧），并在 strategy 中审慎设定可执行的分批建仓与风控条件，避免把单一敏感假设下的极端折价机械照搬为唯一长期买点。勿把敏感性当预测。币种或日期不可比时不算折价。brokers 须尽量列出 3 至 6 家不同署名券商或独立机构（每家须有逐家网页出处，不将平均目标价拆成个例），第3列写其明确估值方法与核心假设（未披露方法则注明未披露），第4列直接与本报告所选估值方法及关键假设（如增速、利润率、资本开支、折现率或倍数期间）逐项对齐对比；并在 gap 中综合拆解方法与假设差异如何导致目标价分歧。";
    if ("calendar" in fields) {
      out +=
        "calendar 恰好四行，首列依次为 Q+1、Q+2、Q+3、Q+4。其余列写未来四个季度各自的验证窗口（注明对应公历时间），区分公告日期和推测，不确定时用相对季度。";
    }
    if ("strategy" in fields) {
      out += prompts["step.review.strategy"] ?? "";
    }
    if ("checkpoints" in fields) {
      out +=
        "checkpoints 至少列两项不同的复核指标。第一列须逐行原样覆盖 materials.plan.topics 中所有 metric，引用放在其他列。把各专题的反证或缺口落实为具体复核条件，缺少可比数时写明要补查的披露和判断方向。";
    }
    return out;
  },

  validateField(field, _rawValues, parsedValue, ctx, _allowed, _result, helpers) {
    const rows = parsedValue as string[][];

    if (field === "brokers") {
      for (let idx = 0; idx < rows.length; idx++) {
        const citations = helpers.extractCitations(rows[idx]!.join(" "));
        if (!citations.some((c) => c in ctx.refs)) {
          throw helpers.outputError(`第${idx + 1}行须引用该机构的网页依据`);
        }
      }
      return rows;
    }

    if (field === "calendar") {
      const col0 = rows.map((r) => r[0]);
      if (
        col0.length !== 4 ||
        col0[0] !== "Q+1" ||
        col0[1] !== "Q+2" ||
        col0[2] !== "Q+3" ||
        col0[3] !== "Q+4"
      ) {
        throw helpers.outputError("首列须依次为Q+1至Q+4");
      }
      return rows;
    }

    if (field === "checkpoints") {
      const plan = ctx.data.plan as { topics?: PlanTopic[] } | undefined;
      const required = new Set((plan?.topics ?? []).map((t) => t.metric));
      const metrics = new Set(rows.map((r) => r[0]));
      if (metrics.size !== rows.length || ![...required].every((m) => metrics.has(m))) {
        throw helpers.outputError("第一列须原样覆盖所有专题指标且不重复");
      }
      return rows;
    }

    return parsedValue;
  },
};
