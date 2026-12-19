import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { Icon } from "../../components/ui/Icon";
import { IconButton } from "../../components/ui/IconButton";
import { Marquee } from "../../components/ui/Marquee";
import { Slider } from "../../components/ui/Slider";
import { SurfaceButton } from "../../components/ui/SurfaceButton";
import { useI18n } from "../../lib/i18n";
import { activeLineIndex, formatTime, lrcOffsetSeconds, parseLrc } from "../../lib/lrc";
import { request } from "../../lib/engine";
import { isLyrics } from "../../lib/types";
import { DEFAULT_MINI_ACCENT, extractCoverAccent } from "./coverColor";
import { LEAD_SECONDS, readSongOffsetMs } from "./lyricsState";
import { usePlayer, usePlayerTime } from "./PlayerProvider";

export const MINI_COMPACT_WIDTH = 348;
export const MINI_LYRICS_WIDTH = 636;
export const MINI_HEIGHT = 132;

const MINI_LYRICS_STORAGE_KEY = "musyric.miniLyrics.v1";
const MINI_AUTOHIDE_STORAGE_KEY = "musyric.miniAutoHide.v1";
const MINI_OPACITY_STORAGE_KEY = "musyric.miniOpacity.v1";
const AUTO_HIDE_DELAY_MS = 650;

