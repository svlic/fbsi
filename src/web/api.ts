/**
 * Shared frontend API client, status helpers, formatting utilities, and SVG icons.
 */

import { ACTIVE_STATUSES, DONE_STATUSES } from "../shared/constants.js";
import type { JobSummary, PromptSpecItem, PromptStrategySummary } from "../shared/contracts.js";

export interface PromptStrategiesResponse {
  active_id: string;
  items: PromptStrategySummary[];
}

export interface PromptStrategyDetailResponse {
  active_id: string;
  strategy: PromptStrategySummary;
  items: PromptSpecItem[];
}

export interface SearchResultItem {
  symbol: string;
  name: string;
  market: string | null;
}

export interface ResearchDraft {
  symbol: string;
  question: string;
  strategyId?: string;
}

export const STATUS_LABELS: Readonly<Record<string, string>> = {
  Pending: "待执行",
  Running: "执行中",
  Retrying: "重试中",
  Completed: "已完成",
  Failed: "失败",
  Partial: "部分完成",
  Cancelled: "已取消",
};

export function isDoneStatus(status: string): boolean {
  return (DONE_STATUSES as readonly string[]).includes(status);
}

export function isActiveStatus(status: string): boolean {
  return (ACTIVE_STATUSES as readonly string[]).includes(status);
}

export function formatCnDate(iso?: string | null): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString("zh-CN", {
    hour12: false,
    timeZone: "Asia/Shanghai",
  });
}

export function jobModeLabel(job: Pick<JobSummary, "mock">): string {
  return job.mock ? "模拟数据" : "Yahoo Finance";
}

export function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export async function api<T>(
  path: string,
  method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
  data?: unknown,
): Promise<T> {
  const init: RequestInit = {
    method,
    headers: { "Content-Type": "application/json" },
  };
  if (method === "GET") {
    init.cache = "no-store";
    if (typeof AbortSignal !== "undefined" && "timeout" in AbortSignal) {
      init.signal = AbortSignal.timeout(30_000);
    }
  }
  if (data !== undefined) {
    init.body = JSON.stringify(data);
  }
  const response = await fetch(`/api/${path}`, init);
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as { detail?: string };
    throw new Error(payload.detail || "服务暂时不可用");
  }
  return (await response.json()) as T;
}

export const ICON_PATHS = {
  search: "M17 17l5 5 M19 10.5a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0",
  arrow: "M4 12h16m-7-7 7 7-7 7",
  history: "M3 4v6h6 M3 10a9 9 0 1 1 1 7 M12 7v5l4 2",
  moon: "M21 14A9 9 0 0 1 10 3 9 9 0 1 0 21 14Z",
  sun: "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0",
  gear: "M10 2h4l1 3 2 1 3-.5 2 4-2 2v2l2 2-2 4-3-.5-2 1-1 2h-4l-1-2-2-1-3 .5-2-4 2-2v-2l-2-2 2-4L7 6l2-1Z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0",
  doc: "M5 2h9l5 5v15H5Z M14 2v6h5 M9 12h6m-6 4h5",
  plus: "M4 12h16M12 4v16",
  print:
    "M6 9V3h12v6M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M6 14h12v7H6z",
  download: "M12 3v12m0 0-4-4m4 4 4-4M4 19h16",
} as const;

export type IconName = keyof typeof ICON_PATHS;
