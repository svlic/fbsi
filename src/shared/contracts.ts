/**
 * Zod v4 single-source domain schemas and inferred TypeScript types
 * for FBSI (FBSuperintelligence) settings, market data, workflow jobs,
 * valuation engines, reports, and trace bundles.
 */

import { z } from "zod";
import { BOUNDS, DEFAULT_SEARCH_BUDGETS, EXPORT_FORMATS, TABLE_SLOTS } from "./constants.js";

// ---------------------------------------------------------------------------
// Primitive helpers
// ---------------------------------------------------------------------------

const finiteNumber = () => z.number().refine(Number.isFinite, "必须为有限数字");
const rateSchema = finiteNumber().min(0).max(1);
const changeSchema = finiteNumber().gt(-1).max(5);
const amountSchema = finiteNumber().min(0).max(1e10);
const fiveChanges = z.array(changeSchema).length(5);
const fiveRates = z.array(rateSchema).length(5);
const fiveAmounts = z.array(amountSchema).length(5);

const SEARCH_BUDGET_KEYS = new Set<string>(Object.keys(DEFAULT_SEARCH_BUDGETS));

export const ExportFormatSchema = z.enum(EXPORT_FORMATS);

// ---------------------------------------------------------------------------
// Settings, Prompts & Job Query
// ---------------------------------------------------------------------------

export const BudgetValueSchema = z.number().int().min(1).max(8);

const EndpointUrlSchema = z
  .string()
  .nullable()
  .default(null)
  .transform((v) => (v === "" ? null : v))
  .superRefine((v, ctx) => {
    if (v === null) return;
    let parsed: URL;
    try {
      parsed = new URL(v);
    } catch {
      ctx.addIssue({ code: "custom", message: "模型地址必须为有效的 HTTP(S) URL" });
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      ctx.addIssue({ code: "custom", message: "模型地址必须使用 http 或 https 协议" });
      return;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      ctx.addIssue({
        code: "custom",
        message: "模型地址不能包含凭据、查询参数或片段",
      });
    }
  });

export const SearchBudgetsSchema = z
  .record(z.string(), BudgetValueSchema)
  .superRefine((obj, ctx) => {
    const unknown = Object.keys(obj)
      .filter((k) => !SEARCH_BUDGET_KEYS.has(k))
      .sort();
    if (unknown.length > 0) {
      ctx.addIssue({
        code: "custom",
        message: `未知研究节点预算：${unknown.join(", ")}`,
      });
    }
  })
  .transform((obj) => ({
    plan: obj.plan ?? DEFAULT_SEARCH_BUDGETS.plan,
    business: obj.business ?? DEFAULT_SEARCH_BUDGETS.business,
    product: obj.product ?? DEFAULT_SEARCH_BUDGETS.product,
    industry: obj.industry ?? DEFAULT_SEARCH_BUDGETS.industry,
    quality: obj.quality ?? DEFAULT_SEARCH_BUDGETS.quality,
    verify: obj.verify ?? DEFAULT_SEARCH_BUDGETS.verify,
    review: obj.review ?? DEFAULT_SEARCH_BUDGETS.review,
  }));

const SettingsShape = {
  base: EndpointUrlSchema,
  model: z.string().default(""),
  concurrency: z.number().int().min(1).max(6).default(3),
  timeout: z.number().int().min(5).max(600).default(300),
  retries: z.number().int().min(0).max(4).default(1),
  background: z.boolean().default(false),
  max_depth: z.number().int().min(0).max(2).default(1),
  search_budgets: SearchBudgetsSchema.default(() => ({ ...DEFAULT_SEARCH_BUDGETS })),
  include_candles: z.boolean().default(false),
};

export const SettingsSchema = z.strictObject(SettingsShape);
export type Settings = z.infer<typeof SettingsSchema>;

/** Lenient variant for loading persisted settings JSON from older DB rows (ignores unknown keys). */
export const StoredSettingsSchema = z.object(SettingsShape);

