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
  description: "估值方法选择与论证依据（综合券商方法评估与同业行业惯例）",
  maxChars: 600,
};

export const INDUSTRY_FIELDS: Readonly<Record<string, FieldSpec>> = {
  industry: {
    kind: "prose",
    name: "industry",
    description:
      "分细分市场估算未来3—5年行业空间、增速、周期与渗透率，必须以公开权威来源或可溯源底数给出绝对货币金额口径的 TAM/SAM/SOM（严禁编造无量纲“2026=100”指数；若缺少细分统计则披露缺口并改用头部客户资本开支总额或历史同口径出货规模作边界），扣除客户自研/替代方案侵蚀，反推公司中期收入目标所需市占率并与历史趋势对照",
    maxChars: 900,
  },
  competition: {
    kind: "prose",
    name: "competition",
    description:
      "覆盖占总收入≥15%或贡献核心利润/增量的全部主要业务分部（严禁只分析单一热点业务而遗漏传统/基本盘核心业务），对比本公司各主线与主要对手及客户自研方案的在售代及未来1—2代产品路线图、技术架构/制程节点、上市与量产节奏，按相同负载比较实测性能、能效、总拥有成本(TCO)与生态迁移成本，综合评估护城河及定价权（估值选法理由单列于 method_rationale 与 method_benchmark，勿混入本段）",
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
  method_benchmark: {
    kind: "table",
    name: "method_benchmark",
    columns: [
      "参考维度/机构",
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
    "核查全部核心业务线（≥15%收入或主要增长引擎）未来1—2代产品路线图、制程/架构、第三方实测性能能效TCO与竞品同代对比，以及绝对货币金额口径的TAM/SAM/SOM与按季供应链瓶颈",
    "检索3—6家署名券商估值方法、3/5/10年历史估值分位、分组同业（核实异常远期倍数并对齐增速/毛利率/ROIC/现金流率）及多业务SOTP交叉估值范式",
  ],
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
    if ("roadmap" in fields) {
      out +=
        "roadmap 按业务分部逐一列出占总收入≥15%或贡献核心增量的所有产品线（如半导体公司的服务器CPU、客户端CPU、AI加速器、网络/嵌入式等；医药公司的核心在研管线；车企/消费电子的下一代主力车型/机型），写明在售代与下一代架构/制程/量产时间、与主要对手同代产品的性能/能效/TCO实测或规格对比（标注公司披露/技术日/权威第三方评测来源），以及对未来1—3年份额、ASP与毛利率的传导机制；无产品迭代属性的纯金融/公用事业标的才返回 []。";
    }
    if ("findings" in fields) {
      out +=
        "findings 对 topic_sources 的每个标题原样填一行，没有分配则返回 []。证据列必须引用该标题对应的网页编号。用同口径数据检验问题，解释影响的方向与机制。证据不足时写明已查到什么、还缺什么、暂不能得出的结论。其余正文不重复专题。";
    }
    if ("balance" in fields) {
      out +=
        "balance 仅列同一口径、同一期间的行业供给和需求增速，存储业区分普通DRAM与HBM位元。第二三列仅填带%数字，第四列写实际或预测、范围与网页引用；尽量覆盖至少两个可比期间以呈现变化趋势；不能匹配返回[]，并在industry解释。";
    }
    if ("method_benchmark" in fields) {
      out +=
        "method_benchmark 用于系统论证估值方法选择与交叉验证，须覆盖三类行（缺券商原文时说明缺口但不得留空分组同业与历史估值行）：" +
        "(1) 各署名券商/研究机构行（尽量覆盖3至6家，标明原报或媒体转述），写明其采用的估值方法（远期PE、远期EV/Sales、EV/EBITDA、PB、SOTP或DCF）、指标年份、倍数与关键假设，并独立评判合理性；" +
        "(2) 分组同业行（按业务属性分组，结合 [peers] 对齐未来两年增速、毛利率、ROIC、现金流率与倍数；若 [peers] 标示某同业远期PE口径存疑，必须核实真实一致预期倍数或说明剔除理由，严禁直接沿用异常值或仅凭2家结构迥异公司的中位数推断溢折价）；" +
        "(3) 历史3/5/10年估值分位行与多业务分部估值（SOTP）/反向DCF/PEG/FCF收益率交叉参考行（多业务或结构转型公司须给出分部估值逻辑区间），写明方法取舍与倍数上修/下修条件。每行必须附带有效引用。";
    }
    if ("competition" in fields) {
      out +=
        `有 method_options 时另给顶层 method（从中选一个键决定后续财务估值引擎）与顶层 method_rationale（非空字符串，限${METHOD_RATIONALE_SPEC.maxChars}字，专门充分论证估值方法选择依据，勿混入 competition 竞争正文）。` +
        "在 method_rationale 中必须引用 [industry:编号] 并从三个层面完成闭环论证：" +
        "(1) 券商方法对比与合理性筛选：归纳主流券商采用的方法与口径，指出哪些合理可采纳、哪些因过于激进/保守或不透明需剔除；" +
        "(2) 分组同业、异常值审计与历史分位对照：结合同业估值特征（[peers]，若存在标红存疑同业须先核查或剔除）、历史3/5/10年估值中枢、SOTP/PEG/EV-EBITDA/FCF收益率说明通用估值范式与倍数调整边界；" +
        "(3) 本公司财务特征与最终取舍：对照盈利阶段、滚动EBIT/GAAP营业利润/净利润正负、资本开支周期、现金流可预测性及共识覆盖度（[consensus]），清晰解释为何选定 method 并逐一说明为何不选其他备选方法。" +
        "特别原则：若企业处于转型扭亏、重资本扩张或盈利剧烈波动期（如滚动净利润/EBIT为负或CapEx剧烈偏离稳态），机械套用历史基期五年DCF易导致估值与市场定价严重脱节；此时应优先评估 forward_pe（远期市盈率）、forward_ev_sales（远期EV/销售额）或同业相对倍数，仅在自由现金流可预测且能合理设定正常化路径时才选用 dcf 或 cycle。程序只支持 method_options 中列出的引擎，均不适用才选 none。";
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
