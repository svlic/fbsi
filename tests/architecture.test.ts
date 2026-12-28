/**
 * End-to-end architectural tests verifying:
 * 1. Separation of non-fatal data-quality advisories from `Partial` degradation
 *    (preventing false `Partial` status when vendor peers like NVDA / 005930.KS have anomalous forward PE).
 * 2. Balanced 14-node DAG with dedicated `product` parallel pillar & report chapter.
 * 3. `verify` gap-closure node: zero-LLM short-circuit when no verifiable gaps exist,
 *    and bounded verification closure when upstream gaps or peer anomalies remain.
 * 4. Fine-grained shared-semaphore concurrency enabling parallel sibling search waves
 *    while strictly enforcing `cfg.concurrency`.
 * 5. Step-scoped FOLLOW_UP boundaries and provenance stamp stripping (`stripProvenanceStampTags`).
 * 6. Semantic gap deduplication and current-vs-future classification on real INTC-like gap strings.
 */

import { describe, expect, it } from "vitest";
import {
  analyzeStep,
  annotateFirstAcronyms,
  buildAuditLines,
  collectVerificationTargets,
  createInitialSteps,
  dedupeSemanticGaps,
  isFutureTrackingItem,
  isUnverifiablePrivateGap,
  runWorkflow,
  type WorkflowPorts,
} from "../src/engine/index.js";
import type { ClockPort, LlmPort, LlmRequest, MarketDataPort } from "../src/ports/index.js";
import { stripProvenanceStampTags } from "../src/shared/citations.js";
import { DEFAULT_SEARCH_BUDGETS } from "../src/shared/constants.js";
import type { FinancialRow, JobRecord, ReportDoc, Settings } from "../src/shared/contracts.js";
import {
  buildInstructions,
  DEFAULT_PROMPTS,
  formatRules,
  METHODS,
  SCOPES,
  type StepKey,
  validateStepOutput,
} from "../src/steps/index.js";

function createTestClock(iso = "2026-12-27T21:34:42+08:00"): ClockPort {
  let mono = 100;
  return {
    now: () => new Date(iso),
    nowIso: () => iso,
    today: () => iso.slice(0, 10),
    monotonicMs: () => {
      mono += 10;
      return mono;
    },
    sleep: async () => {},
  };
}

const BASE_ROW: FinancialRow = {
  year: "2025-12-31",
  revenue: 52853,
  gross_profit: 21000,
  operating_income: 1200,
  net_income: 800,
  ebit: 2648,
  da: 9500,
  capex: 15000,
  ocf: 12000,
  delta_nwc: 200,
  cash: 22000,
  debt: 48000,
  shares: 4300,
  eps: 0.19,
};

const TEST_CFG: Settings = {
  base: "https://model.example/v1",
  model: "research",
  concurrency: 3,
  timeout: 300,
  retries: 1,
  background: false,
  max_depth: 1,
  search_budgets: { ...DEFAULT_SEARCH_BUDGETS },
  include_candles: false,
};