export const SettingsUpdateSchema = z.strictObject({
  ...SettingsShape,
  key: z.string().default(""),
  clear: z.boolean().default(false),
});
export type SettingsUpdate = z.infer<typeof SettingsUpdateSchema>;

export const SettingsResponseSchema = z.object({
  ...SettingsShape,
  configured: z.boolean(),
});
export type SettingsResponse = z.infer<typeof SettingsResponseSchema>;

export const PromptUpdateSchema = z.strictObject({
  overrides: z.record(z.string(), z.string()),
});
export type PromptUpdate = z.infer<typeof PromptUpdateSchema>;

export const PromptSpecItemSchema = z.object({
  key: z.string(),
  group: z.string(),
  label: z.string(),
  description: z.string(),
  default: z.string(),
  value: z.string(),
  customized: z.boolean(),
});
export type PromptSpecItem = z.infer<typeof PromptSpecItemSchema>;

const StrategyNameSchema = z
  .string()
  .trim()
  .min(1, "策略名称不能为空")
  .max(60, "策略名称不能超过 60 字");

const StrategyDescriptionSchema = z.string().trim().max(200, "策略说明不能超过 200 字");

export const PromptStrategySchema = z.object({
  id: z.string().min(1).max(64),
  name: StrategyNameSchema,
  description: StrategyDescriptionSchema.default(""),
  builtin: z.boolean().default(false),
  overrides: z.record(z.string(), z.string()).default({}),
  created_at: z.string(),
  updated_at: z.string(),
});
export type PromptStrategy = z.infer<typeof PromptStrategySchema>;

export const PromptStrategySummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  builtin: z.boolean(),
  active: z.boolean(),
  customized_count: z.number().int().min(0),
  created_at: z.string(),
  updated_at: z.string(),
});
export type PromptStrategySummary = z.infer<typeof PromptStrategySummarySchema>;

export const PromptStrategyCreateSchema = z.strictObject({
  name: StrategyNameSchema,
  description: StrategyDescriptionSchema.default(""),
  clone_from: z.string().trim().min(1).max(64).optional(),
  overrides: z.record(z.string(), z.string()).optional(),
  activate: z.boolean().default(false),
});
export type PromptStrategyCreate = z.infer<typeof PromptStrategyCreateSchema>;

export const PromptStrategyUpdateSchema = z
  .strictObject({
    name: StrategyNameSchema.optional(),
    description: StrategyDescriptionSchema.optional(),
    overrides: z.record(z.string(), z.string()).optional(),
  })
  .refine(
    (v) => v.name !== undefined || v.description !== undefined || v.overrides !== undefined,
    "至少提供一个待更新字段",
  );
export type PromptStrategyUpdate = z.infer<typeof PromptStrategyUpdateSchema>;

export const JobQuerySchema = z.object({
  symbol: z.string().regex(/^[A-Za-z0-9.-]{1,20}$/, "证券代码格式无效"),
  question: z.string().max(2000).default(""),
  source: z.literal("Yahoo").nullable().optional(),
  strategy_id: z.string().trim().min(1).max(64).optional(),
});
export type JobQuery = z.infer<typeof JobQuerySchema>;

// ---------------------------------------------------------------------------
// Market Data & Financial Snapshots
// ---------------------------------------------------------------------------

export const FinancialRowSchema = z.object({
  year: z.string(),
  revenue: finiteNumber().nullable().optional(),
  net_income: finiteNumber().nullable().optional(),
  ebit: finiteNumber().nullable().optional(),
  da: finiteNumber().nullable().optional(),
  capex: finiteNumber().nullable().optional(),
  ocf: finiteNumber().nullable().optional(),
  cash: finiteNumber().nullable().optional(),
  debt: finiteNumber().nullable().optional(),
  shares: finiteNumber().nullable().optional(),
  delta_nwc: finiteNumber().nullable().optional(),
  common_equity: finiteNumber().nullable().optional(),
  minority_interest: finiteNumber().nullable().optional(),
  operating_income: finiteNumber().nullable().optional(),
  total_assets: finiteNumber().nullable().optional(),
  receivables: finiteNumber().nullable().optional(),
  inventory: finiteNumber().nullable().optional(),
  payables: finiteNumber().nullable().optional(),
  gross_profit: finiteNumber().nullable().optional(),
  eps: finiteNumber().nullable().optional(),
  source: z.string().optional(),
  is_ttm: z.boolean().optional(),
});
export type FinancialRow = z.infer<typeof FinancialRowSchema>;

