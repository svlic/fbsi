/**
 * Vertical slice for the `verify` research step (核验分析师 · 补查缺口与交叉核验).
 * Runs after upstream research branches + valuation and BEFORE `review`:
 * - Deterministically short-circuits (0 LLM calls) when no verifiable public-disclosure gaps exist.
 * - When material public gaps or unresolved peer data anomalies exist, executes a bounded
 *   verification pass (max_depth = 0, no infinite follow-ups) to close gaps with primary sources
 *   or document clean Chinese disclosure boundaries for `review` and the report appendix.
 */

import { z } from "zod";
import type { FieldSpec, StepSlice } from "./registry.js";

export const VERIFY_FIELDS: Readonly<Record<string, FieldSpec>> = {
  summary: {
    kind: "prose",
    name: "summary",
    description:
      "简明总结本次缺口补查与交叉核验结果：哪些公开披露缺口或同业口径疑点已取得一手证据闭环、哪些经核实确属当前公开披露边界及对下游投资判断的影响",
    maxChars: 600,
    requireCitation: false,
  },
  resolved: {
    kind: "table",
    name: "resolved",
    columns: ["核查事项", "补查结论与关键数据", "对经营或估值判断的影响"],
    minRows: 0,
    maxRows: 6,
  },
  remaining_gaps: {
    kind: "table",
    name: "remaining_gaps",
    columns: ["未闭环缺口（中文描述）", "影响级别", "已检索边界与未披露原因"],
    minRows: 0,
    maxRows: 6,
    requireRowCitation: false,
  },
};

export const verifyStep: StepSlice = {
  key: "verify",
  focus: [
    "针对上游待核实清单中的高优先级公开披露缺口（如 Form 4 内部人交易、租约与采购承诺到期表、历史估值分位或同业异常远期倍数）进行定向一手查证",
    "区分可补齐的公开披露事实与当前确实未公开的披露边界，为终审判断提供清晰核验依据",
  ],
  followUpRule: "",
  fields: VERIFY_FIELDS,

  buildSchema(fieldKeys) {
    const shape: Record<string, z.ZodType> = {};
    for (const k of fieldKeys) {
      const spec = VERIFY_FIELDS[k];
      if (!spec) continue;
      shape[k] = spec.kind === "prose" ? z.string() : z.array(z.array(z.string()));
    }
    return z.strictObject(shape);
  },

  formatInstructions(fields) {
    let out =
      "你的任务是闭环核查 verification_targets 中列出的上游缺口与同业口径异常，而不是重写完整研报。";
    if ("resolved" in fields) {
      out +=
        "resolved 最多6行（0至6行），仅保留按重要性合并后的已闭环事项，必须注明具体数据、日期、口径及 [verify:编号] 引用，并说明对经营预测或估值假设的修正方向；若某项未查到有效一手证据，勿强行填入 resolved，改填入 remaining_gaps。";
    }
    if ("remaining_gaps" in fields) {
      out +=
        "remaining_gaps 最多6行（0至6行），按重要性合并后用清晰凝练的简体中文概括经核查后仍缺公开披露的关键边界（严禁照抄英文搜索关键词串），第2列仅填“高”、“中”或“低”，第3列写明已查来源及为何当前公开市场无法获得该数据；若全部缺口已闭环则返回 []。";
    }
    return out;
  },
};
