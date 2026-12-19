import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { relaunch } from "@tauri-apps/plugin-process";
import { check as checkTauriUpdate, type Update } from "@tauri-apps/plugin-updater";
import { request, SERVER_MODE } from "../../lib/engine";
import { errorText } from "../../lib/load";
import * as nativeAudio from "../../lib/nativeAudio";
import { IS_ANDROID } from "../../lib/nativeAudio";
import { DEFAULT_SERVER, isOfflineMode, onOfflineModeChange } from "../../lib/remote";
import { isTransferProgress, isUpdateInfo, type TransferProgress, type UpdateInfo } from "../../lib/types";

export type UpdatePhase =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "ready"
  | "needs_permission"
  | "installing"
  | "error";

export type UpdateApi = {
  version: string;
  versionCode: number | null;
  phase: UpdatePhase;
  info: UpdateInfo | null;
  progress: TransferProgress | null;
  error: string | null;
  dismissed: boolean;
  canAutoApply: boolean;
  checkNow: (silent?: boolean) => Promise<void>;
  startUpdate: () => Promise<void>;
  applyUpdate: () => Promise<void>;
  openPermissionSettings: () => Promise<void>;
  openReleasePage: () => void;
  dismissBanner: () => void;
};

const UpdateContext = createContext<UpdateApi | null>(null);

const STARTUP_CHECK_DELAY_MS = 5000;
const PERIODIC_CHECK_MS = 6 * 60 * 60 * 1000;