function makeMarketWithAnomalousPeers(): MarketDataPort {
  return {
    search: async () => [{ symbol: "INTC", name: "英特尔 Intel", market: "美股" }],
    fetchProfile: async () => ({
      name: "英特尔 Intel",
      market: "美股",
      industry: "Semiconductors",
      currency: "USD",
      summary: "IDM and foundry semiconductor company",
      peers: ["AMD", "QCOM", "NVDA", "005930.KS", "GFS"],
      date: "2026-12-27",
      source: "Yahoo Finance",
    }),
    fetchFinancials: async () => ({
      rows: [{ ...BASE_ROW, year: "2024-12-31", revenue: 53100 }, BASE_ROW],
      quarters: [
        { ...BASE_ROW, year: "2026-06-30", revenue: 15000, net_income: 1200, eps: 0.25 },
        { ...BASE_ROW, year: "2026-09-30", revenue: 16513, net_income: 3320, eps: 0.65 },
      ],
      currency: "USD",
      date: "2025-12-31",
      source: "SEC EDGAR",
    }),
    fetchPrices: async () => ({
      price: 57.07,
      currency: "USD",
      date: "2026-12-24",
      source: "Yahoo Finance",
      history: [
        ["2026-11-28", 50.0],
        ["2026-12-24", 57.07],
      ],
      monthly_volume: { "2026-11": 50_000_000, "2026-12": 62_000_000 },
      early_close_note: "2026-12-24 为节前提前收盘半日市（仅 3.5/6.5 小时）。",
      advisories: ["2026-12-24 为节前提前收盘半日市（仅 3.5/6.5 小时）。"],
    }),
    fetchPeers: async () => ({
      source: "Yahoo Finance · 公司整体估值倍数，非产品分部估值",
      date: "2026-12-27",
      AMD: "2026-12-25 · 滚动市盈率 102.80 倍，预期市盈率 27.33 倍",
      QCOM: "2026-12-25 · 滚动市盈率 12.98 倍，预期市盈率 13.58 倍",
      NVDA: "2026-12-25 · 滚动市盈率 15.23 倍，预期市盈率 8.52 倍（口径存疑：高增速高盈利标的预期PE异常偏低(8.5x)）",
      "005930.KS":
        "2026-12-24 · 滚动市盈率 暂无，预期市盈率 2.44 倍（口径存疑：高增速高盈利标的预期PE异常偏低(2.4x)）",
      GFS: "2026-12-25 · 滚动市盈率 107.60 倍，预期市盈率 14.54 倍",
      multiples: {
        AMD: { date: "2026-12-25", pe: 102.8, forward_pe: 27.33, ev_sales: 17.22 },
        QCOM: { date: "2026-12-25", pe: 12.98, forward_pe: 13.58, ev_sales: 4.28 },
        NVDA: {
          date: "2026-12-25",
          pe: 15.23,
          forward_pe: 8.52,
          ev_sales: 9.3,
          anomaly_note: "高增速高盈利标的预期PE异常偏低(8.5x)",
        },
        "005930.KS": {
          date: "2026-12-24",
          forward_pe: 2.44,
          ev_sales: 1.7,
          anomaly_note: "高增速高盈利标的预期PE异常偏低(2.4x)",
        },
        GFS: { date: "2026-12-25", pe: 107.6, forward_pe: 14.54, ev_sales: 2.87 },
      },
      advisories: [
        "NVDA：高增速高盈利标的预期PE异常偏低(8.5x)",
        "005930.KS：高增速高盈利标的预期PE异常偏低(2.4x)",
      ],
    }),
    fetchConsensus: async () => ({
      source: "Yahoo Finance",
      date: "2026-12-27",
      平均目标价: 48.0,
      报价币种: "USD",
      分析师人数: 35,
      "远期 EPS": 1.79,
      estimates: [{ year: 2027, currency: "USD", basis: "non-GAAP", eps: 1.79, revenue: 69212 }],
    }),
  };
}

function detectStep(req: LlmRequest): StepKey {
  for (const step of Object.keys(SCOPES) as StepKey[]) {
    if (req.schemaName?.includes(step)) return step;
    const keys = Object.keys(SCOPES[step]);
    if (keys.every((k) => req.instructions.includes(`"${k}"`))) return step;
  }
  return "plan";
}

