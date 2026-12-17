import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";
import { IconButton } from "../../components/ui/IconButton";
import { useToast } from "../../components/ui/Toast";
import { useI18n } from "../../lib/i18n";
import { errorText } from "../../lib/load";
import { activeLineIndex, lrcOffsetSeconds, parseLrc, type LyricLine } from "../../lib/lrc";
import { request } from "../../lib/engine";
import { isLyrics, type Lyrics } from "../../lib/types";
import { LEAD_SECONDS, OFFSET_COARSE_MS, OFFSET_STEP_MS, useLyricOffset } from "./lyricsState";
import { usePlayer, usePlayerTime } from "./PlayerProvider";
import { upcoming } from "./queue";

type LyricsLoad = { state: "loading" } | { state: "error"; message: string } | { state: "ok"; data: Lyrics };

const MANUAL_SCROLL_PAUSE_MS = 4000;
const LAST_LINE_SECONDS = 5;
const MAX_IMPORT_BYTES = 48 * 1024;

const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The line being sung: its text fills from dim to bright, left to right, in step with the audio.
 * Painted every frame from the audio clock straight into a CSS variable, so the wipe is smooth
 * without re-rendering React 60 times a second. The first paint happens before the browser draws,
 * so a new line never flashes at the wrong fill.
 */
function SungLine({ line, end, shift, pausedAt }: { line: LyricLine; end: number; shift: number; pausedAt: number }) {
  const { getTime, playing } = usePlayer();
  const ref = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const maxVocalSpan = Math.max(1.2, Math.min(6.0, line.text.length * 0.085));
    const span = Math.max(Math.min(end - line.time, maxVocalSpan), 0.25);
    const paint = () => {
      const done = reducedMotion() ? 1 : Math.min(Math.max((getTime() + shift - line.time) / span, 0), 1);
      el.style.setProperty("--sung", `${(done * 100).toFixed(2)}%`);
    };
    paint();
    if (!playing) return;
    let frame = 0;
    const loop = () => {
      paint();
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [line, end, shift, getTime, playing, pausedAt]);

  return <span ref={ref} className="karaoke">{line.text || "\u266a"}</span>;
}

function formatOffset(ms: number): string {
  const s = (ms / 1000).toFixed(1);
  return ms > 0 ? `+${s}` : s;
}

