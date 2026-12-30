/**
 * System settings, Prompt strategy management/switching, and grouped Prompt template editor.
 */

import { useEffect, useMemo, useState } from "preact/hooks";
import { DEFAULT_SEARCH_BUDGETS, type SearchStepKey } from "../../shared/constants.js";
import type {
  PromptSpecItem,
  PromptStrategySummary,
  SettingsResponse,
} from "../../shared/contracts.js";
import { api, type PromptStrategiesResponse, type PromptStrategyDetailResponse } from "../api.js";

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
  onStrategiesUpdated?: (next: PromptStrategiesResponse) => void;
  onNotice: (msg: string) => void;
}

export function SettingsPage({ cfg, onUpdated, onStrategiesUpdated, onNotice }: SettingsPageProps) {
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

  // Prompt strategies state
  const [strategies, setStrategies] = useState<PromptStrategySummary[] | null>(null);
  const [activeStrategyId, setActiveStrategyId] = useState<string>("");
  const [selectedStrategyId, setSelectedStrategyId] = useState<string>("");
  const [prompts, setPrompts] = useState<PromptSpecItem[] | null>(null);
  const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({});
  const [savingPrompts, setSavingPrompts] = useState(false);
  const [busyStrategy, setBusyStrategy] = useState(false);

  // Create strategy inline form
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [cloneFromId, setCloneFromId] = useState("");
  const [activateOnCreate, setActivateOnCreate] = useState(true);

  // Edit metadata inline form
  const [showEditMeta, setShowEditMeta] = useState(false);
  const [editName, setEditName] = useState("");
  const [editDescription, setEditDescription] = useState("");

  const syncDraftsFromItems = (items: PromptSpecItem[]) => {
    setPrompts(items);
    const map: Record<string, string> = {};
    for (const item of items) {
      map[item.key] = item.value;
    }
    setPromptDrafts(map);
  };

  const hasUnsavedPromptChanges = useMemo(() => {
    if (!prompts) return false;
    return prompts.some((item) => (promptDrafts[item.key] ?? item.value) !== item.value);
  }, [prompts, promptDrafts]);

  const loadStrategyDetail = async (strategyId: string) => {
    try {
      const detail = await api<PromptStrategyDetailResponse>(
        `prompt-strategies/${encodeURIComponent(strategyId)}`,
      );
      setActiveStrategyId(detail.active_id);
      setSelectedStrategyId(detail.strategy.id);
      syncDraftsFromItems(detail.items);
      setStrategies((prev) =>
        prev
          ? prev.map((s) =>
              s.id === detail.strategy.id
                ? detail.strategy
                : { ...s, active: s.id === detail.active_id },
            )
          : prev,
      );
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "加载策略 Prompt 配置失败");
    }
  };

  const loadStrategies = async (preferredSelectedId?: string) => {
    try {
      const list = await api<PromptStrategiesResponse>("prompt-strategies");
      setStrategies(list.items);
      setActiveStrategyId(list.active_id);
      onStrategiesUpdated?.(list);

      const targetId =
        preferredSelectedId && list.items.some((s) => s.id === preferredSelectedId)
          ? preferredSelectedId
          : list.active_id || list.items[0]?.id || "";
      if (targetId) {
        await loadStrategyDetail(targetId);
      }
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "加载 Prompt 策略失败");
    }
  };

  useEffect(() => {
    void loadStrategies();
  }, []);

  const selectedStrategy = useMemo(
    () => strategies?.find((s) => s.id === selectedStrategyId) ?? null,
    [strategies, selectedStrategyId],
  );

  const activeStrategy = useMemo(
    () => strategies?.find((s) => s.id === activeStrategyId) ?? null,
    [strategies, activeStrategyId],
  );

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

  const handleSelectStrategy = async (strategyId: string) => {
    if (strategyId === selectedStrategyId) return;
    if (
      hasUnsavedPromptChanges &&
      !window.confirm("当前策略存在未保存的 Prompt 修改，切换查看将丢弃未保存内容，确认继续？")
    ) {
      return;
    }
    setShowEditMeta(false);
    setPrompts(null);
    await loadStrategyDetail(strategyId);
  };

  const handleActivateStrategy = async (strategyId: string) => {
    if (busyStrategy) return;
    setBusyStrategy(true);
    try {
      const res = await api<PromptStrategyDetailResponse>(
        `prompt-strategies/${encodeURIComponent(strategyId)}/activate`,
        "POST",
      );
      setActiveStrategyId(res.active_id);
      const list = await api<PromptStrategiesResponse>("prompt-strategies");
      setStrategies(list.items);
      onStrategiesUpdated?.(list);
      if (selectedStrategyId === strategyId) {
        syncDraftsFromItems(res.items);
      }
      onNotice(`已将「${res.strategy.name}」设为前台默认策略`);
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "设置默认策略失败");
    } finally {
      setBusyStrategy(false);
    }
  };

  const openCreateForm = (cloneSource?: PromptStrategySummary) => {
    setShowEditMeta(false);
    if (cloneSource) {
      setNewName(`${cloneSource.name} 副本`);
      setNewDescription(cloneSource.description);
      setCloneFromId(cloneSource.id);
    } else {
      setNewName("");
      setNewDescription("");
      setCloneFromId("");
    }
    setActivateOnCreate(false);
    setShowCreateForm(true);
  };

  const handleCreateStrategy = async (e: Event) => {
    e.preventDefault();
    if (busyStrategy) return;
    const trimmedName = newName.trim();
    if (!trimmedName) {
      onNotice("请输入策略名称");
      return;
    }
    setBusyStrategy(true);
    try {
      const payload: Record<string, unknown> = {
        name: trimmedName,
        description: newDescription.trim(),
        activate: activateOnCreate,
      };
      if (cloneFromId) {
        payload.clone_from = cloneFromId;
      }
      const created = await api<PromptStrategyDetailResponse>("prompt-strategies", "POST", payload);
      setShowCreateForm(false);
      setNewName("");
      setNewDescription("");
      setCloneFromId("");
      onNotice(
        activateOnCreate
          ? `已创建策略「${created.strategy.name}」并设为前台默认`
          : `已创建策略「${created.strategy.name}」，现在可在前台选择使用`,
      );
      await loadStrategies(created.strategy.id);
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "创建策略失败");
    } finally {
      setBusyStrategy(false);
    }
  };

  const openEditMetaForm = () => {
    if (!selectedStrategy) return;
    setShowCreateForm(false);
    setEditName(selectedStrategy.name);
    setEditDescription(selectedStrategy.description);
    setShowEditMeta(true);
  };

  const handleSaveMeta = async (e: Event) => {
    e.preventDefault();
    if (!selectedStrategy || busyStrategy) return;
    const trimmedName = editName.trim();
    if (!trimmedName) {
      onNotice("策略名称不能为空");
      return;
    }
    setBusyStrategy(true);
    try {
      const updated = await api<PromptStrategyDetailResponse>(
        `prompt-strategies/${encodeURIComponent(selectedStrategy.id)}`,
        "PUT",
        {
          name: trimmedName,
          description: editDescription.trim(),
        },
      );
      setShowEditMeta(false);
      onNotice(`策略信息已更新为「${updated.strategy.name}」`);
      const list = await api<PromptStrategiesResponse>("prompt-strategies");
      setStrategies(list.items);
      setActiveStrategyId(list.active_id);
      onStrategiesUpdated?.(list);
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "更新策略信息失败");
    } finally {
      setBusyStrategy(false);
    }
  };

  const handleDeleteStrategy = async (strategy: PromptStrategySummary) => {
    if (strategy.builtin || busyStrategy) return;
    const confirmText = strategy.active
      ? `确认永久删除前台默认策略「${strategy.name}」？删除后将自动切回默认策略。`
      : `确认永久删除策略「${strategy.name}」及其全部 Prompt 配置？`;
    if (!window.confirm(confirmText)) return;
    setBusyStrategy(true);
    try {
      const res = await api<PromptStrategiesResponse>(
        `prompt-strategies/${encodeURIComponent(strategy.id)}`,
        "DELETE",
      );
      setShowEditMeta(false);
      setStrategies(res.items);
      setActiveStrategyId(res.active_id);
      onStrategiesUpdated?.(res);
      onNotice(
        strategy.active
          ? `已删除策略「${strategy.name}」，前台默认已切回默认策略`
          : `已删除策略「${strategy.name}」`,
      );
      await loadStrategyDetail(res.active_id);
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "删除策略失败");
    } finally {
      setBusyStrategy(false);
    }
  };

  const handleSavePrompts = async (alsoActivate = false) => {
    if (!selectedStrategyId || savingPrompts) return;
    setSavingPrompts(true);
    try {
      const updated = await api<PromptStrategyDetailResponse>(
        `prompt-strategies/${encodeURIComponent(selectedStrategyId)}`,
        "PUT",
        { overrides: promptDrafts },
      );
      syncDraftsFromItems(updated.items);
      if (alsoActivate && !updated.strategy.active) {
        await api<PromptStrategyDetailResponse>(
          `prompt-strategies/${encodeURIComponent(selectedStrategyId)}/activate`,
          "POST",
        );
      }
      const list = await api<PromptStrategiesResponse>("prompt-strategies");
      setStrategies(list.items);
      setActiveStrategyId(list.active_id);
      onStrategiesUpdated?.(list);
      onNotice(
        alsoActivate
          ? `已保存策略「${updated.strategy.name}」并设为前台默认`
          : `策略「${updated.strategy.name}」的 Prompt 配置已保存`,
      );
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "保存 Prompt 配置失败");
    } finally {
      setSavingPrompts(false);
    }
  };

  const isSelectedBuiltinPreset = Boolean(
    selectedStrategy?.builtin && selectedStrategy.id !== "default",
  );

  const handleResetPrompt = async (promptKey: string) => {
    if (!selectedStrategyId) return;
    try {
      const res = await api<PromptStrategyDetailResponse>(
        `prompt-strategies/${encodeURIComponent(selectedStrategyId)}/prompts/${encodeURIComponent(promptKey)}`,
        "DELETE",
      );
      syncDraftsFromItems(res.items);
      const list = await api<PromptStrategiesResponse>("prompt-strategies");
      setStrategies(list.items);
      onStrategiesUpdated?.(list);
      onNotice(isSelectedBuiltinPreset ? "已恢复该项预设 Prompt" : "已恢复该项默认 Prompt");
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "恢复默认失败");
    }
  };

  const handleResetAllPrompts = async () => {
    if (!selectedStrategy) return;
    const promptText = isSelectedBuiltinPreset
      ? `确认将策略「${selectedStrategy.name}」的全部 Prompt 恢复为该策略的内置预设模板？`
      : `确认将策略「${selectedStrategy.name}」的全部 Prompt 恢复为系统默认值？`;
    if (!window.confirm(promptText)) {
      return;
    }
    try {
      const res = await api<PromptStrategyDetailResponse>(
        `prompt-strategies/${encodeURIComponent(selectedStrategy.id)}/prompts`,
        "DELETE",
      );
      syncDraftsFromItems(res.items);
      const list = await api<PromptStrategiesResponse>("prompt-strategies");
      setStrategies(list.items);
      onStrategiesUpdated?.(list);
      onNotice(
        isSelectedBuiltinPreset
          ? `策略「${selectedStrategy.name}」已全部恢复内置预设 Prompt`
          : `策略「${selectedStrategy.name}」已全部恢复默认 Prompt`,
      );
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
          <h3>Prompt 策略配置</h3>
          <button
            type="button"
            class="outline"
            id="create-strategy-btn"
            disabled={busyStrategy}
            onClick={() => openCreateForm()}
          >
            + 新建策略
          </button>
        </div>
        <p>
          在此配置各个研究策略对应的整套 Prompt
          模板（通用规范、节点职责、估值方法）。新建研究时可在前台直接选择任意策略；标记为「前台默认」的策略将作为前台默认选中项。
          {activeStrategy && (
            <>
              {" "}
              前台默认：<b>{activeStrategy.name}</b>
            </>
          )}
        </p>

        {strategies === null ? (
          <p class="empty">加载 Prompt 策略…</p>
        ) : (
          <div class="strategy-grid" id="strategy-list">
            {strategies.map((s) => {
              const isSelected = s.id === selectedStrategyId;
              const isBuiltinPreset = s.builtin && s.id !== "default";
              return (
                <div
                  key={s.id}
                  class={`strategy-card${isSelected ? " selected" : ""}${s.active ? " active" : ""}`}
                >
                  <button
                    type="button"
                    class="strategy-select-btn"
                    aria-pressed={isSelected}
                    onClick={() => void handleSelectStrategy(s.id)}
                  >
                    <div class="row strategy-card-head">
                      <b class="strategy-name">{s.name}</b>
                      <div class="strategy-badges">
                        {s.active && <span class="badge Completed">前台默认</span>}
                        {isBuiltinPreset ? (
                          <span class="badge">内置预设</span>
                        ) : (
                          s.builtin && <span class="badge">系统默认</span>
                        )}
                      </div>
                    </div>
                    {s.description && <small class="strategy-desc">{s.description}</small>}
                  </button>
                  <div class="row strategy-card-foot">
                    <small>
                      {isBuiltinPreset
                        ? s.customized_count > 0
                          ? `内置预设 · 已微调 ${s.customized_count} 项`
                          : "内置预设模板"
                        : s.customized_count > 0
                          ? `已自定义 ${s.customized_count} 项`
                          : "全部使用默认模板"}
                    </small>
                    {!s.active && (
                      <button
                        type="button"
                        class="outline strategy-switch-btn"
                        disabled={busyStrategy}
                        onClick={() => void handleActivateStrategy(s.id)}
                      >
                        设为默认
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {showCreateForm && (
          <form
            class="card strategy-form"
            id="create-strategy-form"
            onSubmit={handleCreateStrategy}
          >
            <h4>新建 Prompt 策略</h4>
            <div class="grid">
              <label>
                策略名称
                <input
                  name="strategy_name"
                  maxLength={60}
                  required
                  placeholder="例如：事件驱动 / 周期反转 / 精简快评"
                  value={newName}
                  onInput={(e) => setNewName((e.currentTarget as HTMLInputElement).value)}
                />
              </label>
              <label>
                初始 Prompt 来源
                <select
                  name="clone_from"
                  value={cloneFromId}
                  onChange={(e) => setCloneFromId((e.currentTarget as HTMLSelectElement).value)}
                >
                  <option value="">系统默认模板（空白起步）</option>
                  {(strategies ?? []).map((s) => (
                    <option key={s.id} value={s.id}>
                      复制策略：{s.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label class="strategy-field">
              策略说明（选填）
              <input
                name="strategy_description"
                maxLength={200}
                placeholder="简要描述该策略的分析侧重点与适用场景（将在前台选择时展示）"
                value={newDescription}
                onInput={(e) => setNewDescription((e.currentTarget as HTMLInputElement).value)}
              />
            </label>
            <label class="strategy-check">
              <input
                type="checkbox"
                checked={activateOnCreate}
                onChange={(e) => setActivateOnCreate((e.currentTarget as HTMLInputElement).checked)}
              />{" "}
              创建后设为前台默认策略
            </label>
            <div class="strategy-form-actions">
              <button
                type="button"
                class="outline"
                onClick={() => setShowCreateForm(false)}
                disabled={busyStrategy}
              >
                取消
              </button>
              <button type="submit" class="primary" disabled={busyStrategy}>
                创建策略
              </button>
            </div>
          </form>
        )}

        {selectedStrategy && (
          <div class="strategy-editor-bar">
            <div class="row strategy-editor-head">
              <div>
                <div class="row" style={{ justifyContent: "flex-start", gap: "8px" }}>
                  <h4>正在配置：{selectedStrategy.name}</h4>
                  {selectedStrategy.active && <span class="badge Completed">前台默认</span>}
                  {hasUnsavedPromptChanges && <span class="badge Partial">有未保存修改</span>}
                </div>
                {selectedStrategy.description && <small>{selectedStrategy.description}</small>}
              </div>
              <div class="strategy-toolbar">
                {!selectedStrategy.active && (
                  <button
                    type="button"
                    class="primary"
                    disabled={busyStrategy}
                    onClick={() => void handleActivateStrategy(selectedStrategy.id)}
                  >
                    设为前台默认
                  </button>
                )}
                <button
                  type="button"
                  class="outline"
                  disabled={busyStrategy}
                  onClick={openEditMetaForm}
                >
                  编辑信息
                </button>
                <button
                  type="button"
                  class="outline"
                  disabled={busyStrategy}
                  onClick={() => openCreateForm(selectedStrategy)}
                >
                  复制策略
                </button>
                <button
                  type="button"
                  class="outline"
                  id="reset-all-prompts"
                  disabled={busyStrategy || savingPrompts}
                  onClick={() => void handleResetAllPrompts()}
                >
                  {isSelectedBuiltinPreset ? "全部恢复预设" : "全部恢复默认"}
                </button>
                {!selectedStrategy.builtin && (
                  <button
                    type="button"
                    class="outline danger"
                    disabled={busyStrategy}
                    onClick={() => void handleDeleteStrategy(selectedStrategy)}
                  >
                    删除策略
                  </button>
                )}
              </div>
            </div>

            {showEditMeta && (
              <form class="card strategy-form" onSubmit={handleSaveMeta}>
                <h4>编辑策略信息</h4>
                <div class="grid">
                  <label>
                    策略名称
                    <input
                      maxLength={60}
                      required
                      value={editName}
                      onInput={(e) => setEditName((e.currentTarget as HTMLInputElement).value)}
                    />
                  </label>
                  <label>
                    策略说明
                    <input
                      maxLength={200}
                      value={editDescription}
                      onInput={(e) =>
                        setEditDescription((e.currentTarget as HTMLInputElement).value)
                      }
                    />
                  </label>
                </div>
                <div class="strategy-form-actions">
                  <button
                    type="button"
                    class="outline"
                    onClick={() => setShowEditMeta(false)}
                    disabled={busyStrategy}
                  >
                    取消
                  </button>
                  <button type="submit" class="primary" disabled={busyStrategy}>
                    保存信息
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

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
                      {list.filter((x) => x.customized).length} / {list.length}{" "}
                      {isSelectedBuiltinPreset ? "已微调" : "已自定义"}
                    </small>
                  </summary>
                  {list.map((item) => (
                    <div key={item.key} class="prompt-card">
                      <div class="row">
                        <b>{item.label}</b>
                        <span class="grow" />
                        {item.customized && (
                          <span class="badge Completed">
                            {isSelectedBuiltinPreset ? "已微调" : "已自定义"}
                          </span>
                        )}
                        {item.customized && (
                          <button
                            type="button"
                            class="outline"
                            onClick={() => void handleResetPrompt(item.key)}
                          >
                            {isSelectedBuiltinPreset ? "恢复预设" : "恢复默认"}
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
                {selectedStrategy && !selectedStrategy.active && (
                  <button
                    type="button"
                    class="outline"
                    disabled={savingPrompts || busyStrategy}
                    onClick={() => void handleSavePrompts(true)}
                  >
                    保存并设为前台默认
                  </button>
                )}
                <button
                  type="button"
                  class="primary"
                  id="save-prompts"
                  disabled={savingPrompts}
                  onClick={() => void handleSavePrompts(false)}
                >
                  {selectedStrategy
                    ? `保存「${selectedStrategy.name}」的 Prompt`
                    : "保存 Prompt 配置"}
                </button>
              </div>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