export const FinancialSnapshotSchema = z.object({
  rows: z.array(FinancialRowSchema),
  quarters: z.array(FinancialRowSchema).optional(),
  currency: z.string().nullable(),
  date: z.string(),
  source: z.string(),
  warning: z.string().optional(),
  advisories: z.array(z.string()).optional(),
});
export type FinancialSnapshot = z.infer<typeof FinancialSnapshotSchema>;

export const PriceBarSchema = z.object({
  date: z.string(),
  Open: finiteNumber().nullable(),
  High: finiteNumber().nullable(),
  Low: finiteNumber().nullable(),
  Close: finiteNumber(),
  Volume: finiteNumber().nullable().optional(),
});
export type PriceBar = z.infer<typeof PriceBarSchema>;

export const MarketPricesSchema = z.object({
  price: finiteNumber(),
  currency: z.string().nullable(),
  date: z.string(),
  source: z.string(),
  history: z.array(z.tuple([z.string(), finiteNumber()])),
  technicals: z.array(z.array(z.string())).optional(),
  monthly_volume: z.record(z.string(), finiteNumber()).optional(),
  recent: z.array(PriceBarSchema).optional(),
  early_close_note: z.string().optional(),
  warning: z.string().optional(),
  advisories: z.array(z.string()).optional(),
});
export type MarketPrices = z.infer<typeof MarketPricesSchema>;

export const ProfileSnapshotSchema = z.object({
  name: z.string().nullable(),
  market: z.string().nullable(),
  industry: z.string().nullable(),
  currency: z.string().nullable(),
  summary: z.string(),
  peers: z.array(z.string()).default([]),
  memory_producer: z.boolean().optional(),
  date: z.string(),
  source: z.string(),
  warning: z.string().optional(),
  advisories: z.array(z.string()).optional(),
});
export type ProfileSnapshot = z.infer<typeof ProfileSnapshotSchema>;

export const PeerMultiplesSchema = z.object({
  date: z.string(),
  pe: finiteNumber().positive().optional(),
  forward_pe: finiteNumber().positive().optional(),
  pb: finiteNumber().positive().optional(),
  ev_ebitda: finiteNumber().positive().optional(),
  ev_sales: finiteNumber().positive().optional(),
  forward_ev_sales: finiteNumber().positive().optional(),
  revenue_growth: finiteNumber().optional(),
  gross_margin: finiteNumber().optional(),
  operating_margin: finiteNumber().optional(),
  roe: finiteNumber().optional(),
  forward_eps: finiteNumber().optional(),
  anomaly_note: z.string().optional(),
});
export type PeerMultiples = z.infer<typeof PeerMultiplesSchema>;

/** Preserves dynamic per-ticker display lines alongside structured `multiples`. */
export const PeersSnapshotSchema = z.looseObject({
  source: z.string(),
  date: z.string(),
  multiples: z.record(z.string(), PeerMultiplesSchema).default({}),
  warning: z.string().optional(),
  advisories: z.array(z.string()).optional(),
});
export type PeersSnapshot = z.infer<typeof PeersSnapshotSchema>;

