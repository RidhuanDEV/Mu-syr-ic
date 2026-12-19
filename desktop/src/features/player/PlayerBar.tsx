import { useEffect, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";
import { IconButton } from "../../components/ui/IconButton";
import { Marquee } from "../../components/ui/Marquee";
import { Slider } from "../../components/ui/Slider";
import { useToast } from "../../components/ui/Toast";
import { useI18n } from "../../lib/i18n";
import { formatTime } from "../../lib/lrc";
import { usePlaylists } from "../../lib/playlists";
import { usePlayer, usePlayerTime } from "./PlayerProvider";
import { upcoming } from "./queue";

const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(target.tagName));

function SeekBar() {
  const { t } = useI18n();
  const { current, seek } = usePlayer();
  const { time, duration } = usePlayerTime();
  return (
    <div className="player__seek">
      <span className="num muted">{formatTime(time)}</span>
      <Slider label={t("player.seek")} value={time} max={duration || 1} step={1} disabled={!current || duration === 0}
        valueText={t("player.timeOf", { a: formatTime(time), b: formatTime(duration) })} onChange={seek} />
      <span className="num muted">{formatTime(duration)}</span>
    </div>
  );
}

function MiniProgress() {
  const { current } = usePlayer();
  const { time, duration } = usePlayerTime();
  const ratio = current && duration > 0 ? Math.min(Math.max(time / duration, 0), 1) : 0;
  return (
    <span className="player__mini-progress" aria-hidden="true">
      <span className="player__mini-progress-fill" style={{ transform: `scaleX(${ratio.toFixed(4)})` }} />
    </span>
  );
}

type Props = {
  nowPlayingOpen: boolean;
  queueExpanded: boolean;
  onNowPlaying: () => void;
  onQueue: () => void;
  /** Omitted on phones, which have no separate mini-player window. */
  onMiniMode?: () => void;
};

export function PlayerBar({ nowPlayingOpen, queueExpanded, onNowPlaying, onQueue, onMiniMode }: Props) {
  const { t } = useI18n();
  const notify = useToast();
  const p = usePlayer();
  const { isFavorite, toggleFavorite } = usePlaylists();
  const { current, playing, state } = p;
  const currentFav = current ? isFavorite(current.path) : false;
  const waiting = upcoming(state).length;
  const coverSrc = current?.cover && p.assetsReady ? convertFileSrc(current.cover) : "";
  const [coverError, setCoverError] = useState(false);

  useEffect(() => {
    setCoverError(false);
  }, [coverSrc]);

  // A song that fails to load (moved, renamed, deleted) is announced once, with a way forward.
  const failedTitle = p.error ? current?.title : undefined;
  const canSkip = p.canNext;
  const skip = p.next;
  useEffect(() => {
    if (!failedTitle) return;
    notify({
      message: t("toast.playFailed", { title: failedTitle }), tone: "error", key: "play-failed",
      action: canSkip ? { label: t("toast.skip"), onClick: skip } : undefined,
    });
    // Keyed on the failure only: a re-render of the same failure must not toast again.
  }, [failedTitle, state.loadToken]);

  // Space: play/pause. Ctrl+Left / Ctrl+Right: previous / next. Ignored while typing or on a button.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target) || e.altKey || e.metaKey) return;
      if (e.key === " " && !e.ctrlKey && current) {
        e.preventDefault();
        p.toggle();
      } else if (e.ctrlKey && e.key === "ArrowRight" && p.canNext) {
        e.preventDefault();
        p.next();
      } else if (e.ctrlKey && e.key === "ArrowLeft" && p.canPrevious) {
        e.preventDefault();
        p.previous();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [p, current]);

  const loopLabel = t(state.loop === "off" ? "player.loop.off" : state.loop === "all" ? "player.loop.all" : "player.loop.one");

  return (
    <footer className="player" aria-label={t("player.label")} data-tour="player">
      <MiniProgress />
      {current ? (
        <Button variant="row" onClick={onNowPlaying} aria-label={t("player.open", { title: current.title })}>
          {coverSrc && !coverError ? (
            <img key={coverSrc} className="player__cover" src={coverSrc} alt="" width={52} height={52} onError={() => setCoverError(true)} />
          ) : (
            <span className="player__cover player__cover--empty" aria-hidden="true"><Icon name="note" size={22} /></span>
          )}
          <span className="player__text">
            <span className="player__title-row">
              {playing && <span className="eq" aria-hidden="true"><span /><span /><span /></span>}
              <Marquee className="player__title" text={current.title} active={playing} />
            </span>
            <Marquee className="player__artist muted" text={`${current.artist} · ${current.album}`} active={playing} />
          </span>
        </Button>
      ) : (
        <div className="player__now">
          <span className="player__cover player__cover--empty" aria-hidden="true"><Icon name="note" size={22} /></span>
          <span className="player__text">
            <span className="player__title">{t("player.nothing")}</span>
            <span className="muted player__artist">{t("player.nothingHint")}</span>
          </span>
        </div>
      )}

      <div className="player__center">
        <div className="player__controls">
          <span className="player__extra">
            <IconButton icon="shuffle" label={t(state.shuffle ? "player.shuffleOn" : "player.shuffleOff")} pressed={state.shuffle}
              onClick={p.toggleShuffle} />
          </span>
          <IconButton icon="previous" label={t("player.previous")} onClick={p.previous} disabled={!p.canPrevious} />
          <IconButton icon={playing ? "pause" : "play"} size="lg" label={t(playing ? "player.pause" : "player.play")}
            onClick={p.toggle} disabled={state.queue.length === 0} />
          <span className="player__extra">
            <IconButton icon="stop" label={t("player.stop")} onClick={p.stop} disabled={!current} />
          </span>
          <IconButton icon="next" label={t("player.next")} onClick={p.next} disabled={!p.canNext} />
          <span className="player__extra">
            <IconButton icon={state.loop === "one" ? "repeatOne" : "repeat"} label={loopLabel}
              pressed={state.loop !== "off"} onClick={p.cycleLoop} />
          </span>
        </div>
        <SeekBar />
        {p.error && <p className="error player__error">{t("player.error")}</p>}
      </div>

      <div className="player__side">
        <IconButton
          icon={currentFav ? "heartFilled" : "heart"}
          label={current ? t(currentFav ? "pl.unfavTrack" : "pl.favTrack", { title: current.title }) : t("pl.favGeneric")}
          pressed={currentFav}
          disabled={!current}
          onClick={() => {
            if (current) toggleFavorite(current.path);
          }}
        />
        <IconButton icon="lyrics" label={t("player.nowPlaying")} pressed={nowPlayingOpen} disabled={!current} onClick={onNowPlaying} />
        <IconButton icon="queue" label={t("player.queue", { n: waiting })} pressed={queueExpanded} onClick={onQueue} />
        {onMiniMode && <IconButton icon="miniPlayer" label={t("player.miniMode")} onClick={onMiniMode} />}
        <IconButton icon={p.muted || p.volume === 0 ? "muted" : "volume"} label={t(p.muted ? "player.unmute" : "player.mute")}
          pressed={p.muted} onClick={p.toggleMute} />
        <div className="player__volume">
          <Slider label={t("player.volume")} value={p.muted ? 0 : Math.round(p.volume * 100)} max={100}
            valueText={`${p.muted ? 0 : Math.round(p.volume * 100)}%`} onChange={(v) => p.setVolume(v / 100)} />
        </div>
      </div>
    </footer>
  );
}
