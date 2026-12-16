import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "./components/ui/Button";
import { Icon, type IconName } from "./components/ui/Icon";
import { ToastProvider, useToast } from "./components/ui/Toast";
import { DownloadsView } from "./features/downloads/DownloadsView";
import { GuideView } from "./features/guide/GuideView";
import { LibraryView } from "./features/library/LibraryView";
import { Walkthrough, walkthroughSeen } from "./features/onboarding/Walkthrough";
import { NowPlayingView } from "./features/player/NowPlayingView";
import {
  MINI_COMPACT_WIDTH, MINI_HEIGHT, MiniPlayerView, readMiniOpacity,
} from "./features/player/MiniPlayerView";
import { PlayerBar } from "./features/player/PlayerBar";
import { PlayerProvider, usePlayer } from "./features/player/PlayerProvider";
import { QueueTray } from "./features/player/QueueTray";
import { progressKey, SearchView } from "./features/search/SearchView";
import type { TrackProgress } from "./features/search/TrackRow";
import { SettingsView } from "./features/settings/SettingsView";
import { I18nProvider, useI18n, type MessageKey, type Translate } from "./lib/i18n";
import { connect, IS_PHONE, request, SERVER_MODE } from "./lib/engine";
import { hapticTap, IS_ANDROID, minimizeApp, onAndroidBack } from "./lib/nativeAudio";
import { ServerGate } from "./features/account/ServerGate";
import { isObject, isQueueJob, isSettings, listOf, type DownloadSummary, type QueueJob, type Settings } from "./lib/types";
import "./App.css";

type Engine = "starting" | "ready" | "stopped";
type Tab = "search" | "downloads" | "library" | "settings" | "guide";
type View = Tab | "nowplaying";

const TABS: readonly { id: Tab; label: MessageKey; icon: IconName }[] = [
  { id: "search", label: "nav.search", icon: "search" },
  { id: "downloads", label: "nav.downloads", icon: "download" },
  { id: "library", label: "nav.library", icon: "library" },
  { id: "settings", label: "nav.settings", icon: "settings" },
  { id: "guide", label: "nav.guide", icon: "guide" },
];

const TRAY_STORAGE_KEY = "musyric.queueTray";
const initialTrayExpanded = (): boolean => {
  try {
    return window.localStorage.getItem(TRAY_STORAGE_KEY) === "expanded";
  } catch {
    return false;
  }
};

const ENGINE_TEXT: Record<Engine, MessageKey> = {
  starting: "engine.starting",
  ready: "engine.ready",
  stopped: "engine.stopped",
};

const isPong = (v: unknown): v is { pong: true } => isObject(v) && v.pong === true;

export default function App() {
  return (
    <I18nProvider>
      <Toasts>
        <PlayerProvider>
          {SERVER_MODE ? <ServerGate><Shell /></ServerGate> : <Shell />}
        </PlayerProvider>
      </Toasts>
    </I18nProvider>
  );
}

