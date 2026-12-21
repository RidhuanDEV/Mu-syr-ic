import { useEffect, useState } from "react";
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";
import { formatBytes, formatEta, formatSpeed } from "../../lib/format";
import { useI18n, type MessageKey } from "../../lib/i18n";
import { errorText } from "../../lib/load";
import { request } from "../../lib/engine";
import { isObject, type JobState, type QueueJob, type SyncProgressEvent, type TrackEvent, type TrackStage } from "../../lib/types";

const STATE_KEY: Record<JobState, MessageKey> = {
  queued: "dl.state.queued",
  running: "dl.state.running",
  finished: "dl.state.finished",
  cancelled: "dl.state.cancelled",
};

const STAGE_KEY: Record<TrackStage, MessageKey> = {
  searching: "stage.searching",
  downloading: "stage.downloading",
  lyrics: "stage.lyrics",
  tagging: "stage.tagging",
  done: "stage.done",
  skipped: "stage.skipped",
  not_found: "stage.not_found",
  failed: "stage.failed",
};

const STALL_THRESHOLD_MS = 8000;
const isAck = (v: unknown): v is Record<string, unknown> => isObject(v);

export type ActiveTrackSnapshot = TrackEvent & { updatedAt: number };

type Props = {
  jobs: QueueJob[];
  activeTracks?: ReadonlyMap<number, ActiveTrackSnapshot>;
  syncProgress?: SyncProgressEvent | null;
  failedByJob?: ReadonlyMap<number, number[][]>;
  onRetryFailed?: (job: QueueJob, keys: number[][]) => Promise<void>;
};

