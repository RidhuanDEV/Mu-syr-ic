import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { formatEta, formatSpeed } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import { IS_ANDROID } from "../../lib/nativeAudio";
import { useUpdates } from "./UpdateProvider";

export function UpdateBanner({ downloadsActive }: { downloadsActive: boolean }) {
  const { t } = useI18n();
  const {
    phase, info, progress, dismissed, canAutoApply,
    startUpdate, applyUpdate, openPermissionSettings, dismissBanner,
  } = useUpdates();

  if (dismissed || !info?.has_update) return null;
  if (phase !== "available" && phase !== "downloading" && phase !== "ready" && phase !== "needs_permission" && phase !== "installing") {
    return null;
  }

  const pct = progress?.percent !== null && progress?.percent !== undefined ? Math.round(progress.percent) : null;
  const speed = formatSpeed(progress?.speed_bps);
  const eta = formatEta(progress?.eta_seconds);

  return (
    <aside className="update-banner" role="status" aria-live="polite" data-phase={phase}>
      <div className="update-banner__body">
        <span className="update-banner__text">
          {phase === "downloading" && (
            <>
              <strong>{t("upd.downloading", { v: info.latest_version })}</strong>
              <span className="muted num">
                {[pct !== null ? `${pct}%` : null, speed, eta].filter(Boolean).join(" · ")}
              </span>
            </>
          )}
          {phase === "ready" && (
            <>
              <strong>{t("upd.ready", { v: info.latest_version })}</strong>
              {downloadsActive && !IS_ANDROID && (
                <span className="muted">{t("upd.downloadsActiveWarn")}</span>
              )}
            </>
          )}
          {phase === "available" && (
            <strong>{t("upd.available", { v: info.latest_version })}</strong>
          )}
          {phase === "needs_permission" && (
            <strong>{t("upd.needsPermission")}</strong>
          )}
          {phase === "installing" && (
            <strong>{t("upd.installing")}</strong>
          )}
        </span>
        {phase === "downloading" && (
          <div
            className={`xfer-bar__track update-banner__track${pct === null ? " xfer-bar__track--indeterminate" : ""}`}
            role="progressbar"
            aria-label={t("upd.downloading", { v: info.latest_version })}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct !== null ? pct : undefined}
          >
            <div
              className="xfer-bar__fill"
              style={pct !== null ? { transform: `scaleX(${pct / 100})` } : undefined}
            />
          </div>
        )}
      </div>

      <div className="update-banner__actions">
        {phase === "ready" && (
          <Button variant="primary" onClick={() => void applyUpdate()}>
            {IS_ANDROID ? t("upd.installNow") : t("upd.restartNow")}
          </Button>
        )}
        {phase === "available" && (
          <Button variant="primary" onClick={() => void startUpdate()}>
            {canAutoApply ? t("upd.updateNow") : t("set.downloadUpdate", { v: info.latest_version })}
          </Button>
        )}
        {phase === "needs_permission" && (
          <>
            <Button variant="primary" onClick={() => void openPermissionSettings()}>{t("upd.openSettings")}</Button>
            <Button variant="ghost" onClick={() => void applyUpdate()}>{t("upd.installNow")}</Button>
          </>
        )}
        {phase !== "installing" && (
          <IconButton icon="close" label={t("toast.close")} onClick={dismissBanner} />
        )}
      </div>
    </aside>
  );
}
