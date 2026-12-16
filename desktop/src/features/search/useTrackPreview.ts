import { useCallback, useEffect, useRef, useState } from "react";
import type { TrackKey } from "../../lib/types";
import { usePlayer } from "../player/PlayerProvider";

export type PreviewStatus = "idle" | "loading" | "playing" | "error";

export type TrackPreview = {
  activeKey: TrackKey | null;
  status: PreviewStatus;
  progress: number;
  toggle: (key: TrackKey, url: string) => void;
  stop: () => void;
};

/** Isolated 30s iTunes preview player synchronized with the main PlayerProvider for audio focus. */
export function useTrackPreview(): TrackPreview {
  const player = usePlayer();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  if (audioRef.current === null) {
    audioRef.current = new Audio();
    audioRef.current.preload = "none";
  }
  const audio = audioRef.current;

  const seqRef = useRef(0);
  const playerRef = useRef(player);
  playerRef.current = player;

  const [activeKey, setActiveKey] = useState<TrackKey | null>(null);
  const [status, setStatus] = useState<PreviewStatus>("idle");
  const [progress, setProgress] = useState(0);

  const stop = useCallback(() => {
    seqRef.current += 1;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    setActiveKey(null);
    setStatus("idle");
    setProgress(0);
  }, [audio]);

  useEffect(() => {
    audio.volume = player.volume;
    audio.muted = player.muted;
  }, [audio, player.volume, player.muted]);

  // Stop preview if the user resumes or starts the main player.
  useEffect(() => {
    if (player.playing && (status === "loading" || status === "playing")) {
      stop();
    }
  }, [player.playing, status, stop]);

  useEffect(() => {
    const onPlaying = () => {
      if (!audio.getAttribute("src")) return;
      setStatus("playing");
    };
    const onTimeUpdate = () => {
      if (!audio.getAttribute("src")) return;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setProgress(Math.min(Math.max(audio.currentTime / audio.duration, 0), 1));
      }
    };
    const onEnded = () => {
      if (!audio.getAttribute("src")) return;
      setActiveKey(null);
      setStatus("idle");
      setProgress(0);
    };
    const onError = () => {
      if (!audio.getAttribute("src")) return;
      audio.removeAttribute("src");
      setStatus("error");
      setProgress(0);
    };
    audio.addEventListener("playing", onPlaying);
    audio.addEventListener("timeupdate", onTimeUpdate);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("error", onError);
    return () => {
      audio.removeEventListener("playing", onPlaying);
      audio.removeEventListener("timeupdate", onTimeUpdate);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("error", onError);
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    };
  }, [audio]);

  const toggle = useCallback((key: TrackKey, url: string) => {
    if (!url) return;
    if (activeKey === key && (status === "loading" || status === "playing")) {
      stop();
      return;
    }

    const seq = ++seqRef.current;
    if (playerRef.current.playing) {
      playerRef.current.pause();
    }
    audio.pause();
    audio.src = url;
    setActiveKey(key);
    setStatus("loading");
    setProgress(0);

    audio.play().catch(() => {
      if (seq !== seqRef.current) return;
      setStatus("error");
      setProgress(0);
    });
  }, [activeKey, status, stop, audio]);

  return { activeKey, status, progress, toggle, stop };
}
