import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "./components/ui/Button";
import { Icon, type IconName } from "./components/ui/Icon";
import { ToastProvider, useToast } from "./components/ui/Toast";
import { DownloadsView, type ActiveTrackSnapshot } from "./features/downloads/DownloadsView";
import { GuideView } from "./features/guide/GuideView";
import { LibraryView } from "./features/library/LibraryView";
import { Walkthrough, walkthroughSeen } from "./features/onboarding/Walkthrough";
import { NowPlayingView } from "./features/player/NowPlayingView";
import {
  MINI_DECK_HEIGHT, MINI_WIDTH, MiniPlayerView, readMiniOpacity, readMiniPos, saveMiniPos,
} from "./features/player/MiniPlayerView";
import { PlayerBar } from "./features/player/PlayerBar";
import { PlayerProvider, usePlayer } from "./features/player/PlayerProvider";
import { QueueTray } from "./features/player/QueueTray";
import { progressKey, SearchView, type DeletedLibrarySignal } from "./features/search/SearchView";
import type { TrackProgress } from "./features/search/TrackRow";
import { SettingsView } from "./features/settings/SettingsView";
import { UpdateBanner } from "./features/updates/UpdateBanner";
import { UpdateProvider } from "./features/updates/UpdateProvider";
import { I18nProvider, useI18n, type MessageKey, type Translate } from "./lib/i18n";
import { connect, IS_PHONE, request, SERVER_MODE } from "./lib/engine";
import { hapticTap, IS_ANDROID, minimizeApp, onAndroidBack } from "./lib/nativeAudio";
import { PlaylistProvider } from "./lib/playlists";
import { isOfflineMode, onOfflineModeChange } from "./lib/remote";
import { ServerGate } from "./features/account/ServerGate";
import { isLibrarySnapshot, isObject, isQueueJob, isSettings, listOf, type Album, type DownloadSummary, type QueueJob, type Settings, type SyncProgressEvent } from "./lib/types";
import "./App.css";

type Engine = "starting" | "ready" | "stopped";
type StatusKind = Engine | "offline";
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

const ENGINE_TEXT: Record<StatusKind, MessageKey> = {
  starting: "engine.starting",
  ready: "engine.ready",
  offline: "engine.offline",
  stopped: "engine.stopped",
};

const isPong = (v: unknown): v is { pong: true } => isObject(v) && v.pong === true;

