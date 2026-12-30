/**
 * FBSI (FBSuperintelligence) Preact SPA entry point & hash router.
 */

import { render } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { BRAND_FULL } from "../shared/constants.js";
import type {
  JobRecord,
  JobSummary,
  PromptStrategySummary,
  SettingsResponse,
} from "../shared/contracts.js";
import {
  api,
  ICON_PATHS,
  type IconName,
  isActiveStatus,
  isDoneStatus,
  type PromptStrategiesResponse,
  type ResearchDraft,
} from "./api.js";
import { HistoryPage } from "./pages/History.js";
import { HomePage } from "./pages/Home.js";
import { ReportPage } from "./pages/Report.js";
import { SettingsPage } from "./pages/Settings.js";
import { TaskPage } from "./pages/Task.js";

function NavIcon({ name }: { name: IconName }) {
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

interface ParsedRoute {
  page: string;
  param: string;
}

function parseHash(): ParsedRoute {
  const raw = window.location.hash.replace(/^#/, "");
  const [page = "home", param = ""] = raw.split("/");
  return { page: page || "home", param: decodeURIComponent(param) };
}

function App() {
  const [routeState, setRouteState] = useState<ParsedRoute>(parseHash);
  const [reloadTick, setReloadTick] = useState(0);
  const [cfg, setCfg] = useState<SettingsResponse | null>(null);
  const [activeStrategy, setActiveStrategy] = useState<PromptStrategySummary | null>(null);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [activeJob, setActiveJob] = useState<JobRecord | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);
  const [loadingJob, setLoadingJob] = useState(false);
  const [offline, setOffline] = useState(false);
  const [draft, setDraft] = useState<ResearchDraft | null>(null);
  const [toast, setToast] = useState("");
  const [dark, setDark] = useState(() => {
    const isDark = window.localStorage.theme === "dark";
    document.body.className = isDark ? "dark" : "";
    return isDark;
  });

  const toastTimerRef = useRef<number | undefined>(undefined);
  const revisionRef = useRef(0);

  const showNotice = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== undefined) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(""), 4500);
  }, []);

  const syncStrategies = useCallback((res: PromptStrategiesResponse) => {
    const active = res.items.find((s) => s.id === res.active_id) ?? res.items[0] ?? null;
    setActiveStrategy(active);
  }, []);

  useEffect(() => {
    const onHashChange = () => setRouteState(parseHash());
    const onRejection = (e: PromiseRejectionEvent) => {
      const msg = e.reason instanceof Error ? e.reason.message : String(e.reason ?? "请求异常");
      showNotice(msg);
    };
    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, [showNotice]);

  useEffect(() => {
    const token = ++revisionRef.current;
    window.scrollTo(0, 0);
    setOffline(false);
    setJobError(null);

    const load = async () => {
      let fetchedCfg: SettingsResponse;
      let fetchedJobs: JobSummary[];
      let fetchedStrategies: PromptStrategiesResponse | null = null;
      try {
        [fetchedCfg, fetchedJobs, fetchedStrategies] = await Promise.all([
          api<SettingsResponse>("settings"),
          api<JobSummary[]>("jobs"),
          api<PromptStrategiesResponse>("prompt-strategies").catch(() => null),
        ]);
      } catch {
        if (token === revisionRef.current) setOffline(true);
        return;
      }
      if (token !== revisionRef.current) return;
      setCfg(fetchedCfg);
      setJobs(fetchedJobs);
      if (fetchedStrategies) {
        syncStrategies(fetchedStrategies);
      }

      const { page, param } = routeState;
      const needsJob =
        (page === "task" || page === "live" || page === "report" || page === "previous") &&
        /^[a-f0-9]{32}$/.test(param);

      if (!needsJob) {
        setActiveJob(null);
        setLoadingJob(false);
        return;
      }

      setLoadingJob(true);
      setActiveJob(null);
      try {
        const record = await api<JobRecord>(`jobs/${param}`);
        if (token === revisionRef.current) {
          setActiveJob(record);
          setLoadingJob(false);
        }
      } catch (err) {
        if (token === revisionRef.current) {
          setJobError(err instanceof Error ? err.message : "读取研究记录失败");
          setLoadingJob(false);
        }
      }
    };

    void load();
  }, [routeState, reloadTick, syncStrategies]);

  const toggleTheme = () => {
    const nextDark = !dark;
    setDark(nextDark);
    document.body.className = nextDark ? "dark" : "";
    window.localStorage.theme = nextDark ? "dark" : "";
  };

  const handleRedo = (job: Pick<JobSummary, "symbol" | "question">) => {
    setDraft({ symbol: job.symbol, question: job.question ?? "" });
    window.location.hash = "home";
  };

  const triggerReload = () => setReloadTick((n) => n + 1);

  const page = routeState.page;
  const param = routeState.param;

  const renderMain = () => {
    if (offline) {
      return (
        <div class="empty">
          暂时无法连接研究服务。
          <button type="button" class="outline" id="reconnect" onClick={triggerReload}>
            重新连接
          </button>
        </div>
      );
    }
    if (!cfg) {
      return <p class="empty">加载研究工作台…</p>;
    }
    if (page === "settings") {
      return (
        <SettingsPage
          cfg={cfg}
          onUpdated={setCfg}
          onStrategiesUpdated={syncStrategies}
          onNotice={showNotice}
        />
      );
    }
    if (page === "history") {
      return (
        <HistoryPage
          jobs={jobs}
          initialFilter={param}
          onRedo={handleRedo}
          onDeleted={(id) => setJobs((prev) => prev.filter((j) => j.id !== id))}
          onNotice={showNotice}
        />
      );
    }
    if (
      (page === "task" || page === "live" || page === "report" || page === "previous") &&
      /^[a-f0-9]{32}$/.test(param)
    ) {
      if (loadingJob) return <p class="empty">读取研究记录…</p>;
      if (jobError || !activeJob) {
        return (
          <div class="empty">
            {jobError || "研究记录不存在"} <a href="#history">返回历史</a>
          </div>
        );
      }
      if (page === "previous" && activeJob.previous_report) {
        return (
          <ReportPage job={activeJob} previous={activeJob.previous_report} onRedo={handleRedo} />
        );
      }
      if (page === "report" && isDoneStatus(activeJob.status)) {
        return <ReportPage job={activeJob} onRedo={handleRedo} />;
      }
      return (
        <TaskPage
          initialJob={activeJob}
          autoRedirect={page === "live" || isActiveStatus(activeJob.status)}
          onRefreshRoute={triggerReload}
          onNotice={showNotice}
        />
      );
    }
    return (
      <HomePage
        cfg={cfg}
        activeStrategy={activeStrategy}
        jobs={jobs}
        draft={draft}
        onConsumeDraft={() => setDraft(null)}
        onSaveDraft={setDraft}
        onNotice={showNotice}
      />
    );
  };

  return (
    <>
      <header>
        <a href="#home" class="logo" title={BRAND_FULL}>
          <img src="/static/logo.svg" width="34" height="34" alt="" />
          <span>
            FB<b>SI</b>
          </span>
        </a>
        {cfg && (
          <>
            <nav>
              <a class={page === "home" ? "on" : ""} href="#home">
                <NavIcon name="plus" />
                新建研究
              </a>
              <a class={page === "history" ? "on" : ""} href="#history">
                <NavIcon name="history" />
                研究历史
              </a>
            </nav>
            <div class="grow" />
            <a class="mode" href="#settings">
              {cfg.configured ? "模型已配置" : "未配置模型"}
            </a>
            <button type="button" id="theme" aria-label="切换主题" onClick={toggleTheme}>
              <NavIcon name={dark ? "sun" : "moon"} />
            </button>
            <a href="#settings" aria-label="系统设置">
              <NavIcon name="gear" />
            </a>
          </>
        )}
      </header>
      <main>{renderMain()}</main>
      <div id="toast" role="alert">
        {toast}
      </div>
    </>
  );
}

const root = document.getElementById("app");
if (root) {
  render(<App />, root);
}