function SyncedLyrics({ source, path, onSaveOffset, savingOffset, actions }: {
  source: string;
  path: string;
  onSaveOffset?: (totalMs: number) => Promise<void>;
  savingOffset: boolean;
  actions: ReactNode;
}) {
  const { t } = useI18n();
  const { seek, getTime, playing } = usePlayer();
  const { time, duration } = usePlayerTime();
  const lines = useMemo(() => parseLrc(source), [source]);
  const fileOffset = useMemo(() => lrcOffsetSeconds(source), [source]);
  const [offsetMs, setOffsetMs] = useLyricOffset(path);
  const shift = LEAD_SECONDS + fileOffset + offsetMs / 1000;
  // While paused, the ~4 Hz time only changes on a seek; that is when the lines must be re-read.
  const pausedAt = playing ? -1 : time;
  const [active, setActive] = useState(() => activeLineIndex(lines, getTime() + shift));
  const [toolsOpen, setToolsOpen] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);
  const pausedUntil = useRef(0);

  // The active line follows the audio clock every frame, not the ~4 Hz timeupdate event, so the next
  // line takes over the moment its timestamp passes (the previous one is drawn fully sung at once).
  useEffect(() => {
    const check = () => setActive(activeLineIndex(lines, getTime() + shift));
    check();
    if (!playing) return;
    let frame = 0;
    const loop = () => {
      check();
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [lines, shift, getTime, playing, pausedAt]);

  useEffect(() => {
    if (Date.now() < pausedUntil.current || active < 0) return;
    const list = listRef.current;
    const el = list?.children[active];
    if (!list || !(el instanceof HTMLElement)) return;
    const listRect = list.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const target = list.scrollTop + (elRect.top - listRect.top) - (list.clientHeight - elRect.height) / 2;
    list.scrollTo({
      top: Math.max(0, target),
      behavior: reducedMotion() ? "auto" : "smooth",
    });
  }, [active]);

  if (lines.length === 0) return (
    <div className="np-empty-lyrics">
      <p className="muted">{t("np.noTiming")}</p>
      {actions}
    </div>
  );

  // Scrolling by hand stops the auto-follow for a moment, so the list doesn't fight the user.
  const pauseFollow = () => { pausedUntil.current = Date.now() + MANUAL_SCROLL_PAUSE_MS; };
  const fileOffsetMs = Math.round(fileOffset * 1000);
  const save = () => {
    if (!onSaveOffset) return;
    void onSaveOffset(fileOffsetMs + offsetMs).then(() => setOffsetMs(0)).catch(() => undefined);
  };

  return (
    <>
      <div className="np-sync-bar">
        <Button variant="ghost" aria-expanded={toolsOpen} onClick={() => setToolsOpen((v) => !v)}>
          <Icon name="settings" size={16} />
          <span>{t("np.tools")}</span>
          {offsetMs !== 0 && <span className="badge badge--live num">{t("np.syncValue", { v: formatOffset(offsetMs) })}</span>}
          <Icon name={toolsOpen ? "chevronUp" : "chevronDown"} size={16} />
        </Button>
      </div>
      <div className="np-sync" data-open={toolsOpen || undefined} role="group" aria-label={t("np.sync")} title={t("np.syncHelp")}>
        <span className="eyebrow">{t("np.sync")}</span>
        <Button variant="ghost" aria-label={t("np.syncLaterStep", { s: "0.5" })} onClick={() => setOffsetMs(offsetMs - OFFSET_COARSE_MS)}>{"\u2212"}0.5</Button>
        <Button variant="ghost" aria-label={t("np.syncLater")} onClick={() => setOffsetMs(offsetMs - OFFSET_STEP_MS)}>{"\u2212"}0.1</Button>
        <span className="num np-sync__value" aria-live="polite">{t("np.syncValue", { v: formatOffset(offsetMs) })}</span>
        <Button variant="ghost" aria-label={t("np.syncEarlier")} onClick={() => setOffsetMs(offsetMs + OFFSET_STEP_MS)}>+0.1</Button>
        <Button variant="ghost" aria-label={t("np.syncEarlierStep", { s: "0.5" })} onClick={() => setOffsetMs(offsetMs + OFFSET_COARSE_MS)}>+0.5</Button>
        {fileOffsetMs !== 0 && <span className="muted num np-sync__file">{t("np.syncFileOffset", { v: formatOffset(fileOffsetMs) })}</span>}
        {offsetMs !== 0 && (
          <>
            <Button variant="ghost" onClick={() => setOffsetMs(0)}>{t("np.syncReset")}</Button>
            {onSaveOffset && <Button variant="ghost" busy={savingOffset} onClick={save}>{t("np.syncSave")}</Button>}
          </>
        )}
        <span className="muted np-sync__hint">{t("np.syncHint")}</span>
        {actions}
      </div>
      <ol ref={listRef} className="np-lyrics" onWheel={pauseFollow} onTouchMove={pauseFollow}>
        {lines.map((l, i) => {
          const next = lines[i + 1];
          const end = next ? next.time : Math.min(l.time + LAST_LINE_SECONDS, duration || l.time + LAST_LINE_SECONDS);
          const state = i === active ? "active" : i < active ? "past" : "future";
          return (
            <li key={`${l.time}-${i}`} className="np-lyrics__line" data-state={state} aria-current={i === active ? "true" : undefined}>
              {/* Seeking to a line lands exactly where that line lights up, offset included. */}
              <Button variant="ghost" onClick={() => seek(Math.max(l.time - shift, 0))}>
                {i === active ? <SungLine line={l} end={end} shift={shift} pausedAt={pausedAt} /> : <span>{l.text || "\u266a"}</span>}
              </Button>
            </li>
          );
        })}
      </ol>
    </>
  );
}

function LyricsPane({ offline }: { offline: boolean }) {
  const { t, engine } = useI18n();
  const notify = useToast();
  const { current } = usePlayer();
  const [load, setLoad] = useState<LyricsLoad>({ state: "loading" });
  const [busy, setBusy] = useState<"refetch" | "import" | "save" | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const path = current?.path;

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    setLoad({ state: "loading" });
    request("lyrics", { path }, isLyrics)
      .then((data) => !cancelled && setLoad({ state: "ok", data }))
      .catch((err: unknown) => !cancelled && setLoad({ state: "error", message: errorText(err) }));
    return () => { cancelled = true; };
  }, [path]);

  async function onPickFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = "";
    if (!file || !path) return;
    if (file.size > MAX_IMPORT_BYTES) {
      notify({ message: t("np.importTooBig"), tone: "error", key: "lyrics-action" });
      return;
    }
    const text = await file.text();
    if (!text.trim()) {
      notify({ message: t("np.importEmpty"), tone: "error", key: "lyrics-action" });
      return;
    }
    setBusy("import");
    try {
      const data = await request("save_lyrics", { path, text }, isLyrics);
      setLoad({ state: "ok", data });
      notify({ message: t("np.importSaved"), tone: "success", key: "lyrics-action" });
    } catch (err) {
      notify({ message: engine(errorText(err)), tone: "error", key: "lyrics-action" });
    } finally {
      setBusy(null);
    }
  }

  async function onRefetch() {
    if (!path) return;
    setBusy("refetch");
    try {
      const data = await request("refetch_lyrics", { path }, isLyrics);
      setLoad({ state: "ok", data });
      const found = Boolean(data.synced || data.plain);
      notify({ message: t(found ? "np.refetchFound" : "np.refetchNotFound"), tone: found ? "success" : "info", key: "lyrics-action" });
    } catch (err) {
      notify({ message: engine(errorText(err)), tone: "error", key: "lyrics-action" });
    } finally {
      setBusy(null);
    }
  }

  async function onSaveOffset(totalMs: number) {
    if (!path) return;
    setBusy("save");
    try {
      const data = await request("save_lyrics_offset", { path, offset_ms: totalMs }, isLyrics);
      setLoad({ state: "ok", data });
      notify({ message: t("np.syncSaved"), tone: "success", key: "lyrics-action" });
    } catch (err) {
      notify({ message: engine(errorText(err)), tone: "error", key: "lyrics-action" });
      throw err;
    } finally {
      setBusy(null);
    }
  }

  const actions = offline ? null : (
    <span className="np-actions">
      <input ref={fileRef} type="file" accept=".lrc,.txt,text/plain" hidden onChange={(e) => void onPickFile(e)} />
      <Button variant="ghost" busy={busy === "refetch"} disabled={busy !== null} onClick={() => void onRefetch()}>
        {busy === "refetch" ? t("np.refetching") : t("np.refetch")}
      </Button>
      <Button variant="ghost" busy={busy === "import"} disabled={busy !== null} onClick={() => fileRef.current?.click()}>
        {t("np.importLrc")}
      </Button>
    </span>
  );

  if (load.state === "loading") return <p className="muted">{t("np.loadingLyrics")}</p>;
  if (load.state === "error") return <p className="error" role="alert">{engine(load.message)}</p>;
  if (load.data.synced && path) {
    return (
      <SyncedLyrics
        source={load.data.synced}
        path={path}
        onSaveOffset={offline ? undefined : onSaveOffset}
        savingOffset={busy === "save"}
        actions={actions}
      />
    );
  }
  if (load.data.plain) {
    return (
      <div className="np-plain">
        <div className="np-plain__head">
          <p className="muted">{t("np.plainNote")}</p>
          {actions}
        </div>
        <p className="np-plain__text">{load.data.plain}</p>
      </div>
    );
  }
  return (
    <div className="np-empty-lyrics">
      <p className="muted">{t("np.noLyrics")}</p>
      {actions}
    </div>
  );
}

