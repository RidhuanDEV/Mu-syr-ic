import { useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { Channel, invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Button } from "../../components/ui/Button";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useToast } from "../../components/ui/Toast";
import { useI18n, type Lang, type MessageKey } from "../../lib/i18n";
import { errorText } from "../../lib/load";
import { request, SERVER_MODE } from "../../lib/engine";
import { logout, sessionStatus, setOfflineMode, syncLibrary, type Session } from "../../lib/remote";
import { isSettings, type Settings } from "../../lib/types";

const QUALITY_HINT: Record<string, MessageKey> = { "128": "set.q128", "192": "set.q192", "256": "set.q256" };
const LANGUAGES: readonly { value: Lang; label: string }[] = [
  { value: "id", label: "Bahasa Indonesia" },
  { value: "en", label: "English" },
];

const RELEASES_PAGE = "https://github.com/ilhamdsofyan/Mu-syr-ic/releases";

type UpdateCheckResult = {
  current_version: string;
  latest_version: string;
  has_update: boolean;
  release_url: string;
  notes: string | null;
};

type DownloadEvent =
  | { event: "Started"; data: { content_length: number | null } }
  | { event: "Progress"; data: { downloaded: number; content_length: number | null } }
  | { event: "Verifying" }
  | { event: "Finished"; data: { bytes: number } };

type DownloadReady = {
  version: string;
  bytes: number;
};

type UpdaterPhase =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "verifying"
  | "ready"
  | "installing"
  | "error";

const formatMb = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

type Props = { settings: Settings | null; downloadsActive: boolean; onReplayTour: () => void; offline?: boolean };

