/**
 * Vertical slice for the `quality` research step (财务估值分析师 · 评估财务质量与预测假设).
 */

import { z } from "zod";
import {
  type ConsensusSnapshot,
  CycleAssumptionsSchema,
  DCFAssumptionsSchema,
  type Filing,
  type FinancialRow,
  type FinancialSnapshot,
  ForwardMultipleAssumptionsSchema,
  type MarketPrices,
  type PeersSnapshot,
  type ProfileSnapshot,
} from "../shared/contracts.js";
import { FINDINGS_COLUMNS } from "./business.js";
import type { FieldSpec, ProseFieldSpec, StepSlice, StepValidationHelpers } from "./registry.js";

const BASIS_SPEC: ProseFieldSpec = {
  kind: "prose",
  name: "basis",
  description: "依据",
  maxChars: Number.POSITIVE_INFINITY,
};

const FORWARD_BASIS_SPEC: ProseFieldSpec = {
  kind: "prose",
  name: "basis",
  description: "远期倍数定价依据",
  maxChars: 1200,
};

export const QUALITY_FIELDS: Readonly<Record<string, FieldSpec>> = {
  quality: {
    kind: "prose",
    name: "quality",
    description:
      "优先以最新 10-Q 单季与滚动四季（TTM）原表为主基准（参考 materials.financials.latest_snapshot，年报仅作历史趋势参照），逐项核对GAAP与非GAAP核心调节项（股权激励SBC、并购摊销、客户权证冲减、分部与集团未分摊费用）；仅当数据商EBIT与GAAP营业利润存在可查明原因的重大偏差时简述原因（勿写“数据商未提供调节桥”等无效说明）；并列最新单季与滚动四季（TTM）/累计持续经营自由现金流（FCF）、扣SBC后所有者自由现金流（Owner FCF = OCF − CapEx − SBC）及利润转化率；基于最新季报资产负债表与TTM流量按DSO/DIO/DPO分解营运资本变动，列示采购承诺、租赁与担保到期覆盖能力；基于最新季报净资产/总资产与TTM盈利完成ROE杜邦与ROIC/增量ROIC检验——若短期应付或现金波动扭曲增量ROIC，须进一步剔除短期营运资本扰动或估算稳态项目资本回报区间以给出建设性结论，并以最新季报期末股本确立唯一基准稀释股本桥",
    maxChars: 900,
  },
  reconciliation: {
    kind: "table",
    name: "reconciliation",
    columns: [
      "口径/桥接项目",
      "GAAP或基期基准",
      "逐项调整或增量拆解（含公式/假设）",
      "非GAAP或目标期口径及影响",
    ],
    minRows: 0,
    maxRows: 8,
  },
  drivers: {
    kind: "table",
    name: "drivers",
    columns: ["指标及单位", "本期与可比期", "变化原因及持续性"],
    minRows: 0,
    maxRows: 8,
  },
  cycles: {
    kind: "table",
    name: "cycles",
    columns: ["周期与期间", "售价、库存与扩产拐点", "毛利率、EPS与现金流", "股价领先期与估值教训"],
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
  forecast: {
    kind: "prose",
    name: "forecast",
    description:
      "以最新单季年化/滚动四季（TTM）规模与趋势为起点（年报仅作历史对照），构建分业务新增收入桥（凡占最新单季/TTM收入≥15%或核心增量分部的增速与毛利率假设须显式锚定 product.roadmap 中的产品代际周期与竞品对比结论，并对主要增量业务做“出货量×扣激励净单价”单位经济性校验，受订单与供给双重约束）与3—5年三表联动预测（并列GAAP、Non-GAAP与扣SBC所有者FCF；FCF须从GAAP净利出发加回非现金项再扣营运资本与CapEx，严禁在Non-GAAP净利上重复加回SBC/摊销；全篇统一采用基于最新季报的基准稀释股本）；多业务公司附分部估值（SOTP）区间交叉验证，用自然叙述区分最新季报/TTM实际值、基准预测与现价反推值",
    maxChars: 900,
  },
};

function formatZodIssues(err: z.ZodError): string {
  const details = err.issues
    .slice(0, 4)
    .map((issue) => `${JSON.stringify(issue.path)} ${issue.message}`)
    .join("；");
  return `assumptions 格式错误：${details}`;
}

function stripUnsetKeys<T extends Record<string, unknown>>(
  raw: unknown,
  parsed: T,
): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...parsed };
  }
  const rawObj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (key in rawObj) {
      if (
        val !== null &&
        typeof val === "object" &&
        !Array.isArray(val) &&
        rawObj[key] !== null &&
        typeof rawObj[key] === "object" &&
        !Array.isArray(rawObj[key])
      ) {
        out[key] = stripUnsetKeys(rawObj[key], val as Record<string, unknown>);
      } else {
        out[key] = val;
      }
    }
  }
  return out;
}

