/**
 * Home page: Fibonacci sphere visual backdrop, stock search autocomplete with
 * multi-line paste support, example picks, and recent research list.
 */

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  JobSummary,
  PromptStrategySummary,
  SettingsResponse,
} from "../../shared/contracts.js";
import {
  api,
  formatCnDate,
  ICON_PATHS,
  isDoneStatus,
  jobModeLabel,
  type ResearchDraft,
  type SearchResultItem,
  STATUS_LABELS,
} from "../api.js";

const EXAMPLES = [
  { symbol: "NVDA", label: "NVDA 英伟达" },
  { symbol: "MU", label: "MU 美光科技" },
  { symbol: "AAPL", label: "AAPL 苹果" },
  { symbol: "0700.HK", label: "0700.HK 腾讯" },
] as const;

interface SphereDot {
  cx: string;
  cy: string;
  r: string;
  opacity: string;
}

function FibonacciSphere() {
  const dots = useMemo<SphereDot[]>(() => {
    const out: SphereDot[] = [];
    const count = 1400;
    const tilt = 0.42;
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);
    for (let i = 0; i < count; i++) {
      const y = 1 - (2 * (i + 0.5)) / count;
      const r = Math.sqrt(1 - y * y);
      const a = i * 2.39996;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const y2 = y * cosT - z * sinT;
      const z2 = y * sinT + z * cosT;
      const wobble = 1 + 0.06 * Math.sin(3 * a + 5 * y);
      out.push({
        cx: (200 + 180 * x * wobble).toFixed(1),
        cy: (200 + 180 * y2 * wobble).toFixed(1),
        r: (0.6 + 0.65 * (z2 + 1)).toFixed(2),
        opacity: (0.2 + 0.8 * ((z2 + 1) / 2)).toFixed(2),
      });
    }
    return out;
  }, []);

  return (
    <svg class="land" viewBox="0 0 400 400" aria-hidden="true">
      {dots.map((d, idx) => (
        <circle key={idx} cx={d.cx} cy={d.cy} r={d.r} opacity={d.opacity} />
      ))}
    </svg>
  );
}