function Toasts({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  return <ToastProvider regionLabel={t("toast.region")} closeLabel={t("toast.close")}>{children}</ToastProvider>;
}

/** One toast per finished download: success, partial failure, or a stop with its reason. */
function summaryToast(s: DownloadSummary, album: string, t: Translate, engine: (m: string) => string) {
  if (s.error) return { tone: "error" as const, message: t("toast.downloadStopped", { album, message: engine(s.error) }) };
  if (s.cancelled) return { tone: "info" as const, message: t("toast.downloadStopped", { album, message: t("summary.cancelled") }) };
  const bad = s.failed + s.not_found;
  if (bad > 0) return { tone: "error" as const, message: t("toast.downloadProblems", { album, bad }), view: "search" as const };
  return { tone: "success" as const, message: t("toast.downloadDone", { album, n: s.done + s.skipped }), view: "library" as const };
}

function Shell() {
  const { t, engine: engineText } = useI18n();
  const notify = useToast();
  const { markAssetsReady } = usePlayer();
  const [engine, setEngine] = useState<Engine>("starting");
  const [view, setView] = useState<View>("search");
  const [lastTab, setLastTab] = useState<Tab>("search");
  const [libraryVisited, setLibraryVisited] = useState(false);
  const [jobs, setJobs] = useState<QueueJob[]>([]);
  const [progress, setProgress] = useState<ReadonlyMap<string, TrackProgress>>(new Map());
  const [lastSummary, setLastSummary] = useState<DownloadSummary | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [libraryRefresh, setLibraryRefresh] = useState(0);
  const [miniMode, setMiniMode] = useState(false);
  const [trayExpanded, setTrayExpandedState] = useState(initialTrayExpanded);
  const setTrayExpanded = (expanded: boolean) => {
    setTrayExpandedState(expanded);
    try {
      window.localStorage.setItem(TRAY_STORAGE_KEY, expanded ? "expanded" : "minimized");
    } catch {
      // not remembered; still applied for this session
    }
  };
  // The engine callbacks are registered once; refs give them the latest jobs, language and tab opener.
  const jobsRef = useRef<QueueJob[]>([]);
  jobsRef.current = jobs;
  const finishedRef = useRef<(s: DownloadSummary) => void>(() => undefined);
  const stoppedRef = useRef<() => void>(() => undefined);
  const [touring, setTouring] = useState(() => !walkthroughSeen());

  useEffect(() => {
    let disconnect: (() => void) | undefined;
    let cancelled = false;
    connect({
      onTrack: (e) => setProgress((prev) =>
        new Map(prev).set(progressKey(e.collection_id, e.disc, e.track), { stage: e.stage, detail: e.detail })),
      onFinished: (s) => {
        setLastSummary(s);
        setLibraryRefresh((n) => n + 1);
        finishedRef.current(s);
      },
      onQueue: setJobs,
      onSettings: setSettings,
      onStopped: () => {
        setEngine("stopped");
        stoppedRef.current();
      },
    }).then((off) => {
      if (cancelled) off();
      else disconnect = off;
      return request("ping", {}, isPong);
    }).then(async () => {
      if (cancelled) return;
      setEngine("ready");
      // The sidecar announces these at start-up, possibly before we listened; ask once to be sure.
      setSettings(await request("settings", {}, isSettings));
      setJobs(await request("queue", {}, listOf(isQueueJob)));
    }).catch(() => {
      if (cancelled) return;
      setEngine("stopped");
      stoppedRef.current();
    });
    return () => {
      cancelled = true;
      disconnect?.();
    };
  }, []);

  useEffect(() => {
    if (settings?.music_dir) {
      markAssetsReady();
      setLibraryRefresh((n) => n + 1);
    }
  }, [settings?.music_dir, markAssetsReady]);

  const openTab = useCallback((tab: Tab) => {
    hapticTap("tick");
    setView(tab);
    setLastTab(tab);
    if (tab === "library") setLibraryVisited(true);
  }, []);
  const searchBackRef = useRef<(() => boolean) | null>(null);
  const libraryBackRef = useRef<(() => boolean) | null>(null);
  const backStateRef = useRef({ touring, trayExpanded, view, lastTab });
  backStateRef.current = { touring, trayExpanded, view, lastTab };

  useEffect(() => {
    if (!IS_ANDROID) return;
    let alive = true;
    let unlisten: (() => void) | undefined;
    void onAndroidBack(() => {
      const s = backStateRef.current;
      if (s.touring) {
        setTouring(false);
        return;
      }
      if (s.trayExpanded) {
        setTrayExpanded(false);
        return;
      }
      if (s.view === "nowplaying") {
        setView(s.lastTab);
        return;
      }
      if (s.view === "search" && searchBackRef.current?.()) return;
      if (s.view === "library" && libraryBackRef.current?.()) return;
      if (s.view !== "search") {
        openTab("search");
        return;
      }
      minimizeApp();
    }).then((listener) => {
      if (!listener) return;
      if (!alive) void listener.unregister();
      else unlisten = () => void listener.unregister();
    }).catch(() => undefined);
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [openTab]);

  finishedRef.current = (s) => {
    const album = jobsRef.current.find((j) => j.job_id === s.job_id)?.album ?? "";
    const toast = summaryToast(s, album, t, engineText);
    const view = "view" in toast ? toast.view : undefined;
    notify({
      message: toast.message, tone: toast.tone, key: `job-${s.job_id}`,
      action: view ? { label: t("toast.view"), onClick: () => openTab(view) } : undefined,
    });
  };
  stoppedRef.current = () => notify({ message: t("toast.engineStopped"), tone: "error", key: "engine" });

  const toggleNowPlaying = () => setView((v) => (v === "nowplaying" ? lastTab : "nowplaying"));

  const enterMiniMode = useCallback(() => {
    void invoke("mini_enter", {
      width: MINI_COMPACT_WIDTH,
      height: MINI_HEIGHT,
      opacity: readMiniOpacity(),
    })
      .then(() => setMiniMode(true))
      .catch(() => undefined);
  }, []);

  const exitMiniMode = useCallback(() => {
    void invoke("mini_exit")
      .then(() => setMiniMode(false))
      .catch(() => setMiniMode(false));
  }, []);

  const closeApp = useCallback(() => {
    void invoke("app_close").catch(() => undefined);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target;
      const typing = target instanceof HTMLElement &&
        (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
      if (typing || IS_PHONE) return;
      if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        if (miniMode) exitMiniMode();
        else enterMiniMode();
      } else if (miniMode && e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        exitMiniMode();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [miniMode, enterMiniMode, exitMiniMode]);

  const activeJobs = jobs.filter((j) => j.state === "queued" || j.state === "running").length;
  const ready = engine === "ready";
  const replayTour = useCallback(() => {
    openTab("search");
    setTouring(true);
  }, [openTab]);
  // Steps 1-3 point at the Search page; keep it open while the tour runs.
  const onTourStep = useCallback((step: number) => {
    if (step < 3) openTab("search");
  }, [openTab]);

  return (
    <>
      <div className="app" data-view={view} hidden={miniMode}>
        <header className="topbar">
          <h1 className="brand">Mu(syr)ic</h1>
          <nav className="tabs" aria-label={t("nav.sections")}>
            {TABS.map((tab) => (
              <Button key={tab.id} variant="ghost" aria-current={view === tab.id ? "page" : undefined}
                data-tour={tab.id === "library" ? "library-tab" : undefined}
                disabled={!ready && tab.id !== "guide" && tab.id !== "settings"} onClick={() => openTab(tab.id)}>
                <span className="tabs__icon">
                  <Icon name={tab.icon} size={20} />
                  {tab.id === "downloads" && activeJobs > 0 && (
                    <span className="tab-count num" aria-label={t("nav.activeCount", { n: activeJobs })}>{activeJobs}</span>
                  )}
                </span>
                <span className="tabs__label">{t(tab.label)}</span>
              </Button>
            ))}
          </nav>
          <p className={`engine engine--${engine}`} role="status">{t(ENGINE_TEXT[engine])}</p>
        </header>

        <div className="content">
          <div className="content__main">
            {/* Search and Library stay mounted so their results, ticks and open album survive a trip elsewhere. */}
            <div className="content__view" hidden={view !== "search"}>
              <SearchView active={view === "search"} engineReady={ready} progress={progress} jobs={jobs} lastSummary={lastSummary} backRef={searchBackRef} />
            </div>
            {libraryVisited && (
              <div className="content__view" hidden={view !== "library"}>
                <LibraryView refreshKey={libraryRefresh} onPlayed={() => setView("nowplaying")} backRef={libraryBackRef} />
              </div>
            )}
            {view === "downloads" && <DownloadsView jobs={jobs} />}
            {view === "settings" && <SettingsView settings={settings} downloadsActive={activeJobs > 0} onReplayTour={replayTour} />}
            {view === "guide" && <GuideView onReplayTour={replayTour} />}
            {view === "nowplaying" && (
              <NowPlayingView
                onBack={() => setView(lastTab)}
                queueExpanded={trayExpanded}
                onQueue={() => setTrayExpanded(!trayExpanded)}
              />
            )}
          </div>
        </div>

        <div className="dock">
          <QueueTray expanded={trayExpanded} onExpandedChange={setTrayExpanded} />
          <PlayerBar nowPlayingOpen={view === "nowplaying"} queueExpanded={trayExpanded}
            onNowPlaying={toggleNowPlaying} onQueue={() => setTrayExpanded(!trayExpanded)} onMiniMode={IS_PHONE ? undefined : enterMiniMode} />
        </div>

        {touring && <Walkthrough engineReady={ready} onDone={() => setTouring(false)} onStepChange={onTourStep} />}
      </div>
      {miniMode && <MiniPlayerView onExpand={exitMiniMode} onClose={closeApp} />}
    </>
  );
}
