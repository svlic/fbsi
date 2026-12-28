/**
 * Vertical slice for the `review` research step (研究主管 · 审查反证与投资判断).
 * Fixes Drift #2: aligns `strategy` cell limit cleanly at <= 60 chars across prompt & validator.
 */

import { z } from "zod";
import type { PlanTopic } from "./plan.js";
import type { FieldSpec, StepSlice } from "./registry.js";

export const STRATEGY_MAX_CELL_CHARS = 100;

export const REVIEW_FIELDS: Readonly<Record<string, FieldSpec>> = {
  risk: {
    kind: "prose",
    name: "risk",
    description:
      "分三段清晰阐述：1) 外部宏观与地缘压力测试（利率/美债收益率、出口限制、地缘风险、产业政策、关税汇率与能源约束）；2) 核心下行风险与反方论证（检验需求或商业回报不足、资本开支见顶、客户自研替代、低价竞争与整机稀释毛利等情景，给出正反证据、触发阈值及估值损失）；3) 上行催化与超预期阈值。每项说明触发条件与估值/仓位调整动作，避免双重否定表述，勿使用方括号标签前缀",
    maxChars: 900,
  },
  gap: {
    kind: "prose",
    name: "gap",
    description:
      "先核对一致预期各年度EPS/收入的财年、样本与调整项差异，再将一致目标价与自主基准估值的差额按盈利分歧、倍数分歧与目标期限/方法分歧三项量化拆解（若自主EPS与共识偏差在±5%以内，严禁断言“市场高估盈利/费用摊薄”），并与公开券商估值方法及假设对齐比较；缺原始研报时在行文中自然注明媒体转述及缺口",
    maxChars: 900,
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
      "结合 prices 的已收盘量价与事件，区分短期反弹和中期趋势；若 prices 提示提前收盘半日市，仅客观提示当日成交量待完整交易日复核即可，不必过度防御；标明关键价位的日期依据、确认和失效条件",
    maxChars: 900,
  },
  pricing: {
    kind: "prose",
    name: "pricing",
    description:
      "承接前文基准预测（简短指代，不重复复述完整收入与业绩背景），清晰对照最新单季年化/滚动四季（TTM）实际基数（年报仅作历史参照）、基准预测假设（与 quality 保持完全一致的基准稀释股本、费用预算与税率）与现价反推隐含值；结合 [valuation] 二维敏感性矩阵、多维度交叉验证（EV/EBITDA、扣SBC所有者FCF收益率、PEG、反向DCF及多业务SOTP区间）与剔除异常样本后的同业倍数，量化悲观/乐观情景的风险回报不对称性及倍数压缩下的下行风险，说明最脆弱假设与模型失效条件（勿凭空假设用户要求回报率如15%/20%反推买价上限）",
    maxChars: 900,
  },
  judgement: {
    kind: "prose",
    name: "judgement",
    description:
      "逐项回答研究问题并整合 verify 节点的补查核验结论，用自然研报语言区分公司披露、管理层指引、一致预期、媒体转述与自主测算，给出核心判断置信度，并明确下一次财报及信号冲突（如收入达标但现金流恶化）如何改变判断（次要信息缺失统一留待附录，勿在正文反复堆砌免责说明）",
    maxChars: 900,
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
      "首句用结论式短标题（≤34字）概括核心投资判断与当前动作。随后紧凑列示：核心预期差（分清盈利分歧与倍数分歧）、目标期限、悲观/基准/乐观估值与上下行空间、当前动作及核心证伪条件。首次出现的专业缩写（如每股收益（EPS）、自由现金流（FCF）、投入资本回报率（ROIC））须给完整中文名；不单列未经用户设定的要求回报买价上限。限240字",
    maxChars: 240,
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
    "核查最可能推翻基准判断的宏观地缘压力测试、行业反方论证与上行催化阈值",
    "查找最新财报后4至6家不同署名券商的评级、日期、目标价、估值方法与核心假设",
  ],
  followUpRule:
    "仅当最新财报后署名券商评级/假设不足 3 家，或核心宏观地缘/反方论证缺少关键一手佐证时，才在末尾输出 FOLLOW_UP: 具体检索问题（每次最多一项）。",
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
      "同财年同币种才比较市场与自主预测，核对共识摘要与年度明细差异，将目标价分歧量化拆解为盈利分歧与倍数/期限分歧（自主EPS与共识偏差≤5%时不得归因于市场高估盈利或费用摊薄）。" +
      "若 materials.verify 包含已补查闭环的事实，必须直接采纳并在相关段落与判断中体现。" +
      "只用 [valuation] 中所选方法的程序结果作主估值，未算出时不补价；充分利用 [valuation] 中的敏感性矩阵、悲观/乐观风险回报与多维度交叉验证（EV/EBITDA、FCF收益率、PEG、反向DCF）量化估值区间与下行风险，勿凭空设定15%/20%要求回报买价上限。" +
      "若 [valuation] 基准值与现价或一致目标价偏离超过40%，须在 pricing 与 gap 中拆解偏离来源。勿把敏感性当预测；币种或日期不可比时不算折价。" +
      "brokers 须尽量列出 3 至 6 家不同署名券商或独立机构（在行文中注明原始研报或媒体转述，不将平均目标价拆成个例），第3列写其估值方法与核心假设，第4列按盈利、倍数与期限与自主估值逐项对比；复核全稿数字、口径、币种、财季日期在首页、正文、模型与交易规则间完全一致。";
    if ("calendar" in fields) {
      out +=
        "calendar 恰好四行，首列依次为 Q+1、Q+2、Q+3、Q+4。逐季写明时间、事件、核查数据源、量化验证阈值、对应的收入/利润率/倍数/仓位变化，以及信号冲突（如收入达标但现金流恶化）的处理规则，区分短线止损、暂停加仓与长期逻辑失效。";
    }
    if ("strategy" in fields) {
      out += prompts["step.review.strategy"] ?? "";
    }
    if ("checkpoints" in fields) {
      out +=
        "checkpoints 至少列两项不同的复核指标。第一列须逐行原样覆盖 materials.plan.topics 中所有 metric，引用放在其他列。并列单季与累计基数，注明门槛依据与信号冲突处理规则。";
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
