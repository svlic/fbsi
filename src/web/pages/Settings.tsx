/**
 * System settings & grouped Prompt template overrides editor.
 */

import { useEffect, useState } from "preact/hooks";
import { DEFAULT_SEARCH_BUDGETS, type SearchStepKey } from "../../shared/constants.js";
import type { PromptSpecItem, SettingsResponse } from "../../shared/contracts.js";
import { api } from "../api.js";

const BUDGET_FIELDS: Array<{ key: SearchStepKey; label: string }> = [
  { key: "plan", label: "规划 (plan)" },
  { key: "business", label: "业务 (business)" },
  { key: "product", label: "产品 (product)" },
  { key: "industry", label: "行业 (industry)" },
  { key: "quality", label: "财务 (quality)" },
  { key: "verify", label: "核验 (verify)" },
  { key: "review", label: "终审 (review)" },
];

export interface SettingsPageProps {
  cfg: SettingsResponse;
  onUpdated: (next: SettingsResponse) => void;
  onNotice: (msg: string) => void;
}

export function SettingsPage({ cfg, onUpdated, onNotice }: SettingsPageProps) {
  const [base, setBase] = useState(cfg.base ?? "");
  const [model, setModel] = useState(cfg.model ?? "");
  const [key, setKey] = useState("");
  const [clear, setClear] = useState(false);
  const [concurrency, setConcurrency] = useState(cfg.concurrency);
  const [timeout, setTimeoutVal] = useState(cfg.timeout);
  const [retries, setRetries] = useState(cfg.retries);
  const [maxDepth, setMaxDepth] = useState(cfg.max_depth);
  const [budgets, setBudgets] = useState<Record<SearchStepKey, number>>({
    ...DEFAULT_SEARCH_BUDGETS,
    ...(cfg.search_budgets ?? {}),
  });
  const [background, setBackground] = useState(Boolean(cfg.background));
  const [includeCandles, setIncludeCandles] = useState(Boolean(cfg.include_candles));
  const [saving, setSaving] = useState(false);

  const [prompts, setPrompts] = useState<PromptSpecItem[] | null>(null);
  const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({});
  const [savingPrompts, setSavingPrompts] = useState(false);

  const loadPrompts = async () => {
    try {
      const data = await api<{ items: PromptSpecItem[] }>("prompts");
      setPrompts(data.items);
      const map: Record<string, string> = {};
      for (const item of data.items) {
        map[item.key] = item.value;
      }
      setPromptDrafts(map);
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "加载 Prompt 配置失败");
    }
  };

  useEffect(() => {
    void loadPrompts();
  }, []);

  const handleSaveSettings = async (e: Event) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      const next = await api<SettingsResponse>("settings", "PUT", {
        base: base.trim() ? base.trim() : null,
        model: model.trim(),
        key,
        clear,
        concurrency: Number(concurrency),
        timeout: Number(timeout),
        retries: Number(retries),
        max_depth: Number(maxDepth),
        search_budgets: {
          plan: Number(budgets.plan),
          business: Number(budgets.business),
          product: Number(budgets.product),
          industry: Number(budgets.industry),
          quality: Number(budgets.quality),
          verify: Number(budgets.verify),
          review: Number(budgets.review),
        },
        background,
        include_candles: includeCandles,
      });
      onUpdated(next);
      onNotice("设置已保存");
      window.location.hash = "home";
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "保存设置失败");
    } finally {
      setSaving(false);
    }
  };

  const handleSavePrompts = async () => {
    if (savingPrompts) return;
    setSavingPrompts(true);
    try {
      await api("prompts", "PUT", { overrides: promptDrafts });
      onNotice("Prompt 配置已保存");
      await loadPrompts();
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "保存 Prompt 配置失败");
    } finally {
      setSavingPrompts(false);
    }
  };

  const handleResetPrompt = async (promptKey: string) => {
    try {
      await api(`prompts/${encodeURIComponent(promptKey)}`, "DELETE");
      onNotice("已恢复该项默认 Prompt");
      await loadPrompts();
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "恢复默认失败");
    }
  };

  const handleResetAllPrompts = async () => {
    if (!window.confirm("确认将全部 Prompt 恢复为系统默认值？")) return;
    try {
      await api("prompts", "DELETE");
      onNotice("已全部恢复默认 Prompt");
      await loadPrompts();
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "全部恢复默认失败");
    }
  };

  const groupedPrompts = new Map<string, PromptSpecItem[]>();
  for (const item of prompts ?? []) {
    const list = groupedPrompts.get(item.group) ?? [];
    list.push(item);
    groupedPrompts.set(item.group, list);
  }

  return (
    <div class="page">
      <h1>系统设置</h1>
      <form id="settings" onSubmit={handleSaveSettings}>
        <h3>自定义 OpenAI 兼容接口</h3>
        <div class="grid model-service">
          <label>
            Base URL
            <input
              name="base"
              type="url"
              placeholder="https://example.com/v1"
              value={base}
              onInput={(e) => setBase((e.currentTarget as HTMLInputElement).value)}
            />
          </label>
          <label>
            模型名称
            <input
              name="model"
              placeholder="输入接口提供的模型 ID"
              value={model}
              onInput={(e) => setModel((e.currentTarget as HTMLInputElement).value)}
            />
          </label>
          <label>
            API Key
            <input
              name="key"
              type="password"
              autocomplete="new-password"
              placeholder={cfg.configured ? "已设置，留空保留" : "仅保存在服务端"}
              value={key}
              onInput={(e) => setKey((e.currentTarget as HTMLInputElement).value)}
            />
          </label>
        </div>

        <p>
          {cfg.configured ? (
            <>
              更换地址需重新填写密钥。
              <label>
                <input
                  type="checkbox"
                  name="clear"
                  checked={clear}
                  onChange={(e) => setClear((e.currentTarget as HTMLInputElement).checked)}
                />{" "}
                清除已存密钥
              </label>
            </>
          ) : (
            "填写以上三项并保存后即可开始研究。"
          )}
        </p>
        <p>
          所有角色共用此模型。研究要求和材料会发给模型服务。研究时会检查 /responses 的原生
          web_search 调用和网页引用，无法核验时停止生成报告。保存设置不会测试联网。
        </p>

        <h3>执行设置</h3>
        <div class="grid">
          <label>
            并发数
            <input
              name="concurrency"
              type="number"
              min={1}
              max={6}
              required
              value={concurrency}
              onInput={(e) => setConcurrency(Number((e.currentTarget as HTMLInputElement).value))}
            />
          </label>
          <label>
            单次请求时限（秒）
            <input
              name="timeout"
              type="number"
              min={5}
              max={600}
              required
              value={timeout}
              onInput={(e) => setTimeoutVal(Number((e.currentTarget as HTMLInputElement).value))}
            />
          </label>
          <label>
            自动重试次数
            <input
              name="retries"
              type="number"
              min={0}
              max={4}
              required
              value={retries}
              onInput={(e) => setRetries(Number((e.currentTarget as HTMLInputElement).value))}
            />
          </label>
          <label>
            追问最大深度
            <input
              name="max_depth"
              type="number"
              min={0}
              max={2}
              required
              value={maxDepth}
              onInput={(e) => setMaxDepth(Number((e.currentTarget as HTMLInputElement).value))}
            />
          </label>
        </div>

        <h3>节点搜索轮次预算（Token 控制）</h3>
        <div class="grid">
          {BUDGET_FIELDS.map(({ key: stepKey, label }) => (
            <label key={stepKey}>
              {label}
              <input
                name={`budget_${stepKey}`}
                type="number"
                min={1}
                max={8}
                required
                value={budgets[stepKey]}
                onInput={(e) => {
                  const val = Number((e.currentTarget as HTMLInputElement).value);
                  setBudgets((prev) => ({ ...prev, [stepKey]: val }));
                }}
              />
            </label>
          ))}
        </div>
        <small>
          限制每个节点最多发起的联网轮次；降低预算与追问深度可显著节省生产 Token
          并减少冗余待核实项。
        </small>

        <p>
          <label>
            <input
              type="checkbox"
              name="background"
              checked={background}
              onChange={(e) => setBackground((e.currentTarget as HTMLInputElement).checked)}
            />{" "}
            启用后台生成
          </label>
        </p>
        <small>
          仅当供应商的 Responses 接口同时支持 background 和 store
          时才能启用。启用后，供应商将保存请求和响应数据，单次请求时限为后台轮询窗口。关闭时发送
          store: false。
        </small>

        <p>
          <label>
            <input
              type="checkbox"
              name="include_candles"
              checked={includeCandles}
              onChange={(e) => setIncludeCandles((e.currentTarget as HTMLInputElement).checked)}
            />{" "}
            在量价章节附加近期 20 日 K 线图
          </label>
        </p>

        <button type="submit" class="primary" disabled={saving}>
          保存设置
        </button>
      </form>

      <section id="prompts-panel" class="prompts-panel">
        <div class="row">
          <h3>Prompt 模板配置</h3>
          <button
            type="button"
            class="outline"
            id="reset-all-prompts"
            onClick={() => void handleResetAllPrompts()}
          >
            全部恢复默认
          </button>
        </div>
        <p>
          所有研究节点与估值方法的 Prompt
          均可在线调整，留空或点击恢复默认将回退系统内置模板。保存后对新发起或恢复的研究立即生效。
        </p>
        <div id="prompts-list">
          {prompts === null ? (
            <p class="empty">加载 Prompt 配置…</p>
          ) : (
            <>
              {Array.from(groupedPrompts.entries()).map(([group, list]) => (
                <details key={group} class="prompt-group" open={group === "通用规范"}>
                  <summary>
                    <b class="grow">{group}</b>
                    <small>
                      {list.filter((x) => x.customized).length} / {list.length} 已自定义
                    </small>
                  </summary>
                  {list.map((item) => (
                    <div key={item.key} class="prompt-card">
                      <div class="row">
                        <b>{item.label}</b>
                        <span class="grow" />
                        {item.customized && <span class="badge Completed">已自定义</span>}
                        {item.customized && (
                          <button
                            type="button"
                            class="outline"
                            onClick={() => void handleResetPrompt(item.key)}
                          >
                            恢复默认
                          </button>
                        )}
                      </div>
                      <small>
                        {item.description}（<code>{item.key}</code>）
                      </small>
                      <textarea
                        maxLength={4000}
                        rows={3}
                        value={promptDrafts[item.key] ?? item.value}
                        onInput={(e) => {
                          const val = (e.currentTarget as HTMLTextAreaElement).value;
                          setPromptDrafts((prev) => ({ ...prev, [item.key]: val }));
                        }}
                      />
                    </div>
                  ))}
                </details>
              ))}
              <div class="prompt-actions">
                <button
                  type="button"
                  class="primary"
                  id="save-prompts"
                  disabled={savingPrompts}
                  onClick={() => void handleSavePrompts()}
                >
                  保存 Prompt 配置
                </button>
              </div>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