export function DownloadsView({ jobs, activeTracks, syncProgress = null, failedByJob, onRetryFailed }: Props) {
  const { t, engine } = useI18n();
  const [error, setError] = useState<string | null>(null);
  const [retryingJobId, setRetryingJobId] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const active = jobs.filter((j) => j.state === "queued" || j.state === "running");
  const done = jobs.filter((j) => j.state === "finished" || j.state === "cancelled").reverse();
  const hasRunning = active.some((j) => j.state === "running");

  // Re-evaluate stall indicator once per second only while a job is actively running.
  useEffect(() => {
    if (!hasRunning) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  async function cancel(jobId: number | null) {
    setError(null);
    try {
      await request("cancel", jobId === null ? {} : { job_id: jobId }, isAck);
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <main className="library">
      <div className="lib-head">
        <h2>{t("dl.title")}</h2>
        {active.length > 1 && <Button onClick={() => void cancel(null)}>{t("dl.cancelAll")}</Button>}
      </div>
      {error && <p className="error" role="alert">{engine(error)}</p>}

      {syncProgress && (
        <section className="job job--sync" aria-live="polite" aria-label={t("dl.syncingTitle")}>
          <div className="job__top">
            <div className="job__text">
              <span className="job__title">{t("dl.syncingTitle")}</span>
              <span className="muted num">
                {syncProgress.title} · {syncProgress.file_index}/{syncProgress.file_total}
              </span>
            </div>
            <span className="badge badge--live num">
              {syncProgress.percent !== null ? `${Math.round(syncProgress.percent)}%` : t("dl.syncingBadge")}
            </span>
          </div>
          <div className="xfer-bar">
            <div className={`xfer-bar__track${syncProgress.percent === null ? " xfer-bar__track--indeterminate" : ""}`}>
              <div
                className="xfer-bar__fill"
                style={syncProgress.percent !== null ? { transform: `scaleX(${syncProgress.percent / 100})` } : undefined}
              />
            </div>
            <div className="xfer-bar__stats muted num">
              <span>
                {syncProgress.total_bytes
                  ? `${formatBytes(syncProgress.downloaded_bytes)} / ${formatBytes(syncProgress.total_bytes)}`
                  : formatBytes(syncProgress.downloaded_bytes)}
              </span>
              {formatSpeed(syncProgress.speed_bps) && <span>{formatSpeed(syncProgress.speed_bps)}</span>}
              {formatEta(syncProgress.eta_seconds) && <span>{formatEta(syncProgress.eta_seconds)}</span>}
            </div>
          </div>
        </section>
      )}

      {jobs.length === 0 && !syncProgress && <p className="muted">{t("dl.empty")}</p>}
      {active.length > 0 && (
        <ol className="jobs" aria-label={t("dl.activeList")}>
          {active.map((j, i) => {
            const live = j.state === "running" ? activeTracks?.get(j.job_id) : undefined;
            const xfer = live?.stage === "downloading" ? live.progress ?? null : null;
            const trackPct = xfer?.percent !== null && xfer?.percent !== undefined
              ? Math.min(Math.max(xfer.percent, 0), 100)
              : null;
            const trackFraction = live && live.stage === "downloading" && trackPct !== null
              ? trackPct / 100
              : live && (live.stage === "lyrics" || live.stage === "tagging")
                ? 0.92
                : 0;
            const albumRatio = j.total > 0
              ? Math.min(Math.max((j.finished + trackFraction) / j.total, 0), 1)
              : 0;
            const albumPct = Math.round(albumRatio * 100);
            const speedText = formatSpeed(xfer?.speed_bps);
            const etaText = formatEta(xfer?.eta_seconds);
            const stalled = live?.stage === "downloading" &&
              (xfer?.speed_bps === 0 || (now - live.updatedAt) > STALL_THRESHOLD_MS);
            const isPostDownload = live?.stage === "lyrics" || live?.stage === "tagging" ||
              (live?.stage === "downloading" && trackPct === 100);
            const indeterminate = j.state === "running" && (
              !live || live.stage === "searching" || isPostDownload || (live.stage === "downloading" && trackPct === null)
            );

            return (
              <li key={j.job_id} className="job" data-state={j.state}>
                <div className="job__top">
                  <div className="job__text">
                    <span className="job__title">{j.album}</span>
                    <span className="muted num">
                      {j.artist} · {j.state === "queued"
                        ? t("dl.inLine", { n: i })
                        : t("dl.progress", { done: j.finished, total: j.total })}
                    </span>
                  </div>
                  <div className="job__controls">
                    <span className={`badge ${j.state === "running" ? "badge--live" : "badge--partial"} num`}>
                      {j.state === "running" ? `${albumPct}%` : t(STATE_KEY[j.state])}
                    </span>
                    <Button variant="ghost" onClick={() => void cancel(j.job_id)}>
                      {t(j.state === "running" ? "dl.stopAfter" : "dl.remove")}
                    </Button>
                  </div>
                </div>

                {j.state === "running" && (
                  <div className="xfer-bar" role="progressbar"
                    aria-label={t("dl.progressLabel", { album: j.album })}
                    aria-valuemin={0} aria-valuemax={100} aria-valuenow={albumPct}>
                    <div className={`xfer-bar__track${indeterminate ? " xfer-bar__track--indeterminate" : ""}`}>
                      <div
                        className="xfer-bar__fill"
                        style={indeterminate ? undefined : { transform: `scaleX(${trackPct !== null ? trackPct / 100 : Math.max(albumRatio, 0.04)})` }}
                      />
                    </div>
                    <div className="xfer-bar__stats muted num">
                      <span className="xfer-bar__trackname">
                        {live
                          ? `${live.title} · ${stalled
                            ? t("dl.stalled")
                            : isPostDownload && live.stage === "downloading"
                              ? t("dl.converting")
                              : t(STAGE_KEY[live.stage])}`
                          : t("dl.preparing")}
                      </span>
                      <span className="xfer-bar__metrics">
                        {trackPct !== null && <span>{Math.round(trackPct)}%</span>}
                        {xfer && xfer.downloaded_bytes > 0 && (
                          <span>
                            {xfer.total_bytes
                              ? `${formatBytes(xfer.downloaded_bytes)} / ${formatBytes(xfer.total_bytes)}`
                              : formatBytes(xfer.downloaded_bytes)}
                          </span>
                        )}
                        {speedText && <span>{speedText}</span>}
                        {etaText && <span>{etaText}</span>}
                      </span>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {done.length > 0 && (
        <>
          <h3 className="downloads__sub">{t("dl.recent")}</h3>
          <ol className="jobs">
            {done.map((j) => {
              const failedKeys = failedByJob?.get(j.job_id) ?? [];
              return (
                <li key={j.job_id} className="job job--done" data-state={j.state}>
                  <div className="job__top">
                    <div className="job__text">
                      <span className="job__title">{j.album}</span>
                      <span className="muted num">{j.artist} · {t("dl.processed", { done: j.finished, total: j.total })}</span>
                    </div>
                    <div className="job__controls">
                      {failedKeys.length > 0 && onRetryFailed && (
                        <Button
                          variant="ghost"
                          busy={retryingJobId === j.job_id}
                          disabled={retryingJobId !== null}
                          onClick={() => {
                            setRetryingJobId(j.job_id);
                            setError(null);
                            void onRetryFailed(j, failedKeys)
                              .catch((err: unknown) => setError(errorText(err)))
                              .finally(() => setRetryingJobId(null));
                          }}
                        >
                          <Icon name="refresh" size={16} />
                          <span>{t("dl.retryFailed", { n: failedKeys.length })}</span>
                        </Button>
                      )}
                      <span className={`badge ${failedKeys.length > 0 ? "badge--danger" : "badge--partial"}`}>
                        {failedKeys.length > 0 && j.state === "finished" ? t("dl.state.failed") : t(STATE_KEY[j.state])}
                      </span>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </main>
  );
}
