import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { Icon } from "../../components/ui/Icon";
import { IconButton } from "../../components/ui/IconButton";
import { Marquee } from "../../components/ui/Marquee";
import { Slider } from "../../components/ui/Slider";
import { useI18n } from "../../lib/i18n";
import { activeLineIndex, formatTime, lrcOffsetSeconds, parseLrc, type LyricLine } from "../../lib/lrc";
import { request } from "../../lib/engine";
import { usePlaylists } from "../../lib/playlists";
import { isLyrics } from "../../lib/types";
import { DEFAULT_MINI_ACCENT, extractCoverAccent } from "./coverColor";
import { LEAD_SECONDS, readSongOffsetMs } from "./lyricsState";
import { usePlayer, usePlayerTime } from "./PlayerProvider";
import { upcoming } from "./queue";
import { groupQueueUpcoming } from "./upcomingGroups";
import appLogo from "../../../src-tauri/icons/64x64.png";

export const MINI_WIDTH = 376;
export const MINI_DECK_HEIGHT = 176;
export const MINI_DRAWER_HEIGHT = 256;
export const MINI_EXPANDED_HEIGHT = MINI_DECK_HEIGHT + MINI_DRAWER_HEIGHT;

const MINI_OPACITY_STORAGE_KEY = "musyric.miniOpacity.v1";
const MINI_POS_STORAGE_KEY = "musyric.miniPos.v1";
const MANUAL_SCROLL_PAUSE_MS = 4000;
const LAST_LINE_SECONDS = 5;

type MiniDrawer = "none" | "playlist" | "lyrics";

type LyricsState =
  | { state: "idle"; synced: null; plain: null }
  | { state: "loading"; synced: null; plain: null }
  | { state: "error"; synced: null; plain: null }
  | { state: "ok"; synced: string | null; plain: string | null };

const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function readMiniPos(): [number, number] | null {
  try {
    const raw = window.localStorage.getItem(MINI_POS_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "number" &&
      typeof parsed[1] === "number" &&
      Number.isFinite(parsed[0]) &&
      Number.isFinite(parsed[1])
    ) {
      return [Math.round(parsed[0]), Math.round(parsed[1])];
    }
    return null;
  } catch {
    return null;
  }
}

export function saveMiniPos(pos: [number, number] | null): void {
  try {
    if (!pos) window.localStorage.removeItem(MINI_POS_STORAGE_KEY);
    else window.localStorage.setItem(MINI_POS_STORAGE_KEY, JSON.stringify([Math.round(pos[0]), Math.round(pos[1])]));
  } catch {
    // ignore storage errors
  }
}

export function readMiniOpacity(): number {
  try {
    const raw = window.localStorage.getItem(MINI_OPACITY_STORAGE_KEY);
    if (!raw) return 0.96;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 0.96;
    return Math.min(Math.max(parsed, 0.4), 1);
  } catch {
    return 0.96;
  }
}

function saveMiniOpacity(value: number): void {
  try {
    window.localStorage.setItem(MINI_OPACITY_STORAGE_KEY, String(value));
  } catch {
    // ignore storage errors
  }
}

