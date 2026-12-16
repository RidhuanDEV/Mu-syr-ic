import { useState } from "react";
import { Button } from "../../components/ui/Button";
import { useI18n, type MessageKey } from "../../lib/i18n";
import { errorText } from "../../lib/load";
import { request } from "../../lib/engine";
import { isObject, type JobState, type QueueJob } from "../../lib/types";

const STATE_KEY: Record<JobState, MessageKey> = {
  queued: "dl.state.queued",
  running: "dl.state.running",
  finished: "dl.state.finished",
  cancelled: "dl.state.cancelled",
};

const isAck = (v: unknown): v is Record<string, unknown> => isObject(v);

export function DownloadsView({ jobs }: { jobs: QueueJob[] }) {
  const { t, engine } = useI18n();
  const [error, setError] = useState<string | null>(null);
  const active = jobs.filter((j) => j.state === "queued" || j.state === "running");
  const done = jobs.filter((j) => j.state === "finished" || j.state === "cancelled").reverse();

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
      {jobs.length === 0 && <p className="muted">{t("dl.empty")}</p>}
      {active.length > 0 && (
        <ol className="jobs" aria-label={t("dl.activeList")}>
          {active.map((j, i) => (
            <li key={j.job_id} className="job" data-state={j.state}>
              <div className="job__text">
                <span className="job__title">{j.album}</span>
                <span className="muted">
                  {j.artist} · {j.state === "queued" ? t("dl.inLine", { n: i }) : t("dl.progress", { done: j.finished, total: j.total })}
                </span>
              </div>
              <progress max={j.total || 1} value={j.finished} aria-label={t("dl.progressLabel", { album: j.album })} />
              <span className={`badge ${j.state === "running" ? "badge--live" : "badge--partial"}`}>{t(STATE_KEY[j.state])}</span>
              <Button variant="ghost" onClick={() => void cancel(j.job_id)}>
                {t(j.state === "running" ? "dl.stopAfter" : "dl.remove")}
              </Button>
            </li>
          ))}
        </ol>
      )}
      {done.length > 0 && (
        <>
          <h3 className="downloads__sub">{t("dl.recent")}</h3>
          <ol className="jobs">
            {done.map((j) => (
              <li key={j.job_id} className="job" data-state={j.state}>
                <div className="job__text">
                  <span className="job__title">{j.album}</span>
                  <span className="muted">{j.artist} · {t("dl.processed", { done: j.finished, total: j.total })}</span>
                </div>
                <span className="badge badge--partial">{t(STATE_KEY[j.state])}</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </main>
  );
}