function buildPayloadFor(step: StepKey): Record<string, unknown> {
  if (step === "plan") {
    return {
      plan: "公司由IDM转向产品与代工独立核算。[plan:1]",
      topics: [
        [
          "客户端换代竞争力",
          "product",
          "Panther Lake能效能否守住份额？",
          "客户端份额",
          "新品发布 [plan:1]",
        ],
        [
          "现金回报与代工盈亏平衡",
          "quality",
          "资本开支峰值下Owner FCF何时转正？",
          "Owner FCF",
          "重资本扩产 [plan:1]",
        ],
      ],
      comparables: [
        ["AMD", "CPU主要对手 [plan:1]"],
        ["QCOM", "PC与终端芯片对手 [plan:1]"],
        ["NVDA", "数据中心算力对手 [plan:1]"],
        ["005930.KS", "先进制程代工对手 [plan:1]"],
        ["GFS", "晶圆代工可比 [plan:1]"],
      ],
    };
  }
  if (step === "business") {
    return {
      company: "【公司披露】公司拆分为产品与代工分部，管理层推进重组降本。[business:1]",
      segments: [["CCPG", "OEM整机出货", "季度平稳 [business:1]", "ASP与出货量"]],
      customers: [["云厂商A", "框架意向", "分季验证", "集中度风险 [business:1]"]],
      findings: [],
      events: "【媒体转述】近期战略融资改善流动性，但尚不能等同于外部代工订单。[business:1]",
    };
  }
  if (step === "product") {
    return {
      product: "【第三方实测】Panther Lake能效改善但仍面临AMD与Arm生态竞争。[product:1]",
      roadmap: [
        [
          "客户端CPU",
          "Panther Lake -> Nova Lake",
          "【第三方实测】35W多核能效19.9分/瓦 [product:1]",
          "2026H2-2027放量决定份额",
        ],
      ],
      comparison: [["AMD Ryzen AI 400", "20W能效22.1分/瓦 [product:1]", "平台散热口径不同"]],
      findings: [
        [
          "客户端换代竞争力",
          "能效差距缩小但未形成压倒性领先",
          "第三方实测显示35W多核能效19.9分/瓦 [product:1]",
          "缺少同配置整机零售价对比",
          "限制客户端毛利率上行空间",
        ],
      ],
    };
  }
  if (step === "industry") {
    return {
      industry: "【自主估算】2030年先进代工可服务市场约1,070亿美元。[industry:1]",
      balance: [
        ["先进制程 2026H1", "+6%", "+10%", "行业研究统计 [industry:1]"],
        ["先进制程 2026H2", "+9%", "+11%", "行业研究统计 [industry:1]"],
      ],
      capacity: [["2026H2", "Intel 18A", "良率爬坡中 [industry:1]", "决定外销毛利"]],
      method_benchmark: [
        [
          "分组同业",
          "剔除NVDA与005930.KS异常远期倍数后参照QCOM/GFS [peers][industry:1]",
          "避免盈利扭曲",
          "选用远期EV/Sales",
        ],
      ],
      findings: [],
      method: "forward_ev_sales",
      method_rationale:
        "因公司处于重资本转型期、滚动盈利失真，结合同业（剔除NVDA与005930.KS异常样本后）及行业惯例，选用远期EV/销售额。[industry:1][peers]",
    };
  }
  if (step === "quality") {
    return {
      quality: "经营利润逐步修复，但扣SBC后所有者自由现金流仍承压。[quality:1]",
      reconciliation: [
        ["EBIT与GAAP营业利润", "1,200", "剔除非经营公允价值变动 [quality:1]", "以GAAP为准"],
      ],
      drivers: [["毛利率", "40% vs 38%", "产能利用率改善 [quality:1]"]],
      cycles: [],
      findings: [
        [
          "现金回报与代工盈亏平衡",
          "高资本开支下Owner FCF短期为负",
          "资本开支与折旧高峰压制自由现金流 [quality:1]",
          "补贴回款可部分缓冲",
          "压制估值倍数上限",
        ],
      ],
      forecast: "基准测算FY2027收入680亿美元，锚定product.roadmap放量节奏。[quality:1]",
      method: "forward_ev_sales",
      assumptions: {
        metric_year: 2027,
        forward_metric: 68000,
        multiple: 3.5,
        bear_multiple: 2.5,
        bull_multiple: 4.3,
        diluted_shares: 5373,
        basis:
          "按CCPG 320亿、DCAI 320亿及其他40亿美元收入桥推导，剔除异常同业后给3.5倍。[quality:1][peers]",
      },
    };
  }
  if (step === "verify") {
    return {
      summary: "已补查核实Form 4与租约到期分布，剩余历史月度EV/Sales分位属付费终端边界。[verify:1]",
      resolved: [
        ["Form 4 内部人交易", "2026年12月无高管公开市场净减持 [verify:1]", "消除治理减持担忧"],
      ],
      remaining_gaps: [
        [
          "3/5年历史月度EV/Sales估值分位",
          "中",
          "公开网页仅提供年末PS中位数，月度EV/Sales需付费金融终端",
        ],
      ],
    };
  }
  return {
    abstract:
      "制造转型仍需验证，现价隐含较高预期。现价较基准估值存在溢价，建议等待回踩或良率兑现。[review:1][valuation]",
    risk: "外部宏观与地缘压力测试：出口管制与关税抬升成本。[review:1]\n核心下行风险：18A良率不及预期将拖累毛利。[review:1]\n上行催化：大客户14A流片确认。[review:1]",
    gap: "盈利分歧极小，主要分歧来自目标倍数差异。[review:1][consensus]",
    brokers: [["Cantor", "中性 / 45 USD", "2028年20x PE [review:1]", "估值期限长于本模型"]],
    technicals: "半日市量能不足以单独判定弱势，须待完整交易日复核。[prices][review:1]",
    pricing: "基准目标倍数3.5倍对应每股估值低于现价隐含倍数。[valuation][review:1]",
    judgement: "综合verify补查结果，短期维持审慎观望，等待下季财报验证。[review:1]",
    checkpoints: [
      ["客户端份额", "Panther Lake放量初期 [review:1]", "份额企稳", "决定CCPG收入底"],
      ["Owner FCF", "仍为负值 [review:1]", "转正拐点", "决定倍数重估"],
    ],
    strategy: [
      [
        "短线交易（右侧）",
        "待完整交易日放量站稳均线 [prices]",
        "轻仓试探 [review:1]",
        "跌破前低止损",
      ],
      [
        "长期建仓（回踩）",
        "回落至要求回报买价上限内 [valuation]",
        "分批建仓 [review:1]",
        "18A良率恶化退出",
      ],
      ["观望情景", "良率与外部订单未明朗 [review:1]", "保持观望 [review:1]", "等待季报验证"],
    ],
    calendar: [1, 2, 3, 4].map((q) => [
      `Q+${q}`,
      `第${q}季财报 [review:1]`,
      "核查18A良率与Owner FCF",
      "按阈值调整目标倍数与仓位",
    ]),
  };
}