export function SettingsView({ settings, downloadsActive, onReplayTour, offline = false }: Props) {
  const { t, engine, lang, setLang } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState("0.1.3");

  const [updaterPhase, setUpdaterPhase] = useState<UpdaterPhase>("idle");
  const [failedOp, setFailedOp] = useState<"check" | "download" | "install" | null>(null);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [releaseUrl, setReleaseUrl] = useState(RELEASES_PAGE);
  const [downloadedBytes, setDownloadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState<number | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [confirmInstallOpen, setConfirmInstallOpen] = useState(false);

  const downloadsActiveRef = useRef(downloadsActive);
  downloadsActiveRef.current = downloadsActive;
  const notify = useToast();

  useEffect(() => {
    void getVersion().then(setVersion).catch(() => undefined);
  }, []);

  async function save(change: { music_dir?: string; quality?: string }, okText: string) {
    setBusy(true);
    setError(null);
    try {
      await request("set_settings", change, isSettings);
      notify({ message: okText, tone: "success", key: "settings" });
    } catch (err) {
      setError(engine(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  async function chooseFolder() {
    const picked = await open({ directory: true, multiple: false, defaultPath: settings?.music_dir, title: t("set.pickTitle") });
    if (typeof picked === "string") await save({ music_dir: picked }, t("set.folderSaved"));
  }

  const updaterBusy =
    updaterPhase === "checking" ||
    updaterPhase === "downloading" ||
    updaterPhase === "verifying" ||
    updaterPhase === "installing";

  function translateUpdaterError(err: unknown): string {
    const raw = errorText(err);
    const stripped = raw.startsWith("UPDATER_FAILED: ") ? raw.slice("UPDATER_FAILED: ".length) : raw;
    return engine(stripped);
  }

  async function checkUpdate() {
    if (updaterBusy) return;
    setUpdaterPhase("checking");
    setUpdateError(null);
    setFailedOp(null);
    try {
      const info = await invoke<UpdateCheckResult>("updater_check");
      setLatestVersion(info.latest_version);
      setReleaseUrl(info.release_url);
      setUpdaterPhase(info.has_update ? "available" : "up_to_date");
    } catch (err) {
      setFailedOp("check");
      setUpdateError(translateUpdaterError(err));
      setUpdaterPhase("error");
    }
  }

  async function runInstall() {
    if (updaterPhase === "installing") return;
    setConfirmInstallOpen(false);
    setUpdaterPhase("installing");
    setUpdateError(null);
    setFailedOp(null);
    try {
      await invoke("updater_install");
    } catch (err) {
      setFailedOp("install");
      setUpdateError(translateUpdaterError(err));
      setUpdaterPhase("error");
    }
  }

  async function downloadAndInstall() {
    if (updaterBusy) return;
    setUpdaterPhase("downloading");
    setDownloadedBytes(0);
    setTotalBytes(null);
    setUpdateError(null);
    setFailedOp(null);

    const onEvent = new Channel<DownloadEvent>();
    onEvent.onmessage = (msg) => {
      switch (msg.event) {
        case "Started":
          setTotalBytes(msg.data.content_length);
          break;
        case "Progress":
          setDownloadedBytes(msg.data.downloaded);
          setTotalBytes(msg.data.content_length);
          break;
        case "Verifying":
          setUpdaterPhase("verifying");
          break;
        case "Finished":
          setDownloadedBytes(msg.data.bytes);
          setTotalBytes(msg.data.bytes);
          break;
      }
    };

    try {
      const ready = await invoke<DownloadReady>("updater_download", { onEvent });
      setLatestVersion(ready.version);
      if (downloadsActiveRef.current) {
        setUpdaterPhase("ready");
        setConfirmInstallOpen(true);
      } else {
        await runInstall();
      }
    } catch (err) {
      setFailedOp("download");
      setUpdateError(translateUpdaterError(err));
      setUpdaterPhase("error");
    }
  }

  function retryUpdate() {
    if (updaterBusy) return;
    if (failedOp === "download") {
      void downloadAndInstall();
    } else if (failedOp === "install") {
      if (downloadsActiveRef.current) {
        setConfirmInstallOpen(true);
      } else {
        void runInstall();
      }
    } else {
      void checkUpdate();
    }
  }

  function openRelease(url: string) {
    void invoke("open_release_url", { url }).catch((err: unknown) =>
      notify({ message: engine(errorText(err)), tone: "error", key: "update-open" }));
  }

  const targetVer = latestVersion ?? version;
  const knownTotal = totalBytes !== null && totalBytes > 0;
  const pct = knownTotal ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
  const showProgressBar = updaterPhase === "downloading" || updaterPhase === "verifying";

  return (
    <main className="library page-full settings">
      <h2>{t("set.title")}</h2>
      <div className="settings-stack">
        <section className="settings__group" aria-labelledby="set-lang">
          <h3 id="set-lang" className="visually-hidden">{t("set.language")}</h3>
          <SegmentedControl label={t("set.language")} value={lang} options={LANGUAGES} onChange={setLang} />
          <p className="muted">{t("set.languageHelp")}</p>
        </section>

        {SERVER_MODE ? (
          <AccountSection offline={offline} />
        ) : !settings ? (
          <p className="muted">{t("set.loading")}</p>
        ) : (
          <>
            <section className="settings__group" aria-labelledby="set-folder">
              <h3 id="set-folder">{t("set.folder")}</h3>
              <p className="muted">{t("set.folderHelp")}</p>
              <p className="settings__path">{settings.music_dir}</p>
              <div className="settings__row">
                <Button onClick={() => void chooseFolder()} busy={busy} disabled={downloadsActive}>{t("set.change")}</Button>
                <Button variant="ghost" onClick={() => void revealItemInDir(settings.music_dir)
                  .catch(() => notify({ message: t("toast.folderFailed"), tone: "error", key: "folder" }))}>{t("set.show")}</Button>
              </div>
              {downloadsActive && <p className="muted">{t("set.folderBusy")}</p>}
            </section>

            <section className="settings__group" aria-labelledby="set-quality">
              <h3 id="set-quality" className="visually-hidden">{t("set.quality")}</h3>
              <SegmentedControl label={t("set.quality")} value={settings.quality} disabled={busy}
                options={settings.qualities.map((q) => {
                  const hint = QUALITY_HINT[q];
                  return { value: q, label: `${q} kbps`, hint: hint ? t(hint) : undefined };
                })}
                onChange={(q) => void save({ quality: q }, t("set.qualitySaved", { q }))} />
              <p className="muted">{t("set.qualityHelp")}</p>
            </section>
          </>
        )}

        {/* Windows build only: phones update from the app's own GitHub release (APK). */}
        {!SERVER_MODE && (
        <section className="settings__group" aria-labelledby="set-updates">
          <h3 id="set-updates">{t("set.updates")}</h3>
          <p className="muted">{t("set.version", { v: version })}</p>
          <div className="settings__row">
            <Button onClick={() => void checkUpdate()} busy={updaterPhase === "checking"} disabled={updaterBusy}>
              {updaterPhase === "checking" ? t("set.checkingUpdate") : t("set.checkUpdate")}
            </Button>
            {(updaterPhase === "available" || updaterPhase === "downloading" || updaterPhase === "verifying") && (
              <Button
                variant="primary"
                busy={updaterPhase === "downloading" || updaterPhase === "verifying"}
                disabled={updaterBusy}
                onClick={() => void downloadAndInstall()}
              >
                {updaterPhase === "verifying"
                  ? t("set.verifyingUpdate")
                  : updaterPhase === "downloading"
                    ? t("set.downloadingUpdate", { v: targetVer })
                    : t("set.downloadUpdate", { v: targetVer })}
              </Button>
            )}
            {(updaterPhase === "ready" || updaterPhase === "installing") && (
              <Button
                variant="primary"
                busy={updaterPhase === "installing"}
                disabled={updaterBusy}
                onClick={() => (downloadsActive ? setConfirmInstallOpen(true) : void runInstall())}
              >
                {updaterPhase === "installing"
                  ? t("set.installingUpdate", { v: targetVer })
                  : t("set.installNow", { v: targetVer })}
              </Button>
            )}
            {updaterPhase === "error" && (
              <Button variant="primary" disabled={updaterBusy} onClick={retryUpdate}>
                {t("set.retryUpdate")}
              </Button>
            )}
            {(updaterPhase === "available" || updaterPhase === "ready" || updaterPhase === "error") && (
              <Button variant="ghost" disabled={updaterBusy} onClick={() => openRelease(releaseUrl)}>
                {t("set.releaseNotes")}
              </Button>
            )}
          </div>

          {showProgressBar && (
            <div className="update-progress" aria-live="polite">
              <div
                className="update-progress__track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={updaterPhase === "downloading" && knownTotal ? pct : undefined}
              >
                <div
                  className={updaterPhase === "downloading" && knownTotal
                    ? "update-progress__fill"
                    : "update-progress__fill update-progress__fill--indeterminate"}
                  style={updaterPhase === "downloading" && knownTotal ? { width: `${pct}%` } : undefined}
                />
              </div>
              <p className="muted num">
                {updaterPhase === "verifying"
                  ? t("set.verifyingUpdate")
                  : knownTotal
                    ? t("set.downloadingPct", {
                      v: targetVer,
                      pct,
                      done: formatMb(downloadedBytes),
                      total: formatMb(totalBytes),
                    })
                    : t("set.downloadingUnknown", { v: targetVer, done: formatMb(downloadedBytes) })}
              </p>
            </div>
          )}

          {updaterPhase === "up_to_date" && (
            <p className="muted" role="status">{t("set.upToDate", { v: targetVer })}</p>
          )}
          {updaterPhase === "available" && (
            <p className="muted" role="status">{t("set.updateAvailable", { v: targetVer })}</p>
          )}
          {updaterPhase === "ready" && (
            <p className="muted" role="status">{t("set.updateReady", { v: targetVer })}</p>
          )}
          {updaterPhase === "installing" && (
            <p className="muted" role="status">{t("set.installingUpdate", { v: targetVer })}</p>
          )}
          {updaterPhase === "error" && updateError && <p className="error" role="alert">{updateError}</p>}
        </section>
        )}

        {!offline && (
        <section className="settings__group" aria-labelledby="set-help">
          <h3 id="set-help">{t("set.help")}</h3>
          <div className="settings__row">
            <Button onClick={onReplayTour}>{t("set.replay")}</Button>
          </div>
        </section>
        )}
      </div>
      {error && <p className="error settings-stack__error" role="alert">{error}</p>}
      <ConfirmDialog
        open={confirmInstallOpen}
        title={t("set.confirmInstallTitle")}
        body={t("set.confirmInstallBody")}
        confirmLabel={t("set.confirmInstallAction")}
        cancelLabel={t("set.confirmInstallWait")}
        confirmVariant="primary"
        busy={updaterPhase === "installing"}
        onConfirm={() => void runInstall()}
        onCancel={() => setConfirmInstallOpen(false)}
      />
    </main>
  );
}

// Server mode: who is signed in, a manual library sync, offline mode toggle, and sign-out.
function AccountSection({ offline }: { offline: boolean }) {
  const { t, engine } = useI18n();
  const notify = useToast();
  const [session, setSession] = useState<Session | null>(null);
  const [busy, setBusy] = useState<"sync" | "signout" | null>(null);

  useEffect(() => {
    sessionStatus().then(setSession).catch(() => setSession(null));
  }, [offline]);

  async function run(kind: "sync" | "signout") {
    setBusy(kind);
    try {
      if (kind === "sync") {
        await syncLibrary();
        notify({ message: t("set.synced"), tone: "success", key: "sync" });
      } else {
        await logout();
        window.location.reload(); // back to the sign-in screen with a clean state
      }
    } catch (err) {
      notify({ message: engine(errorText(err)), tone: "error", key: kind });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="settings__group" aria-labelledby="set-account">
      <h3 id="set-account">{t("set.account")}</h3>
      {offline ? (
        <>
          <p className="muted">{t("set.offlineHelp")}</p>
          <div className="settings__row">
            <Button variant="primary" onClick={() => setOfflineMode(false)}>
              {session?.logged_in ? t("set.reconnectOnline") : t("set.goOnline")}
            </Button>
          </div>
        </>
      ) : (
        <>
          {session && <p className="muted">{t("set.accountHelp", { server: session.server ?? "", email: session.email ?? "" })}</p>}
          <div className="settings__row">
            <Button onClick={() => void run("sync")} busy={busy === "sync"} disabled={busy !== null}>{t("set.syncNow")}</Button>
            <Button onClick={() => setOfflineMode(true)} disabled={busy !== null}>{t("set.enterOffline")}</Button>
            <Button variant="ghost" onClick={() => void run("signout")} busy={busy === "signout"} disabled={busy !== null}>{t("set.signOut")}</Button>
          </div>
        </>
      )}
    </section>
  );
}