function SvgIcon({ name }: { name: keyof typeof ICON_PATHS }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

export interface HomePageProps {
  cfg: SettingsResponse;
  strategies: PromptStrategySummary[];
  defaultStrategyId: string;
  jobs: JobSummary[];
  draft: ResearchDraft | null;
  onConsumeDraft: () => void;
  onNotice: (msg: string) => void;
}

export function HomePage({
  cfg,
  strategies,
  defaultStrategyId,
  jobs,
  draft,
  onConsumeDraft,
  onNotice,
}: HomePageProps) {
  const [symbol, setSymbol] = useState(draft?.symbol ?? "");
  const [question, setQuestion] = useState(draft?.question ?? "");
  const [selectedStrategyId, setSelectedStrategyId] = useState(
    draft?.strategyId || defaultStrategyId || strategies[0]?.id || "",
  );
  const [matchText, setMatchText] = useState("");
  const [choices, setChoices] = useState<SearchResultItem[]>([]);
  const [noMatch, setNoMatch] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const delayRef = useRef<number | undefined>(undefined);
  const latestQueryRef = useRef(symbol);
  const questionRef = useRef<HTMLTextAreaElement>(null);

  latestQueryRef.current = symbol;

  useEffect(() => {
    if (strategies.length === 0) return;
    if (!selectedStrategyId || !strategies.some((s) => s.id === selectedStrategyId)) {
      setSelectedStrategyId(defaultStrategyId || strategies[0]!.id);
    }
  }, [strategies, defaultStrategyId, selectedStrategyId]);

  const selectedStrategy = useMemo(
    () => strategies.find((s) => s.id === selectedStrategyId) ?? strategies[0] ?? null,
    [strategies, selectedStrategyId],
  );

  const choose = (item: SearchResultItem) => {
    setSymbol(item.symbol);
    setMatchText(`${item.name} · ${item.market ?? "—"}`);
    setChoices([]);
    setNoMatch(false);
  };

  const lookup = async (rawText: string, submit = false): Promise<SearchResultItem | undefined> => {
    const text = rawText.trim();
    if (!text) return undefined;
    try {
      const results = await api<SearchResultItem[]>(`search?q=${encodeURIComponent(text)}`);
      if (text !== latestQueryRef.current.trim()) return undefined;
      const exact = results.filter((x) => x.symbol === text.toUpperCase());
      if (exact.length === 1 || (results.length === 1 && submit)) {
        const picked = exact[0] ?? results[0];
        choose(picked);
        return picked;
      }
      setChoices(results);
      setNoMatch(results.length === 0);
      if (submit && results.length > 0) {
        onNotice("请确认证券");
      }
      return undefined;
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "证券查询失败");
      return undefined;
    }
  };

  useEffect(() => {
    if (draft) {
      const sym = draft.symbol;
      if (draft.strategyId) {
        setSelectedStrategyId(draft.strategyId);
      }
      onConsumeDraft();
      if (sym) {
        void lookup(sym, false);
      }
    }
    return () => {
      if (delayRef.current) window.clearTimeout(delayRef.current);
    };
  }, []);

  const handleSymbolInput = (value: string) => {
    setSymbol(value);
    setMatchText("");
    setChoices([]);
    setNoMatch(false);
    if (delayRef.current) window.clearTimeout(delayRef.current);
    delayRef.current = window.setTimeout(() => {
      void lookup(value, false);
    }, 300);
  };

  const handlePaste = (e: ClipboardEvent) => {
    const pasted = e.clipboardData?.getData("text") ?? "";
    const [first, ...rest] = pasted.trim().split(/\r?\n/);
    if (rest.length > 0) {
      e.preventDefault();
      setQuestion(rest.join("\n"));
      handleSymbolInput(first);
    }
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (delayRef.current) window.clearTimeout(delayRef.current);
    if (!cfg.configured) {
      onNotice("模型服务暂未配置，暂无法开始研究");
      return;
    }
    if (submitting) return;
    setSubmitting(true);
    try {
      const picked = await lookup(symbol, true);
      if (!picked) return;
      const result = await api<{ id: string }>("jobs", "POST", {
        symbol: picked.symbol,
        question,
        ...(selectedStrategyId ? { strategy_id: selectedStrategyId } : {}),
      });
      window.location.hash = `live/${result.id}`;
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "发起研究失败");
    } finally {
      setSubmitting(false);
    }
  };

  const recent = jobs.slice(0, 4);

  return (
    <>
      <FibonacciSphere />
      <div class="home">
        <div class="intro">
          <div class="eyebrow">FBSUPERINTELLIGENCE · AI EQUITY RESEARCH</div>
          <h1>股票深度研究</h1>
          <p>从公司基本面到市场预期，生成一份可追溯的投资研报</p>
        </div>

        <form id="query" class="card" onSubmit={handleSubmit}>
          <div class="symbol">
            <SvgIcon name="search" />
            <input
              id="symbol"
              aria-label="股票代码或公司名称"
              autocomplete="off"
              required
              placeholder="输入股票代码或公司名称"
              value={symbol}
              onInput={(e) => handleSymbolInput((e.currentTarget as HTMLInputElement).value)}
              onPaste={handlePaste}
            />
            <span id="match">{matchText}</span>
          </div>
          <div id="options">
            {choices.map((x) => (
              <button key={x.symbol} type="button" onClick={() => choose(x)}>
                {x.symbol}　{x.name} · {x.market ?? "—"}
              </button>
            ))}
            {noMatch && <p>未找到证券</p>}
          </div>
          <textarea
            id="question"
            ref={questionRef}
            maxLength={2000}
            aria-label="补充研究要求"
            placeholder="补充研究要求（选填），例如：未来三年的增长能否支撑当前估值？"
            value={question}
            onInput={(e) => setQuestion((e.currentTarget as HTMLTextAreaElement).value)}
          />
          {strategies.length > 0 && (
            <fieldset class="strategy-picker" id="strategy-picker">
              <div class="row strategy-picker-head">
                <span class="strategy-picker-label">研究策略</span>
              </div>
              <div class="strategy-pills">
                {strategies.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    class={`strategy-option${selectedStrategyId === s.id ? " on" : ""}`}
                    aria-pressed={selectedStrategyId === s.id}
                    onClick={() => setSelectedStrategyId(s.id)}
                  >
                    {s.name}
                  </button>
                ))}
              </div>
              {selectedStrategy?.description && (
                <small class="strategy-picker-desc">{selectedStrategy.description}</small>
              )}
            </fieldset>
          )}
          <div class="row">
            <small>
              {cfg.configured ? "各角色独立联网，多轮搜索可能产生额外费用" : "当前模型服务暂未配置"}
            </small>
            <button type="submit" class="primary" disabled={submitting}>
              开始研究 <SvgIcon name="arrow" />
            </button>
          </div>
        </form>

        <div class="examples">
          试一试{" "}
          {EXAMPLES.map((item) => (
            <button
              key={item.symbol}
              type="button"
              onClick={() => {
                setSymbol(item.symbol);
                setMatchText("");
                setChoices([]);
                setNoMatch(false);
                void lookup(item.symbol, false);
                questionRef.current?.focus();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div class="row recent">
          <h3>
            <SvgIcon name="history" />
            最近研究
          </h3>
          <a href="#history">
            查看全部 <SvgIcon name="arrow" />
          </a>
        </div>

        {recent.length > 0 ? (
          recent.map((j) => (
            <div key={j.id} class="record">
              <a href={`#${isDoneStatus(j.status) ? "report" : "task"}/${j.id}`} class="grow">
                <span class="file">
                  <SvgIcon name="doc" />
                </span>
                <div class="grow">
                  <b>{j.symbol}</b>　{j.name}
                  <small>
                    {formatCnDate(j.end || j.start)} · {jobModeLabel(j)}
                    {j.strategy_name ? ` · ${j.strategy_name}` : ""}
                  </small>
                </div>
                <span class={`badge ${j.status}`}>{STATUS_LABELS[j.status] ?? j.status}</span>
              </a>
            </div>
          ))
        ) : (
          <div class="empty">
            <SvgIcon name="doc" />
            开始首次研究后，报告将显示在这里
          </div>
        )}
      </div>
    </>
  );
}
