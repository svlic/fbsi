/**
 * Research history page with symbol/name filtering, chronological sorting,
 * process inspection, re-research (redo), and deletion.
 */

import { useMemo, useState } from "preact/hooks";
import type { JobSummary } from "../../shared/contracts.js";
import {
  api,
  formatCnDate,
  ICON_PATHS,
  isDoneStatus,
  jobModeLabel,
  STATUS_LABELS,
} from "../api.js";

function DocIcon() {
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
      <path d={ICON_PATHS.doc} />
    </svg>
  );
}

export interface HistoryPageProps {
  jobs: JobSummary[];
  initialFilter?: string;
  onRedo: (job: JobSummary) => void;
  onDeleted: (jobId: string) => void;
  onNotice: (msg: string) => void;
}

export function HistoryPage({
  jobs,
  initialFilter = "",
  onRedo,
  onDeleted,
  onNotice,
}: HistoryPageProps) {
  const [filter, setFilter] = useState(initialFilter);
  const [oldestFirst, setOldestFirst] = useState(false);

  const filtered = useMemo(() => {
    const query = filter.trim().toUpperCase();
    return jobs
      .filter((j) => `${j.symbol} ${j.name}`.toUpperCase().includes(query))
      .sort((a, b) => {
        const dir = oldestFirst ? 1 : -1;
        return dir * (a.end || a.start).localeCompare(b.end || b.start);
      });
  }, [jobs, filter, oldestFirst]);

  const handleDelete = async (jobId: string) => {
    if (!window.confirm("永久删除这份研究及报告？")) return;
    try {
      await api(`jobs/${jobId}`, "DELETE");
      onDeleted(jobId);
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "删除失败");
    }
  };

  return (
    <div class="page">
      <h1>研究历史</h1>
      <div class="row filters">
        <input
          aria-label="搜索历史"
          placeholder="股票代码或公司名称"
          value={filter}
          onInput={(e) => setFilter((e.currentTarget as HTMLInputElement).value)}
        />
        <select
          aria-label="日期排序"
          value={oldestFirst ? "asc" : "desc"}
          onChange={(e) => setOldestFirst((e.currentTarget as HTMLSelectElement).value === "asc")}
        >
          <option value="desc">最新优先</option>
          <option value="asc">最早优先</option>
        </select>
      </div>

      <div id="rows">
        {filtered.length > 0 ? (
          filtered.map((j) => (
            <div key={j.id} class="record">
              <a href={`#${isDoneStatus(j.status) ? "report" : "task"}/${j.id}`} class="grow">
                <span class="file">
                  <DocIcon />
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
              <a href={`#task/${j.id}`}>过程</a>
              <button type="button" onClick={() => onRedo(j)}>
                复研
              </button>
              <button type="button" onClick={() => void handleDelete(j.id)}>
                删除
              </button>
            </div>
          ))
        ) : (
          <div class="empty">
            <DocIcon />
            没有符合条件的记录
          </div>
        )}
      </div>
    </div>
  );
}