export function NowPlayingView({ onBack, queueExpanded = false, onQueue, offline = false }: {
  onBack: () => void;
  queueExpanded?: boolean;
  onQueue?: () => void;
  offline?: boolean;
}) {
  const { t } = useI18n();
  const { current, assetsReady, state } = usePlayer();
  const waiting = upcoming(state).length;
  const coverSrc = current?.cover && assetsReady ? convertFileSrc(current.cover) : "";
  const [coverError, setCoverError] = useState(false);

  useEffect(() => {
    setCoverError(false);
  }, [coverSrc]);

  return (
    <main className="np">
      <div className="np__bar">
        <Button variant="ghost" onClick={onBack}>
          <Icon name="chevronLeft" size={18} />
          <span>{t("np.back")}</span>
        </Button>
        {onQueue && (
          <span className="np__queue-btn">
            <IconButton icon="queue" label={t("player.queue", { n: waiting })} pressed={queueExpanded} onClick={onQueue} />
            {waiting > 0 && <span className="np__queue-count num" aria-hidden="true">{waiting}</span>}
          </span>
        )}
      </div>
      {!current ? (
        <p className="muted np__empty">{t("np.none")}</p>
      ) : (
        <div className="np__layout">
          <section className="np__info" aria-label={t("np.eyebrow")}>
            {coverSrc && !coverError ? (
              <img key={coverSrc} className="np__cover" src={coverSrc} width={420} height={420}
                alt={t("np.coverAlt", { album: current.album })} fetchPriority="high" onError={() => setCoverError(true)} />
            ) : (
              <span className="np__cover np__cover--empty" aria-hidden="true"><Icon name="note" size={64} /></span>
            )}
            <div className="np__text">
              <p className="eyebrow">{t("np.eyebrow")}</p>
              <h2 className="np__title">{current.title}</h2>
              <p className="muted np__meta">{current.artist} · {current.album}</p>
            </div>
          </section>
          <section className="np__lyrics" aria-label={t("np.lyrics")}>
            <LyricsPane key={current.path} offline={offline} />
          </section>
        </div>
      )}
    </main>
  );
}
