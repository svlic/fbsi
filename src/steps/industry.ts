/**
 * Vertical slice for the `industry` research step (公司与行业分析师 · 评估行业供需与估值方法).
 * Focused strictly on industry TAM/SAM/SOM, supply/demand & capacity bottlenecks,
 * peer valuation auditing, historical valuation percentiles, and valuation method selection.
 * Product roadmaps & third-party benchmarks live in `src/steps/product.ts`.
 */

import { z } from "zod";
import { FINDINGS_COLUMNS } from "./business.js";
import type { FieldSpec, ProseFieldSpec, StepSlice } from "./registry.js";

const PERCENT_RE = /^[+-]?\d{1,4}(?:\.\d+)?%$/;

export const METHOD_RATIONALE_SPEC: ProseFieldSpec = {
  kind: "prose",
  name: "method_rationale",
  description: "估值方法选择与论证依据（综合行业同业范式、历史估值分位与公司盈利阶段）",
  maxChars: 600,
};

export const INDUSTRY_FIELDS: Readonly<Record<string, FieldSpec>> = {
  industry: {
    kind: "prose",
    name: "industry",
    description:
      "分细分市场估算未来3—5年行业空间、增速与周期位置，以公开权威来源或可溯源底数给出绝对货币金额口径的潜在总市场规模（TAM）/可服务市场规模（SAM）/可获取市场规模（SOM）（严禁编造无量纲“2026=100”指数），扣除客户自研/替代侵蚀，反推公司中期收入目标所需市占率并与历史趋势对照。直接给出估算逻辑与方向性结论，严禁在段末堆砌“并非第三方统计/不能视为精确份额/缺少底数不重复加总/不能相减故不列对照”等防御性废话（具体产品实测交由 product，选法理由单列于 method_rationale）",
    maxChars: 900,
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
    columns: ["投产或认证窗口", "厂商与项目", "有效供给及需求对照", "供需格局与量价方向判断"],
    minRows: 0,
    maxRows: 8,
  },
  method_benchmark: {
    kind: "table",
    name: "method_benchmark",
    columns: [
      "参考维度/同业分组",
      "采用方法与指标口径",
      "适用前提与合理性评估",
      "对本标的的借鉴或取舍",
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
};

export const industryStep: StepSlice = {
  key: "industry",
  focus: [
    "核查各细分市场绝对货币金额口径的3—5年 TAM/SAM/SOM、行业供需增速与按季供应链产能瓶颈（晶圆、封装、HBM、基板、电力及液冷）",
    "核查分组同业估值特征（重点核实 peers 中标示口径存疑的异常远期倍数）、3/5/10年历史估值分位、行业主流估值范式与多业务SOTP交叉参考",
  ],
  followUpRule:
    "仅当 peers 中标示口径存疑的同业远期倍数尚未核实、缺少 3/5 年历史估值分位，或缺少公开可查的权威行业规模/产能数据时，才在末尾输出 FOLLOW_UP: 具体检索问题（每次最多一项）。",
  fields: INDUSTRY_FIELDS,

  buildSchema(fieldKeys, options) {
    const shape: Record<string, z.ZodType> = {};
    for (const k of fieldKeys) {
      const spec = INDUSTRY_FIELDS[k];
      if (!spec) continue;
      shape[k] = spec.kind === "prose" ? z.string() : z.array(z.array(z.string()));
    }
    if (fieldKeys.includes("industry") && options?.methodOptions?.length) {
      shape.method = z.enum(options.methodOptions as [string, ...string[]]);
      shape.method_rationale = z.string();
    }
    return z.strictObject(shape);
  },

  formatInstructions(fields) {
    let out = "";
    if ("findings" in fields) {
      out +=
        "findings 对 topic_sources 的每个标题原样填一行，没有分配则返回 []。证据列必须引用该标题对应的网页编号。四个内容列将按顺序连贯渲染为专题小节正文：须保持逻辑衔接，第5列写成面向读者的清晰结论与业务影响，勿写成生硬的内部建模指令。其余正文不重复专题。";
    }
    if ("balance" in fields) {
      out +=
        "balance 仅列同一口径、同一期间的行业供给和需求增速，存储业区分普通DRAM与HBM位元。第二三列仅填带%数字，第四列写实际或预测、范围与网页引用；尽量覆盖至少两个可比期间；无法匹配时直接返回 []，无需在正文刻意解释“为何不列该表”。";
    }
    if ("capacity" in fields) {
      out +=
        "capacity 第4列「供需格局与量价方向判断」须给出有建设性的方向判断（如供给偏紧还是趋松、对定价权与放量节奏的实际利好/约束、关键卡点何时缓解），严禁写成“缺少某数据不能推算/不按满负荷折算/避免重复计算/不外推”等纯防御性免责句。";
    }
    if ("method_benchmark" in fields) {
      out +=
        "method_benchmark 用于系统论证估值方法选择与同业/历史锚点，须覆盖三类行（署名券商逐家目标价明细由 review 节点集中汇总，本表聚焦方法范式而非重复罗列券商评级）：" +
        "(1) 行业主流估值范式行（对比远期PE、远期EV/Sales、EV/EBITDA、PB、SOTP或DCF在该行业的适用边界与常见误区）；" +
        "(2) 分组同业行（按业务属性分组，结合 [peers] 对齐未来两年增速、毛利率、ROIC、现金流率与倍数；若 [peers] 标示某同业远期PE口径存疑，必须核实真实一致预期倍数或说明剔除理由，严禁直接沿用异常值或仅凭2家结构迥异公司的中位数推断溢折价）；" +
        "(3) 历史3/5/10年估值分位行与多业务分部估值（SOTP）/反向DCF/PEG/FCF收益率交叉参考行（多业务或结构转型公司须给出分部估值逻辑区间），写明方法取舍与倍数上修/下修条件。每行必须附带有效引用。";
    }
    if ("industry" in fields) {
      out +=
        `有 method_options 时另给顶层 method（从中选一个键决定后续财务估值引擎）与顶层 method_rationale（非空字符串，限${METHOD_RATIONALE_SPEC.maxChars}字，专门充分论证估值方法选择依据，勿混入 industry 供需正文）。` +
        "在 method_rationale 中必须引用 [industry:编号] 并从三个层面完成闭环论证：" +
        "(1) 行业主流估值方法与合理性筛选：归纳该行业常见估值方法与口径，指出哪些合理可采纳、哪些因周期失真或资本开支扭曲需剔除；" +
        "(2) 分组同业、异常值审计与历史分位对照：结合同业估值特征（[peers]，若存在标示口径存疑的同业须先核查或剔除）、历史3/5/10年估值中枢、SOTP/PEG/EV-EBITDA/FCF收益率说明估值范式与倍数调整边界；" +
        "(3) 本公司财务特征与最终取舍：优先对照最新单季与滚动四季（TTM）盈利拐点（参考 materials.financials.latest_snapshot，避免仅凭陈旧年报亏损否定当期盈利趋势）、滚动EBIT/GAAP营业利润/净利润正负、资本开支周期、现金流可预测性及共识覆盖度（[consensus]），清晰解释为何选定 method 并逐一说明为何不选其他备选方法。" +
        "特别原则：若企业处于转型扭亏、重资本扩张或盈利剧烈波动期（如滚动四季净利润/EBIT仍为负或CapEx剧烈偏离稳态），机械套用历史基期五年DCF易导致估值与市场定价严重脱节；此时应优先评估 forward_pe（远期市盈率）、forward_ev_sales（远期EV/销售额）或同业相对倍数，仅在自由现金流可预测且能合理设定正常化路径时才选用 dcf 或 cycle。程序只支持 method_options 中列出的引擎，均不适用才选 none。";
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

    if (field === "industry" && "financials" in ctx.data) {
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