export const ConsensusEstimateSchema = z.object({
  year: z.number().int(),
  currency: z.string(),
  basis: z.string(),
  eps: finiteNumber().optional(),
  revenue: finiteNumber().optional(),
  analysts: z.number().int().positive().optional(),
  eps_low: finiteNumber().optional(),
  eps_high: finiteNumber().optional(),
  revenue_low: finiteNumber().optional(),
  revenue_high: finiteNumber().optional(),
});
export type ConsensusEstimate = z.infer<typeof ConsensusEstimateSchema>;

/** Preserves Chinese snapshot display keys alongside structured `estimates`. */
export const ConsensusSnapshotSchema = z.looseObject({
  source: z.string(),
  date: z.string(),
  estimates: z.array(ConsensusEstimateSchema).optional(),
  warning: z.string().optional(),
  advisories: z.array(z.string()).optional(),
});
export type ConsensusSnapshot = z.infer<typeof ConsensusSnapshotSchema>;

// ---------------------------------------------------------------------------
// Report Charts, Tables, Sections & Document
// ---------------------------------------------------------------------------

export const ChartKindSchema = z.enum(["line", "waterfall", "candles"]);
export type ChartKind = z.infer<typeof ChartKindSchema>;

export const ChartSeriesSchema = z.object({
  name: z.string().optional(),
  values: z.array(finiteNumber()),
});
export type ChartSeries = z.infer<typeof ChartSeriesSchema>;

export const ChartSpecSchema = z.object({
  kind: ChartKindSchema.optional(),
  title: z.string(),
  labels: z.array(z.string()),
  name: z.string().optional(),
  values: z.array(finiteNumber()),
  series: z.array(ChartSeriesSchema).optional(),
});
export type ChartSpec = z.infer<typeof ChartSpecSchema>;

export const TableSlotSchema = z.enum(TABLE_SLOTS);

export const TableBlockSchema = z.object({
  id: z.string().optional(),
  slot: TableSlotSchema.optional(),
  title: z.string(),
  rows: z.array(z.array(z.string())),
  narrative: z.boolean().optional(),
  heatmap: z.boolean().optional(),
  note: z.string().optional(),
  after: z.string().optional(),
  chart: ChartSpecSchema.optional(),
  charts: z.array(ChartSpecSchema).optional(),
});
export type TableBlock = z.infer<typeof TableBlockSchema>;

export const SubsectionSchema = z.object({
  title: z.string(),
  text: z.string(),
});
export type Subsection = z.infer<typeof SubsectionSchema>;

export const ReportSectionKindSchema = z.enum(["summary", "content", "appendix", "sources"]);
export type ReportSectionKind = z.infer<typeof ReportSectionKindSchema>;

export const ReportSectionSchema = z.object({
  id: z.string().optional(),
  kind: ReportSectionKindSchema.optional(),
  kicker: z.string().optional(),
  title: z.string(),
  text: z.string(),
  subsections: z.array(SubsectionSchema).optional(),
  tables: z.array(TableBlockSchema).default([]),
  chart: ChartSpecSchema.optional(),
  charts: z.array(ChartSpecSchema).optional(),
});
export type ReportSection = z.infer<typeof ReportSectionSchema>;

export const ReportDocSchema = z.object({
  schemaVersion: z.literal(2).optional(),
  title: z.string(),
  headline: z.string().optional(),
  subtitle: z.string(),
  mock: z.boolean(),
  sections: z.array(ReportSectionSchema),
  citations: z.record(z.string(), z.string()).default({}),
});
export type ReportDoc = z.infer<typeof ReportDocSchema>;

// ---------------------------------------------------------------------------
// Valuation Methods, Inputs, Cycle Models & Structured Outputs
// ---------------------------------------------------------------------------

export const ValuationMethodSchema = z.enum([
  "dcf",
  "cycle",
  "pe",
  "forward_pe",
  "pb",
  "ev_ebitda",
  "ev_sales",
  "forward_ev_sales",
  "none",
]);
export type ValuationMethodType = z.infer<typeof ValuationMethodSchema>;