export function readMiniLyricsPref(): boolean {
  try {
    return window.localStorage.getItem(MINI_LYRICS_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

function saveMiniLyricsPref(on: boolean): void {
  try {
    window.localStorage.setItem(MINI_LYRICS_STORAGE_KEY, on ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}

function readMiniAutoHidePref(): boolean {
  try {
    return window.localStorage.getItem(MINI_AUTOHIDE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function saveMiniAutoHidePref(on: boolean): void {
  try {
    window.localStorage.setItem(MINI_AUTOHIDE_STORAGE_KEY, on ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}

export function readMiniOpacity(): number {
  try {
    const raw = window.localStorage.getItem(MINI_OPACITY_STORAGE_KEY);
    if (!raw) return 0.95;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 0.95;
    return Math.min(Math.max(parsed, 0.4), 1);
  } catch {
    return 0.95;
  }
}

function saveMiniOpacity(value: number): void {
  try {
    window.localStorage.setItem(MINI_OPACITY_STORAGE_KEY, String(value));
  } catch {
    // ignore storage errors
  }
}

type Props = {
  onExpand: () => void;
  onClose: () => void;
};

export function MiniPlayerView({ onExpand, onClose }: Props) {
  const { t } = useI18n();
  const player = usePlayer();
  const { current, playing, state, getTime } = player;
  const { time, duration } = usePlayerTime();

  const [lyricsWanted, setLyricsWanted] = useState(readMiniLyricsPref);
  const [autoHide, setAutoHide] = useState(readMiniAutoHidePref);
  const [collapsed, setCollapsed] = useState(false);
  const [opacity, setOpacity] = useState(readMiniOpacity);
  const [opacityOpen, setOpacityOpen] = useState(false);
  const [syncedText, setSyncedText] = useState<string | null>(null);
  const [accent, setAccent] = useState(DEFAULT_MINI_ACCENT);
  const [coverError, setCoverError] = useState(false);

  const hideTimerRef = useRef<number | null>(null);
  const pointerDownRef = useRef(false);

  const path = current?.path;
  const coverSrc = current?.cover && player.assetsReady ? convertFileSrc(current.cover) : "";

  useEffect(() => {
    setCoverError(false);
  }, [coverSrc]);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHideTimer, [clearHideTimer]);

  useEffect(() => {
    const onPointerUp = () => {
      pointerDownRef.current = false;
    };
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("blur", onPointerUp);
    return () => {
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("blur", onPointerUp);
    };
  }, []);

  useEffect(() => {
    if (!path) {
      setSyncedText(null);
      return;
    }
    let cancelled = false;
    setSyncedText(null);
    request("lyrics", { path }, isLyrics)
      .then((data) => {
        if (!cancelled) setSyncedText(data.synced);
      })
      .catch(() => {
        if (!cancelled) setSyncedText(null);
      });
    return () => {
      cancelled = true;
    };
  }, [path]);

  useEffect(() => {
    if (!coverSrc) {
      setAccent(DEFAULT_MINI_ACCENT);
      return;
    }
    let cancelled = false;
    void extractCoverAccent(coverSrc).then((color) => {
      if (!cancelled) setAccent(color);
    });
    return () => {
      cancelled = true;
    };
  }, [coverSrc]);

  const lines = useMemo(() => (syncedText ? parseLrc(syncedText) : []), [syncedText]);
  const shift = useMemo(() => {
    if (!syncedText || !path) return 0;
    return LEAD_SECONDS + lrcOffsetSeconds(syncedText) + readSongOffsetMs(path) / 1000;
  }, [syncedText, path]);

  const hasSynced = lines.length > 0;
  const showLyrics = lyricsWanted && hasSynced;
  const currentWidth = showLyrics ? MINI_LYRICS_WIDTH : MINI_COMPACT_WIDTH;
  const widthRef = useRef(currentWidth);
  widthRef.current = currentWidth;

  useEffect(() => {
    if (collapsed) return;
    void invoke("mini_resize", { width: currentWidth, height: MINI_HEIGHT }).catch(() => undefined);
  }, [currentWidth, collapsed]);

  const pausedAt = playing ? -1 : time;
  const [active, setActive] = useState(() => activeLineIndex(lines, getTime() + shift));

  useEffect(() => {
    const check = () => setActive(activeLineIndex(lines, getTime() + shift));
    check();
    if (!playing || lines.length === 0) return;
    let frame = 0;
    const loop = () => {
      check();
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [lines, shift, getTime, playing, pausedAt]);

  function toggleLyrics() {
    setLyricsWanted((prev) => {
      const next = !prev;
      saveMiniLyricsPref(next);
      return next;
    });
  }

  function toggleAutoHide() {
    setAutoHide((prev) => {
      const next = !prev;
      saveMiniAutoHidePref(next);
      clearHideTimer();
      if (next) {
        setOpacityOpen(false);
        void invoke("mini_resize", { width: widthRef.current, height: MINI_HEIGHT, snapTop: true }).catch(() => undefined);
      } else if (collapsed) {
        setCollapsed(false);
        void invoke("mini_set_collapsed", { collapsed: false, width: widthRef.current, height: MINI_HEIGHT }).catch(() => undefined);
      }
      return next;
    });
  }

  function updateOpacityPct(pct: number) {
    const next = Math.min(Math.max(pct / 100, 0.4), 1);
    setOpacity(next);
    saveMiniOpacity(next);
    void invoke("mini_set_opacity", { opacity: next }).catch(() => undefined);
  }

  const expandFromNotch = useCallback(() => {
    clearHideTimer();
    if (!collapsed) return;
    setCollapsed(false);
    void invoke("mini_set_collapsed", { collapsed: false, width: widthRef.current, height: MINI_HEIGHT }).catch(() => undefined);
  }, [clearHideTimer, collapsed]);

  const scheduleAutoHide = useCallback(() => {
    clearHideTimer();
    if (!autoHide || collapsed || opacityOpen || pointerDownRef.current) return;
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      setCollapsed(true);
      void invoke("mini_set_collapsed", { collapsed: true, width: widthRef.current, height: MINI_HEIGHT }).catch(() => undefined);
    }, AUTO_HIDE_DELAY_MS);
  }, [clearHideTimer, autoHide, collapsed, opacityOpen]);

  function onMouseDown(e: MouseEvent<HTMLElement>) {
    if (e.button !== 0) return;
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest("button, input, a, [role='slider'], .mini__opacity")) {
      pointerDownRef.current = true;
      return;
    }
    e.preventDefault();
    void invoke("mini_drag").catch(() => undefined);
  }

  const remaining = duration > 0 ? Math.max(duration - time, 0) : 0;
  const prevLine = active > 0 ? (lines[active - 1]?.text || "\u266a") : "";
  const currLine = active >= 0 ? (lines[active]?.text || "\u266a") : "";
  const nextLine = active >= 0 ? (lines[active + 1]?.text ?? "") : (lines[0]?.text || "\u266a");

  const lyricsLabel = !hasSynced
    ? t("mini.lyricsUnavailable")
    : showLyrics
      ? t("mini.lyricsHide")
      : t("mini.lyricsShow");
  const stickLabel = autoHide ? t("mini.autoHideOn") : t("mini.stickOn");
  const opacityPct = Math.round(opacity * 100);
  const notchRef = useRef<HTMLButtonElement | null>(null);
  const miniRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    notchRef.current?.style.setProperty("--mini-accent", accent);
    miniRef.current?.style.setProperty("--mini-accent", accent);
  }, [accent, collapsed]);

  if (collapsed) {
    return (
      <SurfaceButton
        ref={notchRef}
        className="mini-notch"
        data-playing={playing || undefined}
        aria-label={t("mini.notchLabel")}
        title={t("mini.notchLabel")}
        onMouseEnter={expandFromNotch}
        onClick={expandFromNotch}
        onFocus={expandFromNotch}
      >
        <span className="mini-notch__bar" aria-hidden="true" />
      </SurfaceButton>
    );
  }

  return (
    <section
      ref={miniRef}
      className="mini"
      aria-label={t("mini.label")}
      data-lyrics={showLyrics || undefined}
      onMouseDown={onMouseDown}
      onMouseEnter={clearHideTimer}
      onMouseLeave={scheduleAutoHide}
    >
      <div className="mini__win" data-open={opacityOpen || undefined}>
        {opacityOpen && (
          <div className="mini__opacity" role="group" aria-label={t("mini.opacity")}>
            <Slider
              label={t("mini.opacity")}
              value={opacityPct}
              min={40}
              max={100}
              step={5}
              valueText={t("mini.opacityValue", { pct: opacityPct })}
              onChange={updateOpacityPct}
            />
            <span className="num mini__opacity-val">{opacityPct}%</span>
          </div>
        )}
        <SurfaceButton
          className="mini__win-btn"
          aria-label={t("mini.opacity")}
          aria-pressed={opacityOpen}
          title={t("mini.opacity")}
          onClick={() => setOpacityOpen((v) => !v)}
        >
          <Icon name="opacity" size={14} />
        </SurfaceButton>
        <SurfaceButton
          className="mini__win-btn"
          aria-label={stickLabel}
          aria-pressed={!autoHide}
          title={stickLabel}
          onClick={toggleAutoHide}
        >
          <Icon name="pin" size={14} />
        </SurfaceButton>
        <SurfaceButton
          className="mini__win-btn"
          aria-label={t("mini.expand")}
          title={t("mini.expand")}
          onClick={onExpand}
        >
          <Icon name="expand" size={14} />
        </SurfaceButton>
        <SurfaceButton
          className="mini__win-btn mini__win-btn--close"
          aria-label={t("mini.close")}
          title={t("mini.close")}
          onClick={onClose}
        >
          <Icon name="close" size={14} />
        </SurfaceButton>
      </div>

      <div className="mini__left">
        <div className="mini__head">
          {coverSrc && !coverError ? (
            <img key={coverSrc} className="mini__cover" src={coverSrc} alt="" width={50} height={50} draggable={false} onError={() => setCoverError(true)} />
          ) : (
            <span className="mini__cover mini__cover--empty" aria-hidden="true">
              <Icon name="note" size={20} />
            </span>
          )}
          <div className="mini__meta">
            {current ? (
              <>
                <Marquee className="mini__title" text={current.title} active={playing} />
                <Marquee className="mini__artist" text={current.artist} active={playing} />
              </>
            ) : (
              <>
                <span className="mini__title">{t("player.nothing")}</span>
                <span className="mini__artist">{t("player.nothingHint")}</span>
              </>
            )}
          </div>
        </div>

        <div className="mini__seek">
          <span className="num mini__time">{formatTime(time)}</span>
          <Slider
            label={t("player.seek")}
            value={time}
            max={duration || 1}
            step={1}
            disabled={!current || duration === 0}
            valueText={t("player.timeOf", { a: formatTime(time), b: formatTime(duration) })}
            onChange={player.seek}
          />
          <span className="num mini__time">-{formatTime(remaining)}</span>
        </div>

        <div className="mini__controls">
          <IconButton
            icon="quoteLyrics"
            label={lyricsLabel}
            pressed={showLyrics}
            disabled={!hasSynced}
            onClick={toggleLyrics}
          />
          <IconButton
            icon="previous"
            label={t("player.previous")}
            disabled={!player.canPrevious}
            onClick={player.previous}
          />
          <IconButton
            icon={playing ? "pause" : "play"}
            label={t(playing ? "player.pause" : "player.play")}
            disabled={state.queue.length === 0}
            onClick={player.toggle}
          />
          <IconButton
            icon="next"
            label={t("player.next")}
            disabled={!player.canNext}
            onClick={player.next}
          />
        </div>
      </div>

      {showLyrics && (
        <div className="mini__lyrics" aria-live="polite">
          <p className="mini__line mini__line--past">{prevLine}</p>
          <p className="mini__line mini__line--active">{currLine}</p>
          <p className="mini__line mini__line--future">{nextLine}</p>
        </div>
      )}
    </section>
  );
}