export function UpdateProvider({ children }: { children: ReactNode }) {
  const [version, setVersion] = useState("0.1.2");
  const [versionCode, setVersionCode] = useState<number | null>(null);
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [progress, setProgress] = useState<TransferProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [offline, setOffline] = useState(() => SERVER_MODE && isOfflineMode());

  const pendingDesktopUpdateRef = useRef<Update | null>(null);
  const downloadedApkPathRef = useRef<string | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    void getVersion().then(setVersion).catch(() => undefined);
    if (IS_ANDROID) {
      void nativeAudio.getAppVersionCode().then((res) => {
        if (res && res.versionCode > 0) setVersionCode(res.versionCode);
        if (res && res.versionName) setVersion(res.versionName);
      });
      void invoke("remote_cleanup_updates").catch(() => undefined);
    }
    if (SERVER_MODE) {
      return onOfflineModeChange(setOffline);
    }
  }, []);

  // Listen for Rust APK download progress events on Android/server-mode.
  useEffect(() => {
    if (!IS_ANDROID) return;
    let alive = true;
    let unlisten: UnlistenFn | null = null;
    void listen<unknown>("update://progress", (event) => {
      if (!alive) return;
      if (event.payload === null || event.payload === undefined) {
        setProgress(null);
      } else if (isTransferProgress(event.payload)) {
        setProgress(event.payload);
      }
    }).then((fn) => {
      if (!alive) fn();
      else unlisten = fn;
    }).catch(() => undefined);
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  const downloadDesktopInBackground = useCallback(async (update: Update) => {
    setPhase("downloading");
    setError(null);
    let totalBytes: number | null = null;
    let downloadedBytes = 0;
    let windowStart = performance.now();
    let windowBytes = 0;
    let emaSpeed: number | null = null;
    let lastEmit = 0;

    try {
      await update.download((event) => {
        if (event.event === "Started") {
          totalBytes = event.data.contentLength ?? null;
          setProgress({
            percent: totalBytes ? 0 : null,
            downloaded_bytes: 0,
            total_bytes: totalBytes,
            speed_bps: null,
            eta_seconds: null,
          });
        } else if (event.event === "Progress") {
          const chunk = event.data.chunkLength;
          downloadedBytes += chunk;
          windowBytes += chunk;
          const now = performance.now();
          const dt = (now - windowStart) / 1000;
          if (dt >= 0.2) {
            const instant = windowBytes / dt;
            emaSpeed = emaSpeed === null ? instant : emaSpeed * 0.7 + instant * 0.3;
            windowStart = now;
            windowBytes = 0;
          }
          if (now - lastEmit >= 200) {
            lastEmit = now;
            const percent = totalBytes && totalBytes > 0
              ? Math.min(Math.max((downloadedBytes / totalBytes) * 100, 0), 100)
              : null;
            const eta = totalBytes && emaSpeed && emaSpeed > 1 && totalBytes > downloadedBytes
              ? (totalBytes - downloadedBytes) / emaSpeed
              : null;
            setProgress({
              percent,
              downloaded_bytes: downloadedBytes,
              total_bytes: totalBytes,
              speed_bps: emaSpeed,
              eta_seconds: eta,
            });
          }
        } else if (event.event === "Finished") {
          setProgress({
            percent: 100,
            downloaded_bytes: downloadedBytes,
            total_bytes: totalBytes ?? downloadedBytes,
            speed_bps: emaSpeed,
            eta_seconds: 0,
          });
        }
      });
      pendingDesktopUpdateRef.current = update;
      setPhase("ready");
      setDismissed(false);
    } catch (err) {
      setError(errorText(err));
      setPhase("available");
    }
  }, []);

  const checkNow = useCallback(async (silent = false) => {
    if (busyRef.current) return;
    if (SERVER_MODE && offline) {
      if (!silent) {
        setError("You are offline. Reconnect to check for updates.");
        setPhase("error");
      }
      return;
    }

    busyRef.current = true;
    if (!silent) {
      setPhase("checking");
      setError(null);
    }

    try {
      const currentVersion = await getVersion().catch(() => version);
      setVersion(currentVersion);

      if (IS_ANDROID) {
        const androidInfo = await nativeAudio.getAppVersionCode();
        const curCode = androidInfo?.versionCode ?? versionCode;
        const curName = androidInfo?.versionName || currentVersion;
        if (curCode) setVersionCode(curCode);
        const raw: unknown = await invoke("remote_check_update", {
          serverOverride: DEFAULT_SERVER || null,
          platform: "android",
          arch: "universal",
          currentVersion: curName,
          versionCode: curCode,
        });
        if (!isUpdateInfo(raw)) throw new Error("Unexpected update response.");
        setInfo(raw);
        if (raw.has_update) {
          setPhase(downloadedApkPathRef.current ? "ready" : "available");
          if (!silent) setDismissed(false);
        } else if (!silent) {
          setPhase("up_to_date");
        }
        return;
      }

      // Desktop: prefer native Tauri v2 signed background updater first.
      try {
        const tauriUpdate = await checkTauriUpdate();
        if (tauriUpdate) {
          pendingDesktopUpdateRef.current = tauriUpdate;
          const mapped: UpdateInfo = {
            current_version: tauriUpdate.currentVersion || currentVersion,
            latest_version: tauriUpdate.version,
            has_update: true,
            release_url: `https://github.com/ilhamdsofyan/Mu-syr-ic/releases/tag/v${tauriUpdate.version}`,
            download_url: null,
            release_notes: tauriUpdate.body ?? null,
            published_at: tauriUpdate.date ?? null,
          };
          setInfo(mapped);
          setDismissed(false);
          // Background download immediately so applying is a single instant restart without manual installer steps.
          await downloadDesktopInBackground(tauriUpdate);
          return;
        }
        // Tauri updater answered cleanly (204 No Content): up to date.
        setInfo({
          current_version: currentVersion,
          latest_version: currentVersion,
          has_update: false,
          release_url: "https://github.com/ilhamdsofyan/Mu-syr-ic/releases",
          download_url: null,
        });
        if (!silent) setPhase("up_to_date");
        return;
      } catch {
        // Fallback when Tauri signing pubkey/latest.json is not yet published on upstream releases.
      }

      const fallbackInfo = SERVER_MODE
        ? await invoke<unknown>("remote_check_update", {
            serverOverride: DEFAULT_SERVER || null,
            platform: "windows",
            arch: "x86_64",
            currentVersion,
            versionCode: null,
          })
        : await request("check_update", { current_version: currentVersion }, isUpdateInfo);

      if (!isUpdateInfo(fallbackInfo)) throw new Error("Unexpected update response.");
      setInfo(fallbackInfo);
      if (fallbackInfo.has_update) {
        setPhase("available");
        if (!silent) setDismissed(false);
      } else if (!silent) {
        setPhase("up_to_date");
      }
    } catch (err) {
      if (!silent) {
        setError(errorText(err));
        setPhase("error");
      }
    } finally {
      busyRef.current = false;
    }
  }, [offline, version, versionCode, downloadDesktopInBackground]);

  // Silent check shortly after launch and periodically in the background (server/mobile modes only;
  // Windows desktop sidecar mode checks manually inside Settings via Rust updater commands).
  useEffect(() => {
    if (!SERVER_MODE && !IS_ANDROID) return;
    if (SERVER_MODE && offline) return;
    const startupTimer = window.setTimeout(() => void checkNow(true), STARTUP_CHECK_DELAY_MS);
    const interval = window.setInterval(() => void checkNow(true), PERIODIC_CHECK_MS);
    return () => {
      window.clearTimeout(startupTimer);
      window.clearInterval(interval);
    };
  }, [offline, checkNow]);

  const startUpdate = useCallback(async () => {
    if (busyRef.current) return;
    setError(null);

    if (IS_ANDROID) {
      if (!info?.download_url) {
        setError("Update download URL is missing.");
        setPhase("error");
        return;
      }
      busyRef.current = true;
      setPhase("downloading");
      setProgress(null);
      try {
        const localPath = await invoke<string>("remote_download_apk", {
          url: info.download_url,
          expectedSha256: info.sha256 ?? null,
        });
        downloadedApkPathRef.current = localPath;
        const allowed = await nativeAudio.canInstallPackages();
        if (!allowed) {
          setPhase("needs_permission");
          return;
        }
        setPhase("ready");
        await nativeAudio.installApk(localPath);
      } catch (err) {
        setError(errorText(err));
        setPhase("error");
      } finally {
        busyRef.current = false;
      }
      return;
    }

    // Desktop with Tauri updater handle ready
    if (pendingDesktopUpdateRef.current) {
      busyRef.current = true;
      try {
        await downloadDesktopInBackground(pendingDesktopUpdateRef.current);
      } finally {
        busyRef.current = false;
      }
      return;
    }

    // Desktop fallback without updater signature: open release download URL
    const targetUrl = info?.download_url ?? info?.release_url;
    if (targetUrl) {
      void invoke("open_release_url", { url: targetUrl }).catch((err: unknown) => {
        setError(errorText(err));
        setPhase("error");
      });
    }
  }, [info, downloadDesktopInBackground]);

  const applyUpdate = useCallback(async () => {
    if (busyRef.current) return;
    setError(null);

    if (IS_ANDROID) {
      const localPath = downloadedApkPathRef.current;
      if (!localPath) {
        await startUpdate();
        return;
      }
      const allowed = await nativeAudio.canInstallPackages();
      if (!allowed) {
        setPhase("needs_permission");
        return;
      }
      setPhase("installing");
      try {
        await nativeAudio.installApk(localPath);
        setPhase("ready");
      } catch (err) {
        setError(errorText(err));
        setPhase("error");
      }
      return;
    }

    const update = pendingDesktopUpdateRef.current;
    if (!update) return;
    busyRef.current = true;
    setPhase("installing");
    try {
      await update.install();
      await relaunch();
    } catch (err) {
      setError(errorText(err));
      setPhase("ready");
    } finally {
      busyRef.current = false;
    }
  }, [startUpdate]);

  const openPermissionSettings = useCallback(async () => {
    if (!IS_ANDROID) return;
    await nativeAudio.openInstallPermissionSettings();
  }, []);

  const openReleasePage = useCallback(() => {
    if (!info?.release_url) return;
    void invoke("open_release_url", { url: info.release_url }).catch(() => undefined);
  }, [info]);

  const canAutoApply = IS_ANDROID || pendingDesktopUpdateRef.current !== null;

  const value = useMemo<UpdateApi>(() => ({
    version,
    versionCode,
    phase,
    info,
    progress,
    error,
    dismissed,
    canAutoApply,
    checkNow,
    startUpdate,
    applyUpdate,
    openPermissionSettings,
    openReleasePage,
    dismissBanner: () => setDismissed(true),
  }), [
    version, versionCode, phase, info, progress, error, dismissed, canAutoApply,
    checkNow, startUpdate, applyUpdate, openPermissionSettings, openReleasePage,
  ]);

  return <UpdateContext.Provider value={value}>{children}</UpdateContext.Provider>;
}

export function useUpdates(): UpdateApi {
  const ctx = useContext(UpdateContext);
  if (!ctx) throw new Error("useUpdates must be used inside <UpdateProvider>");
  return ctx;
}