export const FrameworkCategorySchema = z.enum([
  "dcf",
  "financial",
  "property",
  "turnaround",
  "incomplete",
]);
export type FrameworkCategory = z.infer<typeof FrameworkCategorySchema>;

export const FilingSchema = z.strictObject({
  year: z.string(),
  source: z.string(),
  revenue: amountSchema,
  gross_profit: finiteNumber().nullable().optional(),
  ebit: finiteNumber(),
  da: amountSchema,
  capex: amountSchema,
  delta_nwc: finiteNumber(),
  cash: amountSchema,
  debt: amountSchema,
  shares: finiteNumber().gt(0),
});
export type Filing = z.infer<typeof FilingSchema>;

export const GuidanceSchema = z.strictObject({
  revenue: finiteNumber().gt(0),
  gross_margin: rateSchema,
  source: z.string(),
});
export type Guidance = z.infer<typeof GuidanceSchema>;

export const DCFInputsSchema = z
  .object({
    revenue_base: finiteNumber(),
    ebitda_margin: finiteNumber().min(0).max(1),
    da_pct_revenue: finiteNumber().min(0).max(0.5),
    capex_pct_revenue: finiteNumber().min(0).max(2.0),
    nwc_pct_revenue: finiteNumber().min(-0.2).max(0.5),
    tax_rate: finiteNumber(),
    net_debt: finiteNumber(),
    minority_interest: finiteNumber().min(0).max(1e10).nullable().optional(),
    shares_outstanding: finiteNumber(),
    target_ebitda_margin: finiteNumber().min(0.05).max(0.95).nullable().optional(),
    target_capex_pct: finiteNumber().min(0).max(0.6).nullable().optional(),
    target_da_pct: finiteNumber().min(0).max(0.5).nullable().optional(),
    target_nwc_pct: finiteNumber().min(-0.1).max(0.2).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (
      (v.target_capex_pct === null || v.target_capex_pct === undefined) &&
      v.capex_pct_revenue > 1.0
    ) {
      ctx.addIssue({
        code: "custom",
        message: "固定比率 DCF 不支持资本开支/收入超过 100%，须设定正常化目标",
      });
    }
  });
export type DCFInputs = z.infer<typeof DCFInputsSchema>;

const DiscountRatesShape = {
  wacc: finiteNumber().min(BOUNDS.wacc[0]).max(BOUNDS.wacc[1]),
  terminal_growth: finiteNumber().min(BOUNDS.terminal_growth[0]).max(BOUNDS.terminal_growth[1]),
  tax_rate: finiteNumber().min(BOUNDS.tax_rate[0]).max(BOUNDS.tax_rate[1]),
};

export const DCFAssumptionsSchema = z.object({
  ...DiscountRatesShape,
  growth: finiteNumber().min(BOUNDS.growth[0]).max(BOUNDS.growth[1]),
  target_ebitda_margin: finiteNumber().min(0.05).max(0.95).nullable().optional(),
  target_capex_pct: finiteNumber().min(0).max(0.6).nullable().optional(),
  target_da_pct: finiteNumber().min(0).max(0.5).nullable().optional(),
  target_nwc_pct: finiteNumber().min(-0.1).max(0.2).nullable().optional(),
  filings: z.array(FilingSchema).max(3).default([]),
});
export type DCFAssumptions = z.infer<typeof DCFAssumptionsSchema>;