export default function App() {
  return (
    <I18nProvider>
      <Toasts>
        <UpdateProvider>
          <PlaylistProvider>
            <PlayerProvider>
              {SERVER_MODE ? <ServerGate><Shell /></ServerGate> : <Shell />}
            </PlayerProvider>
          </PlaylistProvider>
        </UpdateProvider>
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
  const [offline, setOffline] = useState<boolean>(() => SERVER_MODE && isOfflineMode());
  const [engine, setEngine] = useState<Engine>("starting");
  const [view, setView] = useState<View>(() => (SERVER_MODE && isOfflineMode() ? "library" : "search"));
  const [lastTab, setLastTab] = useState<Tab>(() => (SERVER_MODE && isOfflineMode() ? "library" : "search"));
  const [libraryVisited, setLibraryVisited] = useState<boolean>(() => SERVER_MODE && isOfflineMode());
  const [jobs, setJobs] = useState<QueueJob[]>([]);
  const [progress, setProgress] = useState<ReadonlyMap<string, TrackProgress>>(new Map());
  const [activeTracks, setActiveTracks] = useState<ReadonlyMap<number, ActiveTrackSnapshot>>(new Map());
  const [failedByJob, setFailedByJob] = useState<ReadonlyMap<number, number[][]>>(new Map());
  const [syncProgress, setSyncProgress] = useState<SyncProgressEvent | null>(null);
  const [storageUsage, setStorageUsage] = useState<{ bytes: number; songs: number } | null>(null);
  const [lastSummary, setLastSummary] = useState<DownloadSummary | null>(null);
  const jobAlbumsRef = useRef<Map<number, Album>>(new Map());
  const [settings, setSettings] = useState<Settings | null>(null);
  const [libraryRefresh, setLibraryRefresh] = useState(0);
  const [deletedSignal, setDeletedSignal] = useState<DeletedLibrarySignal>({ version: 0 });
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
  const [touring, setTouring] = useState(() => !(SERVER_MODE && isOfflineMode()) && !walkthroughSeen());

  useEffect(() => {
    if (!SERVER_MODE) return;
    return onOfflineModeChange(setOffline);
  }, []);

  useEffect(() => {
    if (!offline) return;
    setTouring(false);
    setJobs([]);
    setProgress(new Map());
    setLastSummary(null);
    setLibraryVisited(true);
    setView((prev) => (prev === "search" || prev === "downloads" ? "library" : prev));
    setLastTab((prev) => (prev === "search" || prev === "downloads" ? "library" : prev));
  }, [offline]);

  useEffect(() => {
    let disconnect: (() => void) | undefined;
    let cancelled = false;
    setEngine("starting");
    connect({
      onTrack: (e) => {
        const now = Date.now();
        setProgress((prev) =>
          new Map(prev).set(progressKey(e.collection_id, e.disc, e.track), {
            stage: e.stage,
            detail: e.detail,
            progress: e.progress ?? null,
            updatedAt: now,
          }));
        setActiveTracks((prev) => new Map(prev).set(e.job_id, { ...e, updatedAt: now }));
        if (e.stage === "failed" || e.stage === "not_found") {
          setFailedByJob((prev) => {
            const existing = prev.get(e.job_id) ?? [];
            if (existing.some(([d, tr]) => d === e.disc && tr === e.track)) return prev;
            const next = new Map(prev);
            next.set(e.job_id, [...existing, [e.disc, e.track]]);
            return next;
          });
        } else if (e.stage === "done" || e.stage === "skipped") {
          setFailedByJob((prev) => {
            const existing = prev.get(e.job_id);
            if (!existing) return prev;
            const filtered = existing.filter(([d, tr]) => !(d === e.disc && tr === e.track));
            if (filtered.length === existing.length) return prev;
            const next = new Map(prev);
            if (filtered.length === 0) next.delete(e.job_id);
            else next.set(e.job_id, filtered);
            return next;
          });
        }
      },
      onFinished: (s) => {
        setLastSummary(s);
        setActiveTracks((prev) => {
          if (!prev.has(s.job_id)) return prev;
          const next = new Map(prev);
          next.delete(s.job_id);
          return next;
        });
        setLibraryRefresh((n) => n + 1);
        finishedRef.current(s);
      },
      onQueue: setJobs,
      onSettings: setSettings,
      onSyncProgress: setSyncProgress,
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
  }, [offline]);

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
  const miniBackRef = useRef<(() => boolean) | null>(null);
  const backStateRef = useRef({ touring, trayExpanded, view, lastTab, offline });
  backStateRef.current = { touring, trayExpanded, view, lastTab, offline };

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
      const homeTab: Tab = s.offline ? "library" : "search";
      if (s.view !== homeTab) {
        openTab(homeTab);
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
      width: MINI_WIDTH,
      height: MINI_DECK_HEIGHT,
      opacity: readMiniOpacity(),
      pos: readMiniPos(),
    })
      .then(() => setMiniMode(true))
      .catch(() => undefined);
  }, []);

  const exitMiniMode = useCallback(() => {
    void invoke<[number, number] | null>("mini_exit")
      .then((pos) => {
        if (pos) saveMiniPos(pos);
        setMiniMode(false);
      })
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
        if (!miniBackRef.current?.()) exitMiniMode();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [miniMode, enterMiniMode, exitMiniMode]);

  const activeJobs = jobs.filter((j) => j.state === "queued" || j.state === "running").length;
  const activeCollectionIds = useMemo(
    () => new Set(jobs.filter((j) => j.state === "queued" || j.state === "running").map((j) => j.collection_id)),
    [jobs],
  );
  const handleLibraryChanged = useCallback((info?: Omit<DeletedLibrarySignal, "version">) => {
    setLibraryRefresh((n) => n + 1);
    setDeletedSignal((prev) => ({ version: prev.version + 1, ...info }));
  }, []);
  const rememberJobAlbum = useCallback((jobId: number, album: Album) => {
    jobAlbumsRef.current.set(jobId, album);
  }, []);
  const retryFailedJob = useCallback(async (job: QueueJob, keys: number[][]) => {
    const album: Album = jobAlbumsRef.current.get(job.job_id) ?? {
      collection_id: job.collection_id,
      artist: job.artist,
      album: job.album,
      cover_url_hq: "",
      track_count: job.total,
      year: "",
      downloaded_count: 0,
      is_complete: false,
    };
    const isQueued = (v: unknown): v is { job_id: number; position: number } =>
      isObject(v) && typeof v.job_id === "number" && typeof v.position === "number";
    const res = await request("download", { album, keys }, isQueued);
    jobAlbumsRef.current.set(res.job_id, album);
    setFailedByJob((prev) => {
      if (!prev.has(job.job_id)) return prev;
      const next = new Map(prev);
      next.delete(job.job_id);
      return next;
    });
    const vars = { album: album.album, n: keys.length, pos: res.position };
    notify({ message: res.position === 0 ? t("toast.downloadNow", vars) : t("toast.downloadQueued", vars), tone: "success" });
  }, [notify, t]);
  const ready = engine === "ready";
  useEffect(() => {
    if (view !== "settings" || !ready || storageUsage !== null) return;
    let alive = true;
    void request("library_snapshot", {}, isLibrarySnapshot)
      .then((snap) => {
        if (!alive) return;
        const bytes = snap.songs.reduce((acc, s) => acc + (s.size_bytes ?? 0), 0);
        setStorageUsage({ bytes, songs: snap.songs.length });
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [view, ready, storageUsage]);
  const visibleTabs = offline ? TABS.filter((tab) => tab.id !== "search" && tab.id !== "downloads") : TABS;
  const statusKind: StatusKind = offline && engine !== "stopped" ? "offline" : engine;
  const replayTour = useCallback(() => {
    if (offline) return;
    openTab("search");
    setTouring(true);
  }, [offline, openTab]);
  // Steps 1-3 point at the Search page; keep it open while the tour runs.
  const onTourStep = useCallback((step: number) => {
    if (step < 3) openTab("search");
  }, [openTab]);

  return (
    <>
      <div className="app" data-view={view} data-offline={offline || undefined} hidden={miniMode}>
        <header className="topbar">
          <h1 className="brand">Mu(syr)ic</h1>
          <nav className="tabs" aria-label={t("nav.sections")}>
            {visibleTabs.map((tab) => (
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
          <p className={`engine engine--${statusKind}`} role="status">{t(ENGINE_TEXT[statusKind])}</p>
        </header>

        <div className="content">
          {(SERVER_MODE || IS_ANDROID) && <UpdateBanner downloadsActive={activeJobs > 0} />}
          <div className="content__main">
            {/* Search and Library stay mounted so their results, ticks and open album survive a trip elsewhere. */}
            {!offline && (
              <div className="content__view" hidden={view !== "search"}>
                <SearchView active={view === "search"} engineReady={ready} progress={progress} jobs={jobs}
                  lastSummary={lastSummary} deletedSignal={deletedSignal} onAlbumQueued={rememberJobAlbum} backRef={searchBackRef} />
              </div>
            )}
            {libraryVisited && (
              <div className="content__view" hidden={view !== "library"}>
                <LibraryView
                  refreshKey={libraryRefresh}
                  offline={offline}
                  activeAlbumIds={activeCollectionIds}
                  onLibraryChanged={handleLibraryChanged}
                  onStorageMeasured={setStorageUsage}
                  onPlayed={() => setView("nowplaying")}
                  backRef={libraryBackRef}
                />
              </div>
            )}
            {!offline && view === "downloads" && (
              <DownloadsView
                jobs={jobs}
                activeTracks={activeTracks}
                syncProgress={syncProgress}
                failedByJob={failedByJob}
                onRetryFailed={retryFailedJob}
              />
            )}
            {view === "settings" && (
              <SettingsView
                settings={settings}
                downloadsActive={activeJobs > 0}
                offline={offline}
                storageUsage={storageUsage}
                onReplayTour={replayTour}
              />
            )}
            {view === "guide" && <GuideView onReplayTour={replayTour} offline={offline} />}
            {view === "nowplaying" && (
              <NowPlayingView
                onBack={() => setView(lastTab)}
                queueExpanded={trayExpanded}
                onQueue={() => setTrayExpanded(!trayExpanded)}
                offline={offline}
              />
            )}
          </div>
        </div>

        <div className="dock">
          <QueueTray expanded={trayExpanded} onExpandedChange={setTrayExpanded} />
          <PlayerBar nowPlayingOpen={view === "nowplaying"} queueExpanded={trayExpanded}
            onNowPlaying={toggleNowPlaying} onQueue={() => setTrayExpanded(!trayExpanded)} onMiniMode={IS_PHONE ? undefined : enterMiniMode} />
        </div>

        {touring && !offline && <Walkthrough engineReady={ready} onDone={() => setTouring(false)} onStepChange={onTourStep} />}
      </div>
      {miniMode && <MiniPlayerView onExpand={exitMiniMode} onClose={closeApp} backRef={miniBackRef} />}
    </>
  );
}