describe("Architectural upgrades — advisories, 14-node DAG (product + verify), concurrency, and editorial quality", () => {
  it("completes cleanly (NOT Partial) even when vendor peers have anomalous forward PE, routes product chapter, and short-circuits verify with 0 LLM calls when no gaps remain", async () => {
    const seenSteps: string[] = [];
    let verifyLlmCalls = 0;

    const llm: LlmPort = {
      respond: async (req) => {
        const step = detectStep(req);
        seenSteps.push(`${step}:${req.search ? "search" : "format"}`);
        if (step === "verify") verifyLlmCalls += 1;
        if (req.search) {
          return {
            text: `${step} 一手检索笔记，包含数据与日期。`,
            calls: [{ status: "completed", type: "search", query: step }],
            links: { [`https://example.com/${step}`]: `${step} 来源` },
          };
        }
        return {
          text: JSON.stringify(buildPayloadFor(step)),
          calls: [],
          links: {},
        };
      },
    };

    const job: JobRecord = {
      schemaVersion: 2,
      id: "arch-intc-clean",
      symbol: "INTC",
      name: "英特尔 Intel",
      market: "美股",
      question: "",
      mock: false,
      status: "Pending",
      start: "2026-12-27T21:34:42+08:00",
      config: TEST_CFG,
      steps: createInitialSteps(),
    };

    const ports: WorkflowPorts = {
      market: makeMarketWithAnomalousPeers(),
      llm,
      clock: createTestClock(),
    };

    await runWorkflow(job, "test-key", ports, () => {});

    // 1. Job & peers & valuation are ALL Completed (NO false Partial from NVDA / 005930.KS anomaly!)
    expect(job.status).toBe("Completed");
    expect(job.steps.peers!.status).toBe("Completed");
    expect(job.steps.peers!.advisories?.some((a) => a.includes("NVDA"))).toBe(true);
    expect(job.steps.valuation!.status).toBe("Completed");

    // 2. `verify` short-circuited cleanly with 0 LLM calls because no unresolved gaps remained
    expect(job.steps.verify!.status).toBe("Completed");
    expect(verifyLlmCalls).toBe(0);

    // 3. Dedicated `产品竞争力` chapter compiled separately from `行业供需`
    const report = job.steps.report!.result as unknown as ReportDoc;
    const productSec = report.sections.find((s) => s.kicker?.includes("产品竞争力"));
    const industrySec = report.sections.find((s) => s.kicker?.includes("行业供需"));
    expect(productSec).toBeDefined();
    expect(industrySec).toBeDefined();
    expect(productSec!.tables.some((t) => t.title.includes("产品路线图"))).toBe(true);
    expect(productSec!.subsections?.some((sub) => sub.title === "客户端换代竞争力")).toBe(true);
    expect(industrySec!.tables.some((t) => t.title.includes("产品路线图"))).toBe(false);
    // Peer anomaly advisory still disclosed transparently in peers table note
    const peersTable = industrySec!.tables.find((t) => t.title === "上市同业估值");
    expect(peersTable?.note).toContain("NVDA");
    // `advisories` metadata key must NOT leak as a table row in peers snapshot
    expect(peersTable?.rows.some((r) => r[0] === "advisories")).toBe(false);

    // 4. Repetitive 【公司披露】 / 【第三方实测】 / 【媒体转述】 / 【自主估算】 tags stripped from report body!
    const bodyText = report.sections
      .filter((s) => s.kind !== "appendix" && s.kind !== "sources")
      .map((s) => JSON.stringify(s))
      .join("\n");
    expect(bodyText).not.toContain("【公司披露】");
    expect(bodyText).not.toContain("【第三方实测】");
    expect(bodyText).not.toContain("【媒体转述】");
    expect(bodyText).not.toContain("【自主估算】");
  });

  it("activates verify node to close upstream unresolved gaps and surfaces verified closures in report appendix", async () => {
    let verifySearchCalls = 0;
    let reviewSawVerify = false;

    const llm: LlmPort = {
      respond: async (req) => {
        const step = detectStep(req);
        if (step === "verify" && req.search) {
          verifySearchCalls += 1;
          expect(req.context.verification_targets).toBeDefined();
          return {
            text: "核查 SEC EDGAR Form 4：2026年12月高管无公开市场净减持。\nFOLLOW_UP: should be ignored because verify max_depth=0",
            calls: [{ status: "completed", type: "search", query: "INTC Form 4" }],
            links: { "https://www.sec.gov/edgar/form4": "SEC Form 4" },
          };
        }
        if (step === "review" && !req.search) {
          const mats = req.context.materials as Record<string, unknown>;
          reviewSawVerify = Boolean(mats.verify);
        }
        if (req.search) {
          // Force business to leave a current public-disclosure gap by exceeding max_depth=0
          const extra =
            step === "business"
              ? "\nFOLLOW_UP: Intel INTC December 2026 SEC EDGAR Form 4 Lip-Bu Tan David Zinsner insider transactions"
              : "";
          return {
            text: `${step} 检索笔记。${extra}`,
            calls: [{ status: "completed", type: "search", query: step }],
            links: { [`https://example.com/${step}`]: `${step} 来源` },
          };
        }
        return {
          text: JSON.stringify(buildPayloadFor(step)),
          calls: [],
          links: {},
        };
      },
    };

    const job: JobRecord = {
      schemaVersion: 2,
      id: "arch-intc-verify",
      symbol: "INTC",
      name: "英特尔 Intel",
      market: "美股",
      question: "",
      mock: false,
      status: "Pending",
      start: "2026-12-27T21:34:42+08:00",
      config: { ...TEST_CFG, max_depth: 0 }, // business follow-up lands in unresolved -> triggers verify!
      steps: createInitialSteps(),
    };

    await runWorkflow(
      job,
      "test-key",
      { market: makeMarketWithAnomalousPeers(), llm, clock: createTestClock() },
      () => {},
    );

    expect(job.status).toBe("Completed");
    expect(verifySearchCalls).toBe(1);
    expect(reviewSawVerify).toBe(true);

    const report = job.steps.report!.result as unknown as ReportDoc;
    const appendix = report.sections.find((s) => s.kind === "appendix")!;
    expect(appendix.tables.some((t) => t.title.includes("缺口补查与交叉核验已闭环事项"))).toBe(
      true,
    );
    expect(appendix.text).toContain("缺口补查与核验结论");
    expect(appendix.text).toContain("3/5年历史月度EV/Sales估值分位");
    // Raw English SEO query string replaced by clean Chinese disclosure boundary!
    expect(appendix.text).not.toContain("Lip-Bu Tan David Zinsner insider transactions");
  });

  it("executes sibling depth-0 search units concurrently within a step while honoring concurrency semaphore", async () => {
    let inFlight = 0;
    let peakInFlight = 0;

    const llm: LlmPort = {
      respond: async (req) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        if (req.search) {
          return {
            text: "并发搜索笔记",
            calls: [{ status: "completed", type: "search", query: "q" }],
            links: { [`https://example.com/${Math.random()}`]: "来源" },
          };
        }
        return {
          text: JSON.stringify(buildPayloadFor("review")),
          calls: [],
          links: {},
        };
      },
    };

    const job: JobRecord = {
      schemaVersion: 2,
      id: "arch-parallel-wave",
      symbol: "INTC",
      name: "英特尔 Intel",
      market: "美股",
      question: "",
      mock: false,
      status: "Running",
      start: "2026-12-27T21:34:42+08:00",
      config: { ...TEST_CFG, concurrency: 2 },
      steps: createInitialSteps(),
    };

    // review initializes 2 independent depth-0 search units (macro/bear + brokers).
    // With a concurrency=2 scheduler, both must run concurrently (peakInFlight === 2).
    let active = 0;
    const queue: Array<() => void> = [];
    const schedule = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (active >= 2) {
        await new Promise<void>((resolve) => queue.push(resolve));
      }
      active += 1;
      try {
        return await fn();
      } finally {
        active -= 1;
        queue.shift()?.();
      }
    };

    await analyzeStep(
      "review",
      job,
      {
        profile: { name: "INTC", source: "Yahoo", date: "2026-12-27" },
        financials: { rows: [BASE_ROW], currency: "USD", source: "SEC", date: "2025-12-31" },
        prices: { price: 57, currency: "USD", date: "2026-12-24", source: "Yahoo", history: [] },
        consensus: { source: "Yahoo", date: "2026-12-27", 平均目标价: 48 },
        plan: {
          topics: [
            {
              title: "t1",
              owner: "product",
              question: "q1",
              metric: "客户端份额",
              basis: "[plan:1]",
            },
            {
              title: "t2",
              owner: "quality",
              question: "q2",
              metric: "Owner FCF",
              basis: "[plan:1]",
            },
          ],
        },
        valuation: { summary: "val", notes: "", tables: [] },
      },
      "key",
      { llm, clock: createTestClock() },
      () => {},
      { schedule },
    );

    expect(peakInFlight).toBe(2);
  });

  it("semantically deduplicates INTC-style unresolved gaps and fixes current-vs-future classification", () => {
    const rawIntcGaps = [
      "Intel INTC historical monthly EV/Sales valuation percentile 3 year 5 year 2021–2026 December 2026 enterprise value revenue historical chart INTC multiples",
      "Intel INTC historical monthly EV/Sales enterprise value revenue valuation percentile December 2026 trailing 3-year 5-year historical multiples 2021–2026 Koyfin Finbox GuruFocus YCharts",
      "Intel INTC December 2026 SEC EDGAR Section 16 Form 4 filings Lip-Bu Tan CIK 1008463 David Zinsner CIK 1330891 November December 2026 latest insider transactions",
      "Intel INTC December 2026 SEC EDGAR Form 4 Lip-Bu Tan David Zinsner November December 2026 latest insider transactions open market purchase sale",
      "Intel INTC 2025 10-K 2026Q3 10-Q purchase obligations operating finance lease maturity schedule guarantees annual contractual commitments 2027–2031 thereafter",
      "INTC historical monthly EV/Sales 3-year 5-year percentile December 2026；NVDA Samsung Electronics 005930.KS FY2027 consensus EPS forward PE stock split currency fiscal year reconciliation.",
      "INTC historical monthly EV/Sales December 2026 trailing 3-year 5-year 10-year percentile；NVDA Samsung Electronics 005930.KS FY2027 consensus diluted EPS forward PE fiscal year stock split currency reconciliation.",
      "Q+1财报发布后核查18A外部客户流片与良率进展",
    ];

    const deduped = dedupeSemanticGaps(rawIntcGaps);
    // Near-duplicate EV/Sales, Form 4, and NVDA/Samsung EPS pairs collapse cleanly!
    expect(deduped.length).toBeLessThanOrEqual(5);

    // 10-K 2027-2031 maturity schedule & FY2027 consensus EPS are CURRENT public disclosures, NOT future tracking!
    expect(isFutureTrackingItem(rawIntcGaps[4]!)).toBe(false);
    expect(isFutureTrackingItem(rawIntcGaps[5]!)).toBe(false);
    // Genuine Q+1 earnings event IS future tracking!
    expect(isFutureTrackingItem(rawIntcGaps[7]!)).toBe(true);

    const steps = createInitialSteps();
    steps.quality!.unresolved = [rawIntcGaps[2]!, rawIntcGaps[3]!, rawIntcGaps[4]!];
    steps.review!.unresolved = [rawIntcGaps[0]!, rawIntcGaps[1]!, rawIntcGaps[7]!];
    const lines = buildAuditLines({ question: "", steps }, []);
    const pLines = lines.filter((l) => l.startsWith("P"));
    const tLines = lines.filter((l) => l.startsWith("T"));
    expect(pLines).toHaveLength(3); // EV/Sales + Form 4 + 10-K maturity (zero duplicates!)
    expect(tLines).toHaveLength(1); // Only the genuine Q+1 earnings event!

    // collectVerificationTargets collects unique current public gaps (excluding Q+1 future event)
    const targets = collectVerificationTargets({ steps }, {});
    expect(targets.every((t) => !t.question.includes("Q+1"))).toBe(true);
    expect(targets.length).toBe(2); // quality's Form 4 (deduped) + 10-K maturity
  });

  it("strips repetitive provenance rubber-stamp tags and isolates step-scoped FOLLOW_UP rules", () => {
    expect(
      stripProvenanceStampTags("【公司披露】【媒体转述】AMD客户端收入增长7%。[business:1]"),
    ).toBe("AMD客户端收入增长7%。[business:1]");
    expect(stripProvenanceStampTags("【自主估算】2027年收入约680亿美元。[quality:1]")).toBe(
      "2027年收入约680亿美元。[quality:1]",
    );

    // validateStepOutput automatically scrubs provenance stamp prefixes while keeping citations
    const cleaned = validateStepOutput(
      "business",
      JSON.stringify({
        company: "【公司披露】英特尔拆分产品与代工分部。[business:1]",
      }),
      {},
      { "business:1": { title: "10-Q" } },
      { company: SCOPES.business.company! },
    );
    expect(cleaned.company).toBe("英特尔拆分产品与代工分部。[business:1]");

    // Verify step-scoped FOLLOW_UP rules: quality's follow-up clause does NOT include Form 4 or product specs!
    const qualityPrompt = buildInstructions(
      "quality",
      { role: "财务估值分析师" },
      { fields: null, brief: false },
      "forward_ev_sales",
    );
    const qualityFollowUp = qualityPrompt.split("追问收敛规则：")[1] ?? "";
    expect(qualityFollowUp).toContain("采购承诺/租赁/担保逐年到期分布");
    expect(qualityFollowUp).not.toContain("Form 4");
    expect(qualityFollowUp).not.toContain("下一代规格");

    const productPrompt = buildInstructions(
      "product",
      { role: "产品与技术分析师" },
      { fields: null, brief: false },
      null,
    );
    const productFollowUp = productPrompt.split("追问收敛规则：")[1] ?? "";
    expect(productFollowUp).toContain("官方发布规格");
    expect(productFollowUp).not.toContain("Form 4");
    expect(productFollowUp).not.toContain("采购承诺");
  });

  it("annotates first-mention financial acronyms without double-expanding or adding stray CJK spaces", () => {
    const sections: ReportDoc["sections"] = [
      {
        kind: "summary",
        title: "执行摘要与仓位策略",
        text: "FY28 自主EPS较共识低4.2%，半年FCF承压，增量ROIC跌破10%，摊薄 EPS 为1.58美元。随后再次提到EPS、FCF与ROIC不再重复展开。",
        tables: [],
      },
      {
        kind: "content",
        title: "盈利质量",
        text: "扣SBC后Owner FCF回暖，且已有自由现金流（FCF）说明及每股收益（EPS）对照；按WACC 10%测算，单位TCO下降。",
        tables: [],
      },
      {
        kind: "sources",
        title: "数据来源",
        text: "[1] https://example.com/EPS-FCF-ROIC",
        tables: [],
      },
    ];

    annotateFirstAcronyms(sections);

    expect(sections[0]!.text).toContain("自主每股收益（EPS）");
    expect(sections[0]!.text).toContain("半年自由现金流（FCF）");
    expect(sections[0]!.text).toContain("增量投入资本回报率（ROIC）");
    // Second occurrence of EPS in same section stays bare
    expect(sections[0]!.text).toContain("摊薄 EPS 为1.58美元");
    expect(sections[0]!.text).toContain("不再重复展开");
    // Second section expands newly encountered SBC, Owner FCF, WACC, TCO without double-expanding FCF/EPS
    expect(sections[1]!.text).toContain("扣股权激励（SBC）后所有者自由现金流（Owner FCF）");
    expect(sections[1]!.text).toContain("已有自由现金流（FCF）说明");
    expect(sections[1]!.text).not.toContain("自由现金流（自由现金流");
    expect(sections[1]!.text).toContain("按加权平均资本成本（WACC）");
    expect(sections[1]!.text).toContain("单位总拥有成本（TCO）");
    // Sources URL untouched
    expect(sections[2]!.text).toBe("[1] https://example.com/EPS-FCF-ROIC");
  });

  it("filters out structurally unverifiable multi-vendor TCO & unreleased-spec gaps while keeping public filing gaps for verify", () => {
    // Real AMD trace unverifiable gaps -> must be filtered out of `verify`
    const amdBenchGap =
      "检索MI455X/Helios与NVIDIA Rubin、Google TPU及AWS Trainium同代平台在相同模型、精度、上下文长度和延迟约束下的第三方训练及推理吞吐、整机实测功耗与每百万token TCO，核实ROCm迁移成本及规模化部署效率。";
    const amdUnreleasedGap =
      "检索 AMD Zen 6 客户端 Medusa Point、Olympic Ridge 官方技术资料及 OEM 导入信息，核实正式制程、核心配置、量产窗口及与 Panther Lake 同功耗独立性能测试。";
    // Real ORCL trace gaps: 10-Q/earnings-call IS verifiable; standardized multi-vendor full-rack TCO is NOT
    const orclFilingGap =
      "核查最新10-Q及12月业绩电话会中监管移除合同的客户身份、金额、替代签约与退款安排，以及OpenAI、Microsoft等核心客户已公开的最低采购承诺。";
    const orclTcoGap =
      "检索OCI、CoreWeave、Azure及Google Cloud同代GB300集群在相同模型、精度、GPU数量和延迟约束下的独立实测吞吐、每百万Token能耗及含故障停机的完整TCO。";

    expect(isUnverifiablePrivateGap(amdBenchGap)).toBe(true);
    expect(isUnverifiablePrivateGap(amdUnreleasedGap)).toBe(true);
    expect(isUnverifiablePrivateGap(orclTcoGap)).toBe(true);
    expect(isUnverifiablePrivateGap(orclFilingGap)).toBe(false);

    const steps = createInitialSteps();
    steps.product!.unresolved = [amdBenchGap, amdUnreleasedGap];
    steps.business!.unresolved = [orclFilingGap];
    const targets = collectVerificationTargets({ steps }, {});
    expect(targets).toHaveLength(1);
    expect(targets[0]!.question).toContain("10-Q");
  });

  it("eliminates verify row-limit prompt drift, enforces Markdown notes in search mode, and upgrades modern table schemas", () => {
    const verifyFormatPrompt = formatRules("verify", SCOPES.verify, null);
    expect(verifyFormatPrompt).toContain("resolved(0至6行)");
    expect(verifyFormatPrompt).toContain("remaining_gaps(0至6行)");
    expect(verifyFormatPrompt).not.toContain("最多8行");

    const verifySearchPrompt = buildInstructions(
      "verify",
      { role: "核验分析师" },
      { fields: null, brief: false },
      null,
    );
    expect(verifySearchPrompt).toContain("严禁返回 JSON 对象");
    expect(verifySearchPrompt).not.toContain("最终职责：{");

    // Upgraded modern exhibit headers and fixed product.roadmap reference
    expect(SCOPES.business.segments).toContain("盈利驱动与当前判断");
    expect(SCOPES.business.segments).not.toContain("跟踪指标");
    expect(SCOPES.business.customers).toContain("履约与盈利关键风险");
    expect(SCOPES.product.comparison).toContain("竞争格局与份额/定价影响");
    expect(SCOPES.industry.capacity).toContain("供需格局与量价方向判断");
    expect(METHODS.forward_pe).toContain("product.roadmap");
    expect(METHODS.forward_pe).not.toContain("industry.roadmap");
    expect(DEFAULT_PROMPTS["step.review.strategy"]).not.toContain("要求回报买价上限");
    expect(DEFAULT_PROMPTS["step.review.strategy"]).toContain("严禁重复“以组合净资产为分母”");
    expect(DEFAULT_PROMPTS["rules.shared"]).toContain("最新季报与滚动四季（TTM）优先");
    expect(METHODS.turnaround).toContain("滚动四季 TTM");
  });

  it("injects deterministic latest_snapshot (latest quarter + TTM) into LLM context even when quarters are pruned", async () => {
    const { contextFor } = await import("../src/engine/context.js");
    const steps = createInitialSteps();
    const job: Pick<JobRecord, "start" | "symbol" | "name" | "question" | "steps"> = {
      start: "2026-12-28T08:00:00Z",
      symbol: "SPCX",
      name: "SpaceX",
      question: "评估估值与现金流",
      steps,
    };
    const data: Record<string, unknown> = {
      prices: { date: "2026-12-24", price: 155.15, currency: "USD" },
      financials: {
        currency: "USD",
        date: "2025-12-31",
        rows: [{ ...BASE_ROW, year: "2025-12-31", revenue: 18_674, cash: 24_747, shares: 13_075 }],
        quarters: [
          {
            ...BASE_ROW,
            year: "2025-09-30",
            revenue: 5_576,
            ocf: 3_769,
            capex: 6_955,
            cash: null,
            shares: null,
          },
          {
            ...BASE_ROW,
            year: "2025-12-31",
            revenue: 4_960,
            ocf: 2_665,
            capex: 6_964,
            cash: 24_747,
            debt: 23_318,
            shares: 13_075,
          },
          {
            ...BASE_ROW,
            year: "2026-03-31",
            revenue: 4_694,
            ocf: 1_047,
            capex: 10_114,
            cash: 23_675,
            debt: 30_603,
            shares: 13_075,
          },
          {
            ...BASE_ROW,
            year: "2026-06-30",
            revenue: 7_814,
            ocf: 2_419,
            capex: 19_238,
            cash: 100_009,
            debt: 39_708,
            shares: 13_176,
          },
          {
            ...BASE_ROW,
            year: "2026-09-30",
            revenue: 14_575,
            ocf: 9_631,
            capex: 19_603,
            cash: 89_855,
            debt: 39_218,
            shares: 13_579,
          },
        ],
      },
    };
    const ctx = contextFor("quality", job, data, {
      title: "test",
      kind: "search",
      depth: 1,
      status: "Pending",
      attempts: 0,
    });
    const finMat = (ctx.materials as Record<string, Record<string, unknown>>).financials!;
    const snap = finMat.latest_snapshot as Record<string, unknown>;
    expect(snap).toBeDefined();
    expect(String(snap.priority_rule)).toContain("2026-09-30");
    const lq = snap.latest_quarter as Record<string, unknown>;
    expect(lq.date).toBe("2026-09-30");
    expect(lq.annualized_revenue).toBe(58_300);
    expect(lq.revenue_qoq_pct).toBe("86.5%");
    expect(lq.revenue_yoy_pct).toBe("161.4%");
    const ttm = snap.ttm as Record<string, unknown>;
    expect(ttm.as_of).toBe("2026-09-30");
    expect(ttm.revenue).toBe(32_043);
    expect(ttm.fcf).toBe(-40_157);
    expect(ttm.cash).toBe(89_855);
    expect(ttm.vs_latest_annual_revenue_pct).toBe("71.6%");
  });
});