export const ForwardMultipleAssumptionsSchema = z
  .strictObject({
    metric_year: z.number().int().min(2020).max(2040),
    forward_metric: finiteNumber().gt(0),
    multiple: finiteNumber().gt(0).max(200),
    bear_multiple: finiteNumber().gt(0).max(200),
    bull_multiple: finiteNumber().gt(0).max(200),
    bear_metric: finiteNumber().gt(0).nullable().optional(),
    bull_metric: finiteNumber().gt(0).nullable().optional(),
    discount_years: finiteNumber().min(0).max(5).nullable().optional(),
    discount_rate: finiteNumber().min(0.05).max(0.25).nullable().optional(),
    diluted_shares: finiteNumber().gt(0).nullable().optional(),
    basis: z.string().min(1).max(1200),
  })
  .superRefine((v, ctx) => {
    if (!(v.bear_multiple < v.multiple && v.multiple < v.bull_multiple)) {
      ctx.addIssue({
        code: "custom",
        message: "远期倍数须满足 悲观倍数 < 基准倍数 < 乐观倍数",
      });
    }
    if (
      v.bear_metric != null &&
      v.bull_metric != null &&
      !(v.bear_metric <= v.forward_metric && v.forward_metric <= v.bull_metric)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "远期盈利/收入情景须满足 悲观 <= 基准 <= 乐观",
      });
    }
  });
export type ForwardMultipleAssumptions = z.infer<typeof ForwardMultipleAssumptionsSchema>;

export const CycleProductSchema = z.strictObject({
  name: z.string().min(1).max(40),
  share: rateSchema,
  volume: fiveChanges,
  asp: fiveChanges,
  locked: fiveRates,
  cost: fiveChanges,
});
export type CycleProduct = z.infer<typeof CycleProductSchema>;

const NormalYearShape = {
  margin: finiteNumber().gt(0).lt(1),
  roic: finiteNumber().gt(0).max(1),
};

export const NormalYearSchema = z.strictObject(NormalYearShape);
export type NormalYear = z.infer<typeof NormalYearSchema>;

export const StressSchema = z.strictObject({
  ...NormalYearShape,
  volume_change: fiveChanges,
  cost_change: fiveChanges,
  capex_change: fiveChanges,
});
export type Stress = z.infer<typeof StressSchema>;

export const OutlookSchema = z
  .strictObject({
    bear: StressSchema,
    base: NormalYearSchema,
    bull: StressSchema,
    dividend: amountSchema,
    hurdle: finiteNumber().gt(0).max(1),
    discount: finiteNumber().gt(0).lt(1),
  })
  .superRefine((v, ctx) => {
    if (!(v.bear.margin < v.base.margin && v.base.margin < v.bull.margin)) {
      ctx.addIssue({
        code: "custom",
        message: "正常年营业利润率须满足下行 < 基准 < 上行",
      });
    }
  });
export type Outlook = z.infer<typeof OutlookSchema>;

export const CycleModelSchema = z
  .strictObject({
    products: z.array(CycleProductSchema).min(1).max(8),
    basis: z.string().min(1).max(1200),
    cash_cost: rateSchema,
    opex: fiveAmounts,
    maintenance: fiveAmounts,
    expansion: fiveAmounts,
    lag: z.number().int().min(0).max(4),
    life: z.number().int().min(2).max(30),
    nwc: rateSchema,
    reserve: amountSchema,
    buyback: fiveAmounts,
    outlook: OutlookSchema.nullable().optional(),
    filings: z.array(FilingSchema).max(3).default([]),
    guidance: GuidanceSchema.nullable().optional(),
    terminal_maintenance: finiteNumber().gt(0).max(1e10).nullable().optional(),
    terminal_da: finiteNumber().gt(0).max(1e10).nullable().optional(),
    capital_turnover: finiteNumber().min(0.01).max(100).nullable().optional(),
    downside: finiteNumber().gt(0).lt(1),
    upside: finiteNumber().gt(0).lt(1),
  })
  .superRefine((v, ctx) => {
    if (
      !v.outlook &&
      (v.terminal_maintenance == null || v.terminal_da == null || v.capital_turnover == null)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "缺少 outlook 正常年假设",
      });
    }
    const uniqueNames = new Set(v.products.map((p) => p.name.trim()));
    const shareSum = v.products.reduce((acc, p) => acc + p.share, 0);
    if (
      uniqueNames.size !== v.products.length ||
      Math.abs(shareSum - 1) > 1e-6 ||
      v.products.some((p) => !p.share || !p.name.trim())
    ) {
      ctx.addIssue({
        code: "custom",
        message: "产品名须唯一，基年收入份额为正且合计为1",
      });
    }
  });
