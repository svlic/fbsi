/**
 * Single source of truth for FBSI (FBSuperintelligence) brand tokens,
 * unified Fenbushi visual palette, valuation bounds, and workflow specs.
 */

export const BRAND_SHORT = "FBSI" as const;
export const BRAND_FULL = "FBSuperintelligence" as const;
export const BRAND_TAGLINE = "投资研究" as const;
export const BRAND_DISCLAIMER = "仅供研究，不构成投资建议" as const;
export const MOCK_BANNER = "模拟数据 · 仅供测试，不构成投资建议" as const;

export const EXPORT_FORMATS = ["html", "docx", "md"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Unified Fenbushi color tokens shared across Web SPA, HTML export, SVG charts, and DOCX. */
export const THEME_COLORS = {
  primary: "#3361A9",
  primaryDark: "#284F8F",
  navy: "#13314C",
  navyTable: "#193A54",
  accentRed: "#C25221",
  accentRust: "#BD5637",
  accentAlert: "#A04122",
  teal: "#2F8F73",
  purple: "#895094",
  ochre: "#937000",
  slateBlue: "#397786",
  ink: "#24374B",
  inkStrong: "#1C1F22",
  muted: "#54697B",
  mutedLight: "#607687",
  axis: "#425D72",
  grid: "#DCE6EC",
  zeroLine: "#8397A8",
  zebra: "#F2F7FA",
  trackBg: "#E3EDF1",
  soft: "#EDF2FA",
  bg: "#F6F8FB",
  paper: "#FFFFFF",
  heatmapText: "#122D31",
} as const;

export const CHART_COLORS = [
  THEME_COLORS.primary,
  THEME_COLORS.accentRed,
  THEME_COLORS.teal,
  THEME_COLORS.purple,
  THEME_COLORS.ochre,
  THEME_COLORS.slateBlue,
] as const;

export const CHART_FONT_FAMILY =
  '"Unifont", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif' as const;

/** 5-bucket heatmap colors (red -> blush -> neutral -> mint -> teal). */
export const HEATMAP_COLORS = ["#F9C9B9", "#FCE4D8", "#EDF2F6", "#D0EEE6", "#99DACA"] as const;

/** Bare 6-char hex codes (without '#') for OOXML shading fills. */
export const HEATMAP_HEX = ["F9C9B9", "FCE4D8", "EDF2F6", "D0EEE6", "99DACA"] as const;

export const DEFAULT_SEARCH_BUDGETS = {
  plan: 2,
  business: 3,
  product: 3,
  industry: 3,
  quality: 4,
  verify: 2,
  review: 3,
} as const;

export type SearchStepKey = keyof typeof DEFAULT_SEARCH_BUDGETS;

export const MAX_SEARCHES = 8;
export const MAX_DEPTH = 2;
export const MAX_REQUESTS = 16;

export const BOUNDS = {
  growth: [-0.3, 0.5] as const,
  wacc: [0.07, 0.25] as const,
  terminal_growth: [0, 0.04] as const,
  tax_rate: [0, 0.5] as const,
} as const;

export const METHOD_NAMES = {
  dcf: "五年 DCF",
  cycle: "产品周期 DCF",
  none: "暂不估值",
  pe: "市盈率",
  forward_pe: "远期市盈率",
  ev_ebitda: "EV/EBITDA",
  ev_sales: "EV/销售额",
  forward_ev_sales: "远期 EV/销售额",
  pb: "市净率",
} as const;

export type ValuationMethod = keyof typeof METHOD_NAMES;

export const APPLICABLE = {
  financial: ["pb", "pe"] as const,
  property: ["pb", "ev_ebitda"] as const,
  turnaround: ["ev_sales", "pb"] as const,
} as const;

export const KNOWN_NAMES: Readonly<Record<string, string>> = {
  NVDA: "英伟达 NVIDIA",
  MU: "美光科技 Micron Technology",
  AAPL: "苹果 Apple",
  MSFT: "微软 Microsoft",
  AMD: "超威半导体 AMD",
  INTC: "英特尔 Intel",
  AVGO: "博通 Broadcom",
  MRVL: "迈威尔科技 Marvell",
  ARM: "Arm Holdings",
  QCOM: "高通 Qualcomm",
  TSLA: "特斯拉 Tesla",
  AMZN: "亚马逊 Amazon",
  META: "脸书 Meta",
  GOOGL: "谷歌 Alphabet A",
  GOOG: "谷歌 Alphabet C",
  TSM: "台积电 TSMC",
  BABA: "阿里巴巴 Alibaba",
  "9988.HK": "阿里巴巴 Alibaba",
  "0700.HK": "腾讯控股 Tencent",
};

export const STORAGE_SYMBOLS = ["MU", "WDC", "STX", "SNDK"] as const;
export const MEMORY_SYMBOLS = ["MU", "000660.KS", "005930.KS"] as const;

export const DEFAULT_PEERS: Readonly<Record<string, readonly string[]>> = {
  NVDA: ["AMD", "AVGO", "MRVL", "ARM", "QCOM"],
  AMD: ["NVDA", "AVGO", "MRVL", "INTC", "ARM", "QCOM"],
  INTC: ["AMD", "NVDA", "TXN", "TSM", "QCOM"],
  AVGO: ["NVDA", "AMD", "MRVL", "QCOM", "TXN"],
  MRVL: ["AVGO", "NVDA", "AMD", "QCOM"],
  ARM: ["NVDA", "AMD", "AVGO", "QCOM"],
  TSM: ["INTC", "UMC", "GFS"],
  QCOM: ["AVGO", "AMD", "MRVL", "TXN"],
  MSFT: ["GOOGL", "AMZN", "ORCL"],
  AAPL: ["MSFT", "GOOGL", "DELL"],
  AMZN: ["MSFT", "GOOGL", "WMT"],
  META: ["GOOGL", "SNAP", "AMZN"],
  GOOGL: ["META", "MSFT", "AMZN"],
  GOOG: ["META", "MSFT", "AMZN"],
  ORCL: ["MSFT", "SAP", "IBM"],
  TSLA: ["GM", "F", "RIVN"],
  BABA: ["JD", "PDD", "0700.HK"],
  "9988.HK": ["0700.HK", "3690.HK", "9618.HK"],
  "0700.HK": ["9988.HK", "3690.HK"],
};

export const SOURCES = {
  profile: "公司档案",
  financials: "历年财报",
  prices: "市场行情",
  peers: "同业估值",
  consensus: "一致预期",
} as const;

export type SourceKey = keyof typeof SOURCES;

export const OPTIONAL_SOURCES: readonly SourceKey[] = ["peers", "consensus"];

export const ROLES = {
  lead: "研究主管",
  fundamental: "公司与行业分析师",
  product: "产品与技术分析师",
  finance: "财务估值分析师",
  verifier: "核验分析师",
  tool: "计算工具",
} as const;

export type ActorRole = keyof typeof ROLES;

export const DONE_STATUSES = ["Completed", "Partial"] as const;
export const ACTIVE_STATUSES = ["Pending", "Running", "Retrying"] as const;

export const DEFAULT_STRATEGY_ID = "default" as const;
export const DEFAULT_STRATEGY_NAME = "默认策略" as const;
export const DEFAULT_STRATEGY_DESCRIPTION = "系统内置默认 Prompt 策略" as const;

export const JOB_SUMMARY_KEYS = [
  "id",
  "symbol",
  "name",
  "market",
  "start",
  "end",
  "status",
  "mock",
  "question",
  "strategy_id",
  "strategy_name",
] as const;

export interface PipelineStepSpec {
  readonly key:
    | "profile"
    | "plan"
    | "financials"
    | "peers"
    | "prices"
    | "consensus"
    | "business"
    | "product"
    | "industry"
    | "quality"
    | "valuation"
    | "verify"
    | "review"
    | "report";
  readonly title: string;
  readonly actor: ActorRole;
  readonly deps: readonly string[];
}

export const PIPELINE_SPECS: readonly PipelineStepSpec[] = [
  { key: "profile", title: "确认公司与行业", actor: "tool", deps: [] },
  { key: "plan", title: "制定研究计划", actor: "lead", deps: ["profile"] },
  { key: "financials", title: `采集${SOURCES.financials}`, actor: "tool", deps: ["plan"] },
  { key: "peers", title: `采集${SOURCES.peers}`, actor: "tool", deps: ["plan"] },
  { key: "prices", title: `采集${SOURCES.prices}`, actor: "tool", deps: ["plan"] },
  { key: "consensus", title: `采集${SOURCES.consensus}`, actor: "tool", deps: ["plan"] },
  { key: "business", title: "分析商业模式与治理", actor: "fundamental", deps: ["financials"] },
  { key: "product", title: "分析产品矩阵与竞争力", actor: "product", deps: ["financials"] },
  {
    key: "industry",
    title: "评估行业供需与估值方法",
    actor: "fundamental",
    deps: ["peers", "financials", "prices", "consensus"],
  },
  {
    key: "quality",
    title: "评估财务质量与预测假设",
    actor: "finance",
    deps: ["business", "product", "industry", "consensus", "prices"],
  },
  { key: "valuation", title: "计算估值与隐含预期", actor: "tool", deps: ["quality"] },
  {
    key: "verify",
    title: "补查缺口与交叉核验",
    actor: "verifier",
    deps: ["business", "product", "industry", "quality", "valuation"],
  },
  {
    key: "review",
    title: "审查反证与投资判断",
    actor: "lead",
    deps: ["business", "product", "industry", "valuation", "verify"],
  },
  { key: "report", title: "核对数字并编制报告", actor: "tool", deps: ["review"] },
] as const;

/** Structured table slot identifiers so routing never inspects Chinese title strings. */
export const TABLE_SLOTS = [
  "history_profit",
  "history_cashflow",
  "history_balance",
  "trailing_pe",
  "current_multiples",
  "dcf_forecast",
  "dcf_bridge",
  "dcf_scenarios",
  "dcf_sensitivity",
  "relative_valuation",
  "forward_valuation",
  "forward_scenarios",
  "forward_sensitivity",
  "forward_crosscheck",
  "cycle_forecast",
  "cycle_paths",
  "cycle_drivers",
  "cycle_bridge",
  "cycle_sensitivity",
  "cycle_limits",
  "cycle_actuals",
  "cycle_guidance",
  "cycle_inputs",
  "cycle_scenarios",
  "cycle_heatmap",
  "cycle_protection",
  "cycle_legacy_bridge",
  "quarterly_results",
  "exhibit",
  "snapshot",
  "technicals",
  "gaps",
] as const;

export type TableSlot = (typeof TABLE_SLOTS)[number];

export const CN_TIMEZONE = "Asia/Shanghai" as const;
export const CN_OFFSET_MINUTES = 8 * 60;