function validateFilings(
  filings: readonly Filing[],
  fin: FinancialSnapshot,
  sources: ReadonlySet<string>,
  helpers: StepValidationHelpers,
): FinancialRow[] {
  const row = fin.rows[fin.rows.length - 1];
  for (const filing of filings) {
    if (!sources.has(filing.source) || !row || filing.year <= row.year) {
      throw helpers.outputError("须引用年报后的单季报表网页编号");
    }
  }
  try {
    return helpers.valuation.disclosed(fin.quarters ?? [], filings);
  } catch (err) {
    throw helpers.outputError(err instanceof Error ? err.message : String(err));
  }
}

export const qualityStep: StepSlice = {
  key: "quality",
  focus: [
    "核对GAAP与非GAAP调节、EBIT与GAAP营业利润差额、单季与累计现金流/账龄、ROIC/资本配置与股本桥",
    "构建分业务新增收入桥与3—5年三表联动预测，用费用绝对预算检验利润率假设并校准估值参数",
  ],
  followUpRule:
    "仅当最新 10-Q/10-K 的 GAAP 与非 GAAP 调节表、采购承诺/租赁/担保逐年到期分布，或关键股本稀释桥仍存在公开可查缺口时，才在末尾输出 FOLLOW_UP: 具体检索问题（每次最多一项）。",
  fields: QUALITY_FIELDS,

  buildSchema(fieldKeys, options) {
    const shape: Record<string, z.ZodType> = {};
    for (const k of fieldKeys) {
      const spec = QUALITY_FIELDS[k];
      if (!spec) continue;
      shape[k] = spec.kind === "prose" ? z.string() : z.array(z.array(z.string()));
    }
    if (fieldKeys.includes("forecast")) {
      const planned = options?.method;
      if (planned && planned !== "none") {
        shape.method = z.enum([planned, "none"]);
      } else {
        shape.method = z.literal("none");
      }
      if (planned === "dcf") {
        shape.assumptions = DCFAssumptionsSchema.nullable();
      } else if (planned === "cycle") {
        shape.assumptions = CycleAssumptionsSchema.nullable();
      } else if (planned === "forward_pe" || planned === "forward_ev_sales") {
        shape.assumptions = ForwardMultipleAssumptionsSchema.nullable();
      }
    }
    return z.strictObject(shape);
  },

  formatInstructions(fields, method) {
    let out = "";
    if ("reconciliation" in fields) {
      out +=
        "reconciliation 须逐项列出可核实的调节与桥接行（最多8行）：(1) 数据商EBIT与GAAP营业利润差异（如有）；(2) GAAP到非GAAP毛利、营业费用、净利润与EPS调节（拆出SBC、收购摊销、客户权证冲减、分部与集团未分摊费用），并列扣SBC后所有者自由现金流（Owner FCF = OCF − CapEx − SBC）；(3) 唯一基准稀释股本桥（期末股数 + 预计SBC/权证稀释 − 回购 = 预测基准股本，全篇统一引用）；(4) 基年到目标年分业务收入桥（附单位经济性量价校验与产品路线图锚点）及采购承诺/租赁逐年到期与OCF覆盖测试。每行注明口径与引用；无差异项可省略。";
    }
    if ("findings" in fields) {
      out +=
        "findings 对 topic_sources 的每个标题原样填一行，没有分配则返回 []。证据列必须引用该标题对应的网页编号。四个内容列将按顺序连贯渲染为专题小节正文：须保持逻辑衔接，第5列写成面向读者的清晰收束结论与财务影响，勿写成生硬的内部建模指令。其余正文不重复专题。";
    }
    if ("cycles" in fields) {
      if (method === "cycle") {
        out +=
          "cycles 对周期企业按前两轮完整周期和本轮各一行，缺数据须写明缺口和能验证的范围，不能把孤立年报当完整周期。非周期企业返回[]。";
      } else {
        out += "未采用周期折现模型，cycles 返回[]。";
      }
    }
    if ("forecast" in fields) {
      out +=
        "核验 valuation_method 与业务证据是否吻合，在 forecast 说明适用依据与失效条件。若证据推翻选法，返回顶层 method 为 none 并说明原因，不改套其他模型。";
      if (method === "forward_pe" || method === "forward_ev_sales") {
        const isPe = method === "forward_pe";
        out +=
          `仅当 method 为 ${method} 时另给 assumptions 对象：` +
          `metric_year(目标前瞻财年整数，如 2027，优先对齐 consensus.estimates 与券商主流预测年份)、` +
          `forward_metric(基准${isPe ? "远期每股盈利 EPS（财报币种/股）" : "远期收入（百万财报币种）"}，须由分业务收入桥、费用预算、税率与统一基准稀释股本逐项推导并与 consensus 独立核对)、` +
          `multiple(基准目标${isPe ? "远期市盈率" : "远期 EV/销售额"}倍数，须参考剔除异常值后的分组同业 peers 远期倍数、历史估值分位及 industry.method_benchmark 中的合理券商倍数，结合盈利增速/利润率/ROIC/现金流率给出合理溢折价，不可直接沿用存疑异常值或仅凭2家同业中位数定价)、` +
          `bear_multiple 与 bull_multiple(悲观/乐观目标倍数，严格满足 bear_multiple < multiple < bull_multiple)、` +
          `可选 bear_metric 与 bull_metric(悲观/乐观${isPe ? "EPS" : "收入"}，满足 bear_metric <= forward_metric <= bull_metric)、` +
          `可选 discount_years(若锚定 2 年及以上远期如 2028/2030，填需折回现值的年数 0~5，否则 0 或 null)、` +
          `可选 discount_rate(折现率 0.05~0.25，默认 0.10)、` +
          `可选 diluted_shares(目标财年基准稀释股数，单位百万股；若与最新财报期末股数不同，务必填入以确保全文股本与估值引擎完全统一)、` +
          `basis(≤1200字，引用 [quality:n]/[industry:n]/[peers]/[consensus]，精炼引用串，清晰列示分业务产品路线图锚点与量价假设、毛利率/费用率(含研发与SG&A预算检验)/税率/唯一基准稀释股本/GAAP与扣SBC所有者FCF及多业务SOTP校准依据)。`;
      } else if (method === "dcf") {
        out +=
          "仅当 method 为 dcf 时另给 assumptions 对象，必填小数比例 growth(年收入增速 -0.3~0.5), wacc(0.07~0.25), terminal_growth(0~0.04), tax_rate(0~0.5)。" +
          "若企业基期或最新滚动四季(TTM)处于高资本开支扩张期（如 CapEx/收入 >25% 或高于 EBITDA 率）、利润率偏离稳态、折旧摊销率处于周期高位或单年 ΔNWC 剧烈波动，必须按需提供正常化目标参数：" +
          "target_ebitda_margin(第5年正常化 EBITDA 率 0.05~0.95)、target_capex_pct(第5年正常化 CapEx/收入 0~0.6)、target_da_pct(第5年正常化折旧摊销率 0~0.5)、target_nwc_pct(第5年正常化 ΔNWC/收入 -0.1~0.2)，程序将从基期线性过渡至第5年。" +
          "务必结合现价、市场一致预期与 industry.method_benchmark 校验所设参数是否因基期陈旧、未正常化折旧/营运资本或忽略现金/短期投资而导致估值与市场价严重背离，并在 forecast 中说明依据。" +
          "若 financials.quarters 中年报后的最新单季仅有收入而缺现金流/资产负债字段，可提供可选 filings 数组从公司同一份 10-Q/季报原表补齐：每项含 year(照抄季度日期)、source(季报网页引用如 [quality:2])、单季 revenue、gross_profit、ebit、da、capex(正支出)、delta_nwc(增加为正)、期末 cash(含短期投资)、debt、shares(百万普通股)，使 DCF 锚定最新季度 TTM；无法核实完整原表则省略 filings。仅是分析假设。";
      } else if (method === "cycle") {
        out += `仅当 method 为 cycle 时另给 assumptions 对象：wacc(0.07~0.25), terminal_growth(0~0.04), tax_rate(0~0.5), cycle。仅用财报币种百万金额、小数比例、纯数字。cycle 为以下对象，[]表示基年之后连续五个财年的五个数：
products 为产品对象数组，含 name、share(基年收入份额，互斥合计1)、volume[](销量同比)、asp[](浮动售价同比)、locked[](沿用上年价格的销量占比，锁量不算)、cost[](单位现金成本同比)。存储分普通DRAM、HBM、NAND等；无拆分依据则合并并说明。
其余键为 cash_cost(基年不含折旧的生产成本/收入，0~1)、opex[](不含折旧的期间费用金额)、maintenance[](维持投入)、expansion[](扩产投入)、lag(扩产到转固整数年0~4)、life(折旧整数年2~30)、nwc(增量营运资金/增量收入，0~1)、reserve(最近期现金中未计入债务的受限或可返还金额)、buyback[](剩余净回购预算，不确定填0)、downside与upside(下行及上行相对每年基准浮动售价的冲击幅度，均为0到1之间正数)、basis(逐组解释依据并引用编号，区别披露和测试参数)、outlook。无可靠建模基础时cycle填null，forecast说明缺口，不编造。
outlook 含 base、bear、bull、dividend(每股年现金股息，未知按0并注明)、hurdle(一年价格回报要求)、discount(现值安全边际)。三情景各含 margin(正常年营业利润率，下行<基准<上行)、roic(新增资本税后回报率，高于永续增速)，用历史完整周期和新增产能回报校准，解释末年收入能否持续。bear、bull 各另含 volume_change[]、cost_change[]、capex_change[]，为各年相对基准的销量、单位现金成本、资本开支偏移，非同比。按供需反转与扩产刚性设定，不按目标价倒推。
首年仍填全年路径。用 financials.quarters 已实现数与下一季指引倒算余季所需收入及利润率，forecast 解释能否兑现。程序扣除已实现现金流、按剩余季度比例缩放首年冲击。
若年报后 quarters 有收入但缺其他估值字段，只能用公司同一季报补齐，填 cycle.filings 数组。每项含 year(照抄季度日期)、source(季报网页引用如 [quality:2])、单季 revenue、gross_profit、ebit、da、capex(正支出)、delta_nwc(增加为正)、期末 cash、debt、shares(百万普通股)。不得用累计数或预测补缺，不能核实则留空数组。
若有同口径下季公司指引且已披露毛利完整，填 cycle.guidance 对象：revenue、gross_margin(均用指引中点)、source(网页编号如 [quality:2])。否则填 null，说明缺口，不混用调整后毛利率。`;
      }
    }
    return out;
  },

  validateField(field, rawValues, parsedValue, ctx, allowed, result, helpers) {
    if (field === "cycles") {
      const rows = parsedValue as string[][];
      if (helpers.methodFor(ctx.data) === "cycle" && new Set(rows.map((r) => r[0])).size < 3) {
        throw helpers.outputError("分别列前两轮及本轮，缺口须说明");
      }
      return rows;
    }

    if (field !== "forecast") return parsedValue;

    const planned = helpers.methodFor(ctx.data);
    const selected = rawValues.method === undefined ? planned : rawValues.method;
    if (selected !== planned && selected !== "none") {
      throw helpers.outputError(`method 只允许 ${planned} 或 none`);
    }

    let assumptions: Record<string, unknown> | null = null;
    if (selected === "forward_pe" || selected === "forward_ev_sales") {
      const parsedRes = ForwardMultipleAssumptionsSchema.safeParse(rawValues.assumptions);
      if (!parsedRes.success) {
        throw helpers.outputError(formatZodIssues(parsedRes.error), undefined, true);
      }
      const parsed = parsedRes.data;
      assumptions = stripUnsetKeys(rawValues.assumptions, parsed as Record<string, unknown>);
      assumptions.basis = helpers.validateProse("basis", FORWARD_BASIS_SPEC, parsed.basis, allowed);

      const fwdInputs = helpers.valuation.forwardRelativeInputs(
        (ctx.data.profile ?? {}) as Partial<ProfileSnapshot>,
        ctx.data.financials as FinancialSnapshot,
        (ctx.data.prices ?? {}) as Partial<MarketPrices>,
        (ctx.data.consensus ?? {}) as Partial<ConsensusSnapshot>,
        (ctx.data.peers ?? {}) as Partial<PeersSnapshot>,
      );
      const priceVal =
        typeof (ctx.data.prices as { price?: unknown } | undefined)?.price === "number"
          ? (ctx.data.prices as { price: number }).price
          : null;
      const check = helpers.valuation.computeForwardMultiple(
        selected,
        fwdInputs,
        assumptions,
        priceVal,
      );
      if (!check.ok) {
        throw helpers.outputError(check.warning);
      }
    } else if (selected === "dcf") {
      const parsedRes = DCFAssumptionsSchema.safeParse(rawValues.assumptions);
      if (!parsedRes.success) {
        throw helpers.outputError(formatZodIssues(parsedRes.error), undefined, true);
      }
      const parsed = parsedRes.data;
      assumptions = stripUnsetKeys(rawValues.assumptions, parsed as Record<string, unknown>);
      if (parsed.filings.length > 0) {
        const fin = ctx.data.financials as FinancialSnapshot;
        const sources = new Set(Object.keys(ctx.refs).map((k) => `[${k}]`));
        validateFilings(parsed.filings, fin, sources, helpers);
      }
    } else if (selected === "cycle") {
      const parsedRes = CycleAssumptionsSchema.safeParse(rawValues.assumptions);
      if (!parsedRes.success) {
        throw helpers.outputError(formatZodIssues(parsedRes.error), undefined, true);
      }
      const parsed = parsedRes.data;
      assumptions = stripUnsetKeys(rawValues.assumptions, parsed as Record<string, unknown>);
      const modelCycle = parsed.cycle;
      if (modelCycle) {
        const cycleOut = (assumptions.cycle as Record<string, unknown>) ?? {};
        const basis = helpers.validateProse("basis", BASIS_SPEC, modelCycle.basis, allowed);
        if (basis.length > 1200) {
          throw helpers.outputError("cycle.basis 超过 1200 字上限");
        }
        cycleOut.basis = basis;
        if (!modelCycle.outlook) {
          throw helpers.outputError("缺少 outlook 正常年与情景假设");
        }
        const fin = ctx.data.financials as FinancialSnapshot;
        const row = fin.rows[fin.rows.length - 1]!;
        const sources = new Set(Object.keys(ctx.refs).map((k) => `[${k}]`));
        if (modelCycle.guidance && !sources.has(modelCycle.guidance.source)) {
          throw helpers.outputError("下季指引缺少有效网页编号");
        }
        const quarters = validateFilings(modelCycle.filings, fin, sources, helpers);
        const o = modelCycle.outlook;
        const prices = ctx.data.prices as { date?: string } | undefined;
        try {
          const actual = helpers.valuation.anchor(row, quarters, prices?.date ?? null);
          const cashStart = actual?.cash ?? row.cash ?? 0;
          if (modelCycle.reserve > cashStart) {
            throw new Error("reserve 须为估值起点现金的一部分");
          }
          const scenarios = [
            [o.bear, -modelCycle.downside],
            [o.base, 0],
            [o.bull, modelCycle.upside],
          ] as const;
          for (const [scenario, shock] of scenarios) {
            helpers.valuation.project(row, parsed, modelCycle, null, shock, undefined, {
              actual,
              scenario,
            });
          }
        } catch (err) {
          throw helpers.outputError(err instanceof Error ? err.message : String(err));
        }
        if (Array.isArray(cycleOut.products)) {
          for (const prod of cycleOut.products as Array<{ name: string }>) {
            prod.name = helpers.validateCell(prod.name, new Set(), "产品名称");
          }
        }
        assumptions.cycle = cycleOut;
      }
    }

    result.method = selected;
    result.assumptions = assumptions;
    return parsedValue;
  },
};