export type CycleModel = z.infer<typeof CycleModelSchema>;

export const CycleAssumptionsSchema = z.object({
  ...DiscountRatesShape,
  cycle: CycleModelSchema.nullable(),
});
export type CycleAssumptions = z.infer<typeof CycleAssumptionsSchema>;

export const CycleOutputSchema = z.object({
  as_of: z.string().optional(),
  limit: finiteNumber().optional(),
  note: z.string().optional(),
  scenarios: z.array(z.array(z.string())),
  gaps: z.array(z.array(z.string())).default([]),
  tables: z.array(TableBlockSchema).default([]),
  charts: z.array(ChartSpecSchema).optional(),
  bridge_chart: ChartSpecSchema.optional(),
  actuals: TableBlockSchema.optional(),
  guidance: TableBlockSchema.optional(),
  inputs: TableBlockSchema.optional(),
  latest_quarter: FinancialRowSchema.optional(),
});
export type CycleOutput = z.infer<typeof CycleOutputSchema>;

export const ValuationMetricsSchema = z.object({
  method: ValuationMethodSchema.optional(),
  framework: FrameworkCategorySchema.optional(),
  is_ttm: z.boolean().optional(),
  fair_value: finiteNumber().nullable().optional(),
  implied_growth: finiteNumber().nullable().optional(),
  target_6m: finiteNumber().nullable().optional(),
  target_12m: finiteNumber().nullable().optional(),
  buy_limit: finiteNumber().nullable().optional(),
  peer_multiple: finiteNumber().nullable().optional(),
  target_multiple: finiteNumber().nullable().optional(),
  forward_metric: finiteNumber().nullable().optional(),
  metric_year: z.number().int().nullable().optional(),
  book_per_share: finiteNumber().nullable().optional(),
  pb_ratio: finiteNumber().nullable().optional(),
  cash_runway_months: finiteNumber().nullable().optional(),
});
export type ValuationMetrics = z.infer<typeof ValuationMetricsSchema>;

export const ValuationOutputSchema = z.object({
  summary: z.string(),
  as_of: z.string().optional(),
  tables: z.array(TableBlockSchema),
  notes: z.string(),
  warning: z.string().optional(),
  advisories: z.array(z.string()).optional(),
  metrics: ValuationMetricsSchema.optional(),
  cycle: CycleOutputSchema.optional(),
  latest_quarter: FinancialRowSchema.optional(),
});
export type ValuationOutput = z.infer<typeof ValuationOutputSchema>;

// ---------------------------------------------------------------------------
// Workflow Units, Rounds, Steps, Trace & Job Records
// ---------------------------------------------------------------------------

export const StepStatusSchema = z.enum([
  "Pending",
  "Running",
  "Retrying",
  "Completed",
  "Partial",
  "Failed",
  "Cancelled",
]);
export type StepStatus = z.infer<typeof StepStatusSchema>;

