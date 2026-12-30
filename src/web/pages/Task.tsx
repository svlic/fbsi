/**
 * Live task monitor & workflow execution inspector.
 * Streams real-time snapshots via SSE with a 45s watchdog fallback to 10s polling,
 * displays native web_search activity, Task List vs interactive DAG Graph views,
 * step retry/cancel/resume controls, and Trace JSON download.
 */

import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { JobRecord, SearchCall, StepState } from "../../shared/contracts.js";
import {
  api,
  formatCnDate,
  ICON_PATHS,
  isActiveStatus,
  isDoneStatus,
  isSafeHttpUrl,
  jobModeLabel,
  STATUS_LABELS,
} from "../api.js";
import { DagGraph } from "../components/DagGraph.js";

function ActionIcon({ name }: { name: keyof typeof ICON_PATHS }) {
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

function StatusBadge({ status, label }: { status: string; label?: string }) {
  return <span class={`badge ${status}`}>{label ?? STATUS_LABELS[status] ?? status}</span>;
}

function RenderValue({ value }: { value: unknown }): ComponentChildren {
  if (value === null || value === undefined) return "暂无";
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) {
    return (
      <dl>
        {value.map((item, i) => (
          <div key={i} style={{ display: "contents" }}>
            <dt>{i}</dt>
            <dd>
              <RenderValue value={item} />
            </dd>
          </div>
        ))}
      </dl>
    );
  }
  return (
    <dl>
      {Object.entries(value as Record<string, unknown>).map(([k, v]) => (
        <div key={k} style={{ display: "contents" }}>
          <dt>{k}</dt>
          <dd>
            <RenderValue value={v} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function formatSearchAction(call: SearchCall): { action: string; info: string } {
  const actionMap: Record<string, string> = {
    search: "搜索",
    open_page: "打开网页",
    find_in_page: "页内查找",
  };
  const action = (call.type && actionMap[call.type]) || "联网调用";
  const parts: string[] = [];
  if (Array.isArray(call.queries)) parts.push(...call.queries.filter(Boolean));
  else if (call.query) parts.push(call.query);
  if (call.pattern) parts.push(call.pattern);
  if (call.url) parts.push(call.url);
  return { action, info: parts.join(" · ") };
}

function StepProgress({ step }: { step: StepState }) {
  const parts: string[] = [];
  if (step.units && step.units.length > 0) {
    const leaves = step.units.filter((u) => u.status !== "Partial");
    const completed = leaves.filter((u) => u.status === "Completed").length;
    parts.push(`子任务已完成 ${completed} / ${leaves.length}`);
    const deferred = step.units.filter((u) => u.deferred).length;
    if (deferred > 0) parts.push(`${deferred} 项补充核查待核实`);
  }
  if (step.requests !== undefined && step.requests !== null) {
    parts.push(`累计生成请求 ${step.requests} 次`);
  }
  if (parts.length === 0) return null;
  return <small>{parts.join(" · ")}</small>;
}

function StepExecution({ step }: { step: StepState }) {
  const units = step.units ?? [];
  const draftEntries = Object.keys(step.draft ?? {});
  return (
    <>
      {units.length > 0 && (
        <ul class="units">
          {units.map((u, idx) => {
            const depth = Math.min(6, Math.max(0, Number(u.depth) || 0));
            const notes = Array.isArray(u.notes) ? u.notes : u.notes ? [u.notes] : [];
            const badgeLabel = u.deferred
              ? "待核实"
              : u.status === "Partial"
                ? "已拆解"
                : undefined;
            return (
              <li key={`${u.title}-${idx}`} style={{ marginInlineStart: `${depth}em` }}>
                <div class="row">
                  <b class="grow">{u.title}</b>
                  <StatusBadge status={u.status} label={badgeLabel} />
                </div>
                <small>
                  {u.kind === "format" ? "格式整理" : "联网搜索"} · 尝试 {u.attempts} 次
                </small>
                {notes.filter(Boolean).map((n, ni) => (
                  <small key={ni}>{n}</small>
                ))}
                {u.error && <small class="error">{u.error}</small>}
              </li>
            );
          })}
        </ul>
      )}
      {step.unresolved && step.unresolved.length > 0 && (
        <>
          <b>待核实问题</b>
          {step.unresolved.map((q, qi) => (
            <p key={qi}>{q}</p>
          ))}
        </>
      )}
      {draftEntries.length > 0 && (
        <>
          <b>已保存的结论</b>
          <RenderValue value={step.draft} />
        </>
      )}
      {step.events && step.events.length > 0 && (
        <>
          <b>执行记录</b>
          <ol class="events">
            {step.events.map((ev, ei) => (
              <li key={ei}>{ev}</li>
            ))}
          </ol>
        </>
      )}
    </>
  );
}

function SearchActivity({ steps }: { steps: StepState[] }) {
  const turns = steps.flatMap((s) => s.rounds ?? []);
  const calls = turns.flatMap((t) => t.calls);
  const urls = new Set(turns.flatMap((t) => Object.values(t.citations).map((c) => c.url)));

  if (calls.length === 0) {
    const waiting = steps.some(
      (s) => s.actor !== "tool" && (s.status === "Running" || s.status === "Retrying"),
    );
    return waiting ? <p>等待模型返回联网记录…</p> : null;
  }

  return (
    <div class="activity">
      <div class="row">
        <b class="grow">原生联网记录</b>
        <small>
          {calls.length} 次工具调用 · {urls.size} 个引用网址
        </small>
      </div>
      {steps.map((s) =>
        (s.rounds ?? []).map((turn, i) => {
          const links = Object.entries(turn.citations);
          return (
            <details key={`web-${s.title}-${i}`}>
              <summary>
                <span class="index">第 {i + 1} 轮</span>
                <b class="grow">{s.title}</b>
                <small>
                  {turn.calls.length} 次调用 · {links.length} 条引用
                </small>
              </summary>
              {turn.calls.map((c, ci) => {
                const { action, info } = formatSearchAction(c);
                return (
                  <p key={ci}>
                    <small>
                      {action} · {c.status === "completed" ? "完成" : c.status || "状态未知"}
                    </small>{" "}
                    {info}
                  </p>
                );
              })}
              {links.map(([ref, link]) =>
                isSafeHttpUrl(link.url) ? (
                  <a key={ref} href={link.url} title={link.title} target="_blank" rel="noreferrer">
                    [{ref}] {link.title}
                  </a>
                ) : (
                  <span key={ref}>
                    [{ref}] {link.title}
                  </span>
                ),
              )}
              {turn.follow_up && <p>模型追问：{turn.follow_up}</p>}
            </details>
          );
        }),
      )}
    </div>
  );
}

function formatElapsed(startIso: string, endIso?: string | null): string {
  const startMs = Date.parse(startIso);
  const endMs = endIso ? Date.parse(endIso) : Date.now();
  const elapsed = Math.max(0, Math.floor((endMs - startMs) / 1000));
  return `${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒`;
}

export interface TaskPageProps {
  initialJob: JobRecord;
  autoRedirect: boolean;
  onRefreshRoute: () => void;
  onNotice: (msg: string) => void;
}

export function TaskPage({ initialJob, autoRedirect, onRefreshRoute, onNotice }: TaskPageProps) {
  const [job, setJob] = useState<JobRecord>(initialJob);
  const [flowView, setFlowView] = useState(false);
  const [selectedStep, setSelectedStep] = useState(
    initialJob.steps.plan ? "plan" : (Object.keys(initialJob.steps)[0] ?? ""),
  );
  const [elapsedText, setElapsedText] = useState(() =>
    formatElapsed(initialJob.start, initialJob.end),
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const infoRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setJob(initialJob);
    setElapsedText(formatElapsed(initialJob.start, initialJob.end));
  }, [initialJob]);

  useEffect(() => {
    if (autoRedirect && isDoneStatus(job.status)) {
      window.location.replace(`#report/${job.id}`);
    }
  }, [autoRedirect, job.id, job.status]);

  // Live elapsed timer & SSE + 45s watchdog -> 10s polling fallback
  useEffect(() => {
    setElapsedText(formatElapsed(job.start, job.end));
    if (!isActiveStatus(job.status)) return;

    let stopped = false;
    let watchdog: number | undefined;
    let source: EventSource | null = null;

    const clock = window.setInterval(() => {
      setElapsedText(formatElapsed(job.start, null));
    }, 1000);

    const stopAll = () => {
      stopped = true;
      window.clearInterval(clock);
      if (watchdog !== undefined) window.clearTimeout(watchdog);
      source?.close();
    };

    const applyUpdate = (next: JobRecord) => {
      if (stopped) return;
      setJob(next);
      setElapsedText(formatElapsed(next.start, next.end));
      if (!isActiveStatus(next.status)) {
        stopAll();
      }
    };

    const poll = async () => {
      try {
        const latest = await api<JobRecord>(`jobs/${job.id}`);
        applyUpdate(latest);
      } catch {
        if (!stopped) onNotice("暂时无法获取进度，将自动重试");
      }
      if (!stopped) {
        watchdog = window.setTimeout(() => void poll(), 10_000);
      }
    };

    const fallback = () => {
      if (stopped) return;
      if (watchdog !== undefined) window.clearTimeout(watchdog);
      source?.close();
      source = null;
      onNotice("实时连接中断，改为定时获取进度");
      void poll();
    };

    const heartbeat = () => {
      if (watchdog !== undefined) window.clearTimeout(watchdog);
      watchdog = window.setTimeout(fallback, 45_000);
    };

    source = new EventSource(`/api/jobs/${job.id}/events`);
    source.onmessage = (e) => {
      heartbeat();
      try {
        applyUpdate(JSON.parse(e.data) as JobRecord);
      } catch {
        // Ignore malformed frame
      }
    };
    source.addEventListener("ping", heartbeat);
    source.onerror = fallback;
    heartbeat();

    return stopAll;
  }, [job.id, job.status]);

  const handleAction = async (action: string) => {
    if (busyAction) return;
    setBusyAction(action);
    try {
      await api(`jobs/${job.id}/${action}`, "POST");
      if (action === "cancel" || autoRedirect) {
        onRefreshRoute();
      } else {
        window.location.hash = `live/${job.id}`;
      }
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusyAction(null);
    }
  };

  const steps = job.steps;
  const stepEntries = Object.entries(steps);
  const stepList = Object.values(steps);
  const running = isActiveStatus(job.status);
  const doneCount = stepList.filter((s) => isDoneStatus(s.status)).length;
  const activeTitles = stepList
    .filter((s) => s.status === "Running" || s.status === "Retrying")
    .map((s) => s.title)
    .join(" · ");
  const hasLegacyNews = Boolean(steps.news);

  const renderStepInfo = (key: string) => {
    const s = steps[key];
    if (!s) return null;
    const canRetryStep =
      !job.mock &&
      !running &&
      (s.status === "Partial" || s.status === "Failed" || s.status === "Cancelled");
    const retryAction = `retry?step=${encodeURIComponent(key)}`;
    return (
      <div class="info" ref={flowView ? infoRef : undefined}>
        <b>{s.title}</b> · {s.role} · 尝试 {s.attempts} 次{flowView && <StepProgress step={s} />}
        <p>
          {formatCnDate(s.start)} → {formatCnDate(s.end)}
        </p>
        {s.deps.length > 0 && <div>依赖：{s.deps.map((d) => steps[d]?.title ?? d).join("、")}</div>}
        {s.sources && s.sources.length > 0 && <p>{s.sources.join("；")}</p>}
        {s.advisories && s.advisories.length > 0 && (
          <div class="advisories">
            <b>数据口径提示</b>
            <ul>
              {s.advisories.map((note, ai) => (
                <li key={ai}>
                  <small>{note}</small>
                </li>
              ))}
            </ul>
          </div>
        )}
        {s.error && <p class="error">{s.error}</p>}
        {canRetryStep && (
          <button
            type="button"
            class="outline"
            disabled={busyAction !== null}
            onClick={() => void handleAction(retryAction)}
          >
            重试此项与下游任务
          </button>
        )}
        <StepExecution step={s} />
        {s.result &&
          (key === "report" ? (
            <a href={`#report/${job.id}`}>阅读报告</a>
          ) : (
            <RenderValue value={s.result} />
          ))}
      </div>
    );
  };

  return (
    <div class="page work">
      <div class="row">
        <div>
          <div class="eyebrow">
            {jobModeLabel(job)}
            {job.strategy_name ? ` · 策略：${job.strategy_name}` : ""}
          </div>
          <h1>
            {job.symbol}　{job.name}
          </h1>
        </div>
        <div class="row" style={{ gap: "10px" }}>
          <a
            class="outline"
            href={`/api/jobs/${job.id}/trace`}
            download={`${job.symbol}-${job.id}-trace.json`}
            title="下载离线回放 Trace JSON"
          >
            <ActionIcon name="download" />
            Trace JSON
          </a>
          {isDoneStatus(job.status) ? (
            <a class="primary" href={`#report/${job.id}`}>
              阅读报告 <ActionIcon name="arrow" />
            </a>
          ) : job.mock ? null : (
            <button
              type="button"
              class="outline"
              disabled={busyAction !== null}
              onClick={() => void handleAction(running ? "cancel" : "retry")}
            >
              {running ? "取消研究" : "恢复研究"}
            </button>
          )}
        </div>
      </div>

      <p>{job.question || "综合研究"}</p>

      <div class="card summary">
        <div class="row">
          <StatusBadge status={job.status} />
          <b class="grow">{activeTitles || "研究进度"}</b>
          {doneCount} / {stepList.length}
        </div>
        <progress max={stepList.length} value={doneCount} />
        <small>
          用时 <span id="clock">{elapsedText}</span>
        </small>
        {job.previous_report && (
          <p>
            本次刷新尚未生成新报告。
            <a href={`#previous/${job.id}`}>查看刷新前的报告</a>
          </p>
        )}
        {job.error && <p class="error">{job.error}</p>}
        {stepList
          .filter(
            (s) =>
              ["Running", "Retrying", "Failed", "Cancelled", "Partial"].includes(s.status) &&
              (!job.error || s.error !== job.error || Boolean(s.units?.length)),
          )
          .map((s) => {
            const current = s.units?.find((u) => u.status === "Running" || u.status === "Retrying");
            const latest = s.events?.at(-1);
            const errMsg = s.error || s.units?.find((u) => u.status === "Failed")?.error;
            return (
              <div key={s.title}>
                {current && (
                  <small>
                    {s.title} · {current.title}
                  </small>
                )}
                {latest && !errMsg && (
                  <small>
                    {s.title}：{latest}
                  </small>
                )}
                {errMsg && (
                  <p class="error">
                    {s.title}：{errMsg}
                  </p>
                )}
              </div>
            );
          })}
        {hasLegacyNews && !isDoneStatus(job.status) && <p>旧版研究恢复时将重新执行全部步骤。</p>}
        {!job.mock && !running && job.status !== "Completed" && (
          <p>恢复研究或重试任务可能产生新的费用。</p>
        )}
        {!job.mock && !hasLegacyNews && <SearchActivity steps={stepList} />}
      </div>

      <div class="row tabs">
        <h3>执行详情</h3>
        <div>
          <button type="button" class={!flowView ? "on" : ""} onClick={() => setFlowView(false)}>
            任务列表
          </button>
          <button type="button" class={flowView ? "on" : ""} onClick={() => setFlowView(true)}>
            工作流
          </button>
        </div>
      </div>

      {flowView ? (
        <>
          <DagGraph
            steps={steps}
            selected={selectedStep}
            onSelect={(key) => {
              setSelectedStep(key);
              window.setTimeout(() => {
                infoRef.current?.scrollIntoView({ block: "nearest" });
              }, 0);
            }}
          />
          {renderStepInfo(selectedStep)}
        </>
      ) : (
        stepEntries.map(([key, s], idx) => (
          <details key={key} id={key}>
            <summary>
              <span class="index">{String(idx + 1).padStart(2, "0")}</span>
              <span class="grow">
                <b>{s.title}</b>
                <StepProgress step={s} />
              </span>
              <span class="role">{s.role}</span>
              <StatusBadge status={s.status} />
            </summary>
            {renderStepInfo(key)}
          </details>
        ))
      )}
    </div>
  );
}
