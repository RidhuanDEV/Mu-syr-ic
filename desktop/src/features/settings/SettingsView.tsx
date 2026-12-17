import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Button } from "../../components/ui/Button";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useToast } from "../../components/ui/Toast";
import { useI18n, type Lang, type MessageKey } from "../../lib/i18n";
import { errorText } from "../../lib/load";
import { request, SERVER_MODE } from "../../lib/engine";
import { logout, sessionStatus, setOfflineMode, syncLibrary, type Session } from "../../lib/remote";
import { isSettings, isUpdateInfo, type Settings, type UpdateInfo } from "../../lib/types";

const QUALITY_HINT: Record<string, MessageKey> = { "128": "set.q128", "192": "set.q192", "256": "set.q256" };
const LANGUAGES: readonly { value: Lang; label: string }[] = [
  { value: "id", label: "Bahasa Indonesia" },
  { value: "en", label: "English" },
];

type Props = { settings: Settings | null; downloadsActive: boolean; onReplayTour: () => void; offline?: boolean };

export function SettingsView({ settings, downloadsActive, onReplayTour, offline = false }: Props) {
  const { t, engine, lang, setLang } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState("0.1.0");
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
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

  async function checkUpdate() {
    setCheckingUpdate(true);
    setUpdateError(null);
    try {
      const info = await request("check_update", { current_version: version }, isUpdateInfo);
      setUpdateInfo(info);
    } catch (err) {
      setUpdateError(engine(errorText(err)));
    } finally {
      setCheckingUpdate(false);
    }
  }

  function openRelease(url: string) {
    void invoke("open_release_url", { url }).catch((err: unknown) =>
      notify({ message: engine(errorText(err)), tone: "error", key: "update-open" }));
  }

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
            <Button onClick={() => void checkUpdate()} busy={checkingUpdate}>
              {checkingUpdate ? t("set.checkingUpdate") : t("set.checkUpdate")}
            </Button>
            {updateInfo?.has_update && (
              <>
                <Button variant="primary" onClick={() => openRelease(updateInfo.download_url ?? updateInfo.release_url)}>
                  {t("set.downloadUpdate", { v: updateInfo.latest_version })}
                </Button>
                <Button variant="ghost" onClick={() => openRelease(updateInfo.release_url)}>
                  {t("set.releaseNotes")}
                </Button>
              </>
            )}
          </div>
          {updateInfo && (
            <p className="muted" role="status">
              {updateInfo.has_update
                ? t("set.updateAvailable", { v: updateInfo.latest_version })
                : t("set.upToDate", { v: updateInfo.latest_version })}
            </p>
          )}
          {updateError && <p className="error" role="alert">{updateError}</p>}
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