export const JobStatusSchema = z.enum([
  "Pending",
  "Running",
  "Completed",
  "Partial",
  "Failed",
  "Cancelled",
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const ActorRoleSchema = z.enum([
  "lead",
  "fundamental",
  "product",
  "finance",
  "verifier",
  "tool",
]);

export const ResearchUnitSchema = z.object({
  title: z.string(),
  topic: z.string().nullable().optional(),
  depth: z.number().int().min(0),
  fields: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .nullable()
    .optional(),
  kind: z.enum(["search", "format"]),
  status: StepStatusSchema,
  attempts: z.number().int().min(0),
  notes: z.union([z.string(), z.array(z.string())]).optional(),
  error: z.string().optional(),
  feedback: z.string().optional(),
  response_id: z.string().optional(),
  deferred: z.boolean().optional(),
  brief: z.boolean().optional(),
  dedicated: z.boolean().optional(),
});
export type ResearchUnit = z.infer<typeof ResearchUnitSchema>;

export const SearchCallSchema = z.object({
  status: z.string().nullable().optional(),
  type: z.string().optional(),
  queries: z.array(z.string()).optional(),
  query: z.string().optional(),
  url: z.string().optional(),
  pattern: z.string().optional(),
});
export type SearchCall = z.infer<typeof SearchCallSchema>;

export const CitationLinkSchema = z.object({
  url: z.string(),
  title: z.string(),
});
export type CitationLink = z.infer<typeof CitationLinkSchema>;

export const SearchRoundSchema = z.object({
  topic: z.string(),
  assignment: z.string().optional(),
  calls: z.array(SearchCallSchema),
  citations: z.record(z.string(), CitationLinkSchema),
  follow_up: z.string().optional(),
});
export type SearchRound = z.infer<typeof SearchRoundSchema>;

export const StepStateSchema = z.object({
  title: z.string(),
  role: z.string(),
  actor: ActorRoleSchema,
  deps: z.array(z.string()),
  status: StepStatusSchema,
  attempts: z.number().int().min(0),
  start: z.string().nullable().optional(),
  end: z.string().nullable().optional(),
  error: z.string().optional(),
  sources: z.array(z.string()).optional(),
  units: z.array(ResearchUnitSchema).optional(),
  rounds: z.array(SearchRoundSchema).optional(),
  events: z.array(z.string()).optional(),
  advisories: z.array(z.string()).optional(),
  requests: z.number().int().min(0).optional(),
  draft: z.record(z.string(), z.unknown()).optional(),
  unresolved: z.array(z.string()).optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});
export type StepState = z.infer<typeof StepStateSchema>;

export const PreviousReportSchema = z.object({
  result: ReportDocSchema,
  references: z.record(z.string(), CitationLinkSchema),
});
export type PreviousReport = z.infer<typeof PreviousReportSchema>;

export const TraceEntrySchema = z.object({
  timestamp: z.string(),
  step: z.string(),
  unit: z.string().optional(),
  kind: z.enum(["market_data", "llm_search", "llm_format", "valuation", "report"]),
  input: z.unknown(),
  output: z.unknown(),
  duration_ms: finiteNumber().min(0).optional(),
  error: z.string().optional(),
});
export type TraceEntry = z.infer<typeof TraceEntrySchema>;

export const TraceBundleSchema = z.object({
  schemaVersion: z.literal(2).default(2),
  jobId: z.string(),
  symbol: z.string(),
  name: z.string(),
  createdAt: z.string(),
  entries: z.array(TraceEntrySchema),
});
export type TraceBundle = z.infer<typeof TraceBundleSchema>;

export const JobRecordSchema = z.object({
  schemaVersion: z.literal(2).default(2),
  id: z.string(),
  symbol: z.string(),
  name: z.string(),
  market: z.string().nullable(),
  question: z.string().default(""),
  mock: z.boolean().default(false),
  status: JobStatusSchema,
  start: z.string(),
  end: z.string().nullable().optional(),
  error: z.string().optional(),
  config: StoredSettingsSchema.optional(),
  strategy_id: z.string().optional(),
  strategy_name: z.string().optional(),
  prompts: z.record(z.string(), z.string()).optional(),
  steps: z.record(z.string(), StepStateSchema),
  previous_report: PreviousReportSchema.optional(),
  trace: z.array(TraceEntrySchema).optional(),
});
export type JobRecord = z.infer<typeof JobRecordSchema>;

export const JobSummarySchema = z.object({
  id: z.string(),
  symbol: z.string(),
  name: z.string(),
  market: z.string().nullable(),
  start: z.string(),
  end: z.string().nullable(),
  status: JobStatusSchema,
  mock: z.boolean(),
  question: z.string().nullable(),
  strategy_id: z.string().optional(),
  strategy_name: z.string().optional(),
});
export type JobSummary = z.infer<typeof JobSummarySchema>;