function MiniSungLine({
  line,
  end,
  shift,
  pausedAt,
}: {
  line: LyricLine;
  end: number;
  shift: number;
  pausedAt: number;
}) {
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

function MiniLyricsDrawer({
  path,
  lyricsLoad,
  duration,
}: {
  path: string | undefined;
  lyricsLoad: LyricsState;
  duration: number;
}) {
  const { t } = useI18n();
  const { seek, getTime, playing } = usePlayer();
  const { time } = usePlayerTime();
  const listRef = useRef<HTMLOListElement>(null);
  const pausedUntilRef = useRef(0);

  const lines = useMemo(() => (lyricsLoad.synced ? parseLrc(lyricsLoad.synced) : []), [lyricsLoad.synced]);
  const shift = useMemo(() => {
    if (!lyricsLoad.synced || !path) return 0;
    return LEAD_SECONDS + lrcOffsetSeconds(lyricsLoad.synced) + readSongOffsetMs(path) / 1000;
  }, [lyricsLoad.synced, path]);

  const pausedAt = playing ? -1 : time;
  const [active, setActive] = useState(() => activeLineIndex(lines, getTime() + shift));

  // Reset manual scroll pause when changing tracks so the new track centers cleanly.
  useEffect(() => {
    pausedUntilRef.current = 0;
  }, [path]);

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

  useEffect(() => {
    if (Date.now() < pausedUntilRef.current || active < 0) return;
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

  const pauseFollow = () => {
    pausedUntilRef.current = Date.now() + MANUAL_SCROLL_PAUSE_MS;
  };

  if (!path) {
    return <p className="mini__drawer-empty muted">{t("mini.lyricsNoSong")}</p>;
  }
  if (lyricsLoad.state === "loading") {
    return <p className="mini__drawer-empty muted">{t("np.loadingLyrics")}</p>;
  }
  if (lyricsLoad.state === "error") {
    return <p className="mini__drawer-empty muted">{t("mini.lyricsEmpty")}</p>;
  }
  if (lines.length > 0) {
    return (
      <ol
        ref={listRef}
        className="mini__lyrics-scroll"
        aria-live="polite"
        onWheel={pauseFollow}
        onTouchMove={pauseFollow}
        onPointerDown={pauseFollow}
      >
        {lines.map((line, i) => {
          const next = lines[i + 1];
          const end = next ? next.time : Math.min(line.time + LAST_LINE_SECONDS, duration || line.time + LAST_LINE_SECONDS);
          const lineState = i === active ? "active" : i < active ? "past" : "future";
          return (
            <li
              key={`${line.time}-${i}`}
              className="mini__lyric-row"
              data-state={lineState}
              aria-current={i === active ? "true" : undefined}
            >
              <button
                type="button"
                className="mini__lyric-btn"
                onClick={() => seek(Math.max(line.time - shift, 0))}
              >
                {i === active ? (
                  <MiniSungLine line={line} end={end} shift={shift} pausedAt={pausedAt} />
                ) : (
                  <span>{line.text || "\u266a"}</span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
    );
  }
  if (lyricsLoad.plain) {
    return (
      <div className="mini__plain-scroll">
        <p className="mini__plain-note muted">{t("np.plainNote")}</p>
        <p className="mini__plain-text">{lyricsLoad.plain}</p>
      </div>
    );
  }
  return <p className="mini__drawer-empty muted">{t("mini.lyricsEmpty")}</p>;
}

type Props = {
  onExpand: () => void;
  onClose: () => void;
  backRef?: { current: (() => boolean) | null };
};

export function MiniPlayerView({ onExpand, onClose, backRef }: Props) {
  const { t } = useI18n();
  const player = usePlayer();
  const { isFavorite, toggleFavorite } = usePlaylists();
  const { current, playing, state } = player;
  const { time, duration } = usePlayerTime();

  const [drawer, setDrawer] = useState<MiniDrawer>("none");
  const [opacity, setOpacity] = useState(readMiniOpacity);
  const [opacityOpen, setOpacityOpen] = useState(false);
  const [lyricsLoad, setLyricsLoad] = useState<LyricsState>({ state: "idle", synced: null, plain: null });
  const [accent, setAccent] = useState(DEFAULT_MINI_ACCENT);
  const [coverError, setCoverError] = useState(false);

  const path = current?.path;
  const currentFav = current ? isFavorite(current.path) : false;
  const coverSrc = current?.cover && player.assetsReady ? convertFileSrc(current.cover) : "";
  const waitingCount = upcoming(state).length;
  const upcomingGroups = useMemo(
    () => (drawer === "playlist" ? groupQueueUpcoming(state) : []),
    [drawer, state],
  );

  useEffect(() => {
    setCoverError(false);
  }, [coverSrc]);

  // Layered Escape handling: close opacity popover -> close drawer -> exit mini mode.
  if (backRef) {
    backRef.current = () => {
      if (opacityOpen) {
        setOpacityOpen(false);
        return true;
      }
      if (drawer !== "none") {
        setDrawer("none");
        return true;
      }
      return false;
    };
  }

  useEffect(() => {
    if (!path) {
      setLyricsLoad({ state: "idle", synced: null, plain: null });
      return;
    }
    let cancelled = false;
    setLyricsLoad({ state: "loading", synced: null, plain: null });
    request("lyrics", { path }, isLyrics)
      .then((data) => {
        if (!cancelled) setLyricsLoad({ state: "ok", synced: data.synced, plain: data.plain });
      })
      .catch(() => {
        if (!cancelled) setLyricsLoad({ state: "error", synced: null, plain: null });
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

  const drawerOpen = drawer !== "none";
  const targetHeight = drawerOpen ? MINI_EXPANDED_HEIGHT : MINI_DECK_HEIGHT;

  // Window height depends only on drawer open/closed — switching songs never resizes the window.
  useEffect(() => {
    void invoke("mini_resize", {
      width: MINI_WIDTH,
      height: targetHeight,
      drawerOpen,
    }).catch(() => undefined);
  }, [targetHeight, drawerOpen]);

  function toggleDrawer(target: "playlist" | "lyrics") {
    setOpacityOpen(false);
    setDrawer((prev) => (prev === target ? "none" : target));
  }

  function updateOpacityPct(pct: number) {
    const next = Math.min(Math.max(pct / 100, 0.4), 1);
    setOpacity(next);
    saveMiniOpacity(next);
    void invoke("mini_set_opacity", { opacity: next }).catch(() => undefined);
  }

  function onMouseDown(e: MouseEvent<HTMLElement>) {
    if (e.button !== 0) return;
    const target = e.target as Element | null;
    if (
      target?.closest(
        "button, input, a, [role='slider'], .mini__opacity, .mini__drawer-body, .mini__drawer-list, .mini__lyrics-scroll, .mini__plain-scroll",
      )
    ) {
      return;
    }
    e.preventDefault();
    void invoke("mini_drag").catch(() => undefined);
  }

  const loopLabel = t(
    state.loop === "off" ? "player.loop.off" : state.loop === "all" ? "player.loop.all" : "player.loop.one",
  );
  const playlistLabel = drawer === "playlist" ? t("mini.playlistHide") : t("mini.playlistShow");
  const lyricsLabel = drawer === "lyrics" ? t("mini.lyricsHide") : t("mini.lyricsShow");
  const opacityPct = Math.round(opacity * 100);
  const volumePct = player.muted ? 0 : Math.round(player.volume * 100);
  const style = { "--mini-accent": accent } as CSSProperties;

  return (
    <section
      className="mini"
      aria-label={t("mini.label")}
      data-drawer={drawerOpen ? drawer : undefined}
      style={style}
      onMouseDown={onMouseDown}
    >
      <div className="mini__deck">
        <header className="mini__titlebar">
          <span className="mini__brand">
            <img className="mini__logo" src={appLogo} alt="" width={16} height={16} draggable={false} />
            <span>Mu(syr)ic</span>
          </span>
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
            <button
              type="button"
              className="mini__win-btn"
              aria-label={t("mini.opacity")}
              aria-pressed={opacityOpen}
              title={t("mini.opacity")}
              onClick={() => setOpacityOpen((v) => !v)}
            >
              <Icon name="opacity" size={14} />
            </button>
            <button
              type="button"
              className="mini__win-btn"
              aria-label={t("mini.expand")}
              title={t("mini.expand")}
              onClick={onExpand}
            >
              <Icon name="expand" size={14} />
            </button>
            <button
              type="button"
              className="mini__win-btn mini__win-btn--close"
              aria-label={t("mini.close")}
              title={t("mini.close")}
              onClick={onClose}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </header>

        <div className="mini__deck-top">
          {coverSrc && !coverError ? (
            <img
              key={coverSrc}
              className="mini__cover"
              src={coverSrc}
              alt=""
              width={60}
              height={60}
              draggable={false}
              onError={() => setCoverError(true)}
            />
          ) : (
            <span className="mini__cover mini__cover--empty" aria-hidden="true">
              <Icon name="note" size={24} />
            </span>
          )}

          <div className="mini__info">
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

            <div className="mini__volume">
              <button
                type="button"
                className="mini__vol-btn"
                aria-label={t(player.muted ? "player.unmute" : "player.mute")}
                aria-pressed={player.muted}
                title={t(player.muted ? "player.unmute" : "player.mute")}
                onClick={player.toggleMute}
              >
                <Icon name={player.muted || player.volume === 0 ? "muted" : "volume"} size={15} />
              </button>
              <Slider
                label={t("player.volume")}
                value={volumePct}
                max={100}
                valueText={`${volumePct}%`}
                onChange={(v) => player.setVolume(v / 100)}
              />
            </div>
          </div>
        </div>

        <div className="mini__seek">
          <div className="mini__seek-times num">
            <span>{formatTime(time)}</span>
            <span>{duration > 0 ? formatTime(duration) : ""}</span>
          </div>
          <Slider
            label={t("player.seek")}
            value={time}
            max={duration || 1}
            step={1}
            disabled={!current || duration === 0}
            valueText={t("player.timeOf", { a: formatTime(time), b: formatTime(duration) })}
            onChange={player.seek}
          />
        </div>

        <div className="mini__controls">
          <div className="mini__transport">
            <IconButton
              icon="previous"
              label={t("player.previous")}
              disabled={!player.canPrevious}
              onClick={player.previous}
            />
            <IconButton
              icon={playing ? "pause" : "play"}
              size="lg"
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

          <div className="mini__modes">
            <IconButton
              icon="shuffle"
              label={t(state.shuffle ? "player.shuffleOn" : "player.shuffleOff")}
              pressed={state.shuffle}
              onClick={player.toggleShuffle}
            />
            <IconButton
              icon={state.loop === "one" ? "repeatOne" : "repeat"}
              label={loopLabel}
              pressed={state.loop !== "off"}
              onClick={player.cycleLoop}
            />
            <IconButton
              icon={currentFav ? "heartFilled" : "heart"}
              label={current ? t(currentFav ? "pl.unfavTrack" : "pl.favTrack", { title: current.title }) : t("pl.favGeneric")}
              pressed={currentFav}
              disabled={!current}
              onClick={() => {
                if (current) toggleFavorite(current.path);
              }}
            />
          </div>

          <div className="mini__toggles">
            <button
              type="button"
              className="mini__toggle-btn"
              aria-label={playlistLabel}
              aria-pressed={drawer === "playlist"}
              aria-expanded={drawer === "playlist"}
              title={playlistLabel}
              onClick={() => toggleDrawer("playlist")}
            >
              <Icon name="queue" size={14} />
              <span>{t("mini.playlist")}</span>
            </button>
            <button
              type="button"
              className="mini__toggle-btn"
              aria-label={lyricsLabel}
              aria-pressed={drawer === "lyrics"}
              aria-expanded={drawer === "lyrics"}
              title={lyricsLabel}
              onClick={() => toggleDrawer("lyrics")}
            >
              <Icon name="quoteLyrics" size={14} />
              <span>{t("mini.lyrics")}</span>
            </button>
          </div>
        </div>
      </div>

      {drawerOpen && (
        <div className="mini__drawer" role="region" aria-label={drawer === "playlist" ? t("queue.aria") : t("np.lyrics")}>
          <div className="mini__drawer-head">
            <span className="mini__drawer-title">
              <span className="eyebrow">{drawer === "playlist" ? t("mini.playlist") : t("mini.lyrics")}</span>
              {drawer === "playlist" && waitingCount > 0 && (
                <span className="mini__drawer-count num">
                  {t(state.shuffle ? "queue.shuffled" : "queue.count", { n: waitingCount })}
                </span>
              )}
            </span>
            <button
              type="button"
              className="mini__win-btn"
              aria-label={t("mini.drawerClose")}
              title={t("mini.drawerClose")}
              onClick={() => setDrawer("none")}
            >
              <Icon name="close" size={14} />
            </button>
          </div>

          <div className="mini__drawer-body">
            {drawer === "playlist" ? (
              upcomingGroups.length === 0 ? (
                <p className="mini__drawer-empty muted">{t("mini.playlistEmpty")}</p>
              ) : (
                <div className="mini__drawer-list">
                  {upcomingGroups.map((group) => (
                    <section key={group.key} className="mini__group" aria-label={`${group.album} — ${group.artist}`}>
                      <header className="mini__group-head" title={`${group.album} · ${group.artist}`}>
                        <span className="mini__group-album">{group.album}</span>
                        <span className="mini__group-artist muted">{group.artist}</span>
                      </header>
                      <ol className="mini__group-list">
                        {group.items.map((row) => {
                          const hasDur = typeof row.item.duration === "number" && Number.isFinite(row.item.duration) && row.item.duration > 0;
                          return (
                            <li key={row.item.uid} className="mini__queue-row">
                              <button
                                type="button"
                                className="mini__queue-play"
                                aria-label={t("queue.playNow", { title: row.item.title })}
                                onClick={() => player.playAt(row.queueIndex)}
                              >
                                <span className="mini__queue-no num" aria-hidden="true">{row.position}</span>
                                <span className="mini__queue-title" title={row.item.title}>{row.item.title}</span>
                                {hasDur && (
                                  <span className="mini__queue-dur num">{formatTime(row.item.duration as number)}</span>
                                )}
                              </button>
                              <button
                                type="button"
                                className="mini__queue-rm"
                                aria-label={t("queue.remove", { title: row.item.title })}
                                title={t("queue.remove", { title: row.item.title })}
                                onClick={() => player.remove(row.queueIndex)}
                              >
                                <Icon name="close" size={13} />
                              </button>
                            </li>
                          );
                        })}
                      </ol>
                    </section>
                  ))}
                </div>
              )
            ) : (
              <MiniLyricsDrawer path={path} lyricsLoad={lyricsLoad} duration={duration} />
            )}
          </div>
        </div>
      )}
    </section>
  );
}
