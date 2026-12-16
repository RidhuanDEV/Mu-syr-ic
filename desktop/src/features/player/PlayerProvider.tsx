import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { isLibraryTrack, isObject } from "../../lib/types";
import { currentItem, hasNext, hasPrevious, initialQueue, queueReducer, type LoopMode, type PlayItem, type QueueState } from "./queue";

type PlayerApi = {
  state: QueueState;
  current: PlayItem | null;
  playing: boolean;
  assetsReady: boolean;
  markAssetsReady: () => void;
  canNext: boolean;
  canPrevious: boolean;
  volume: number;
  muted: boolean;
  /** The current song failed to load (moved, renamed or deleted). */
  error: boolean;
  /** Exact playback position, for animations that need more than the ~4 Hz time updates. */
  getTime: () => number;
  playList: (items: PlayItem[], start: number, shuffle?: boolean) => void;
  enqueue: (items: PlayItem[]) => void;
  playAt: (index: number) => void;
  toggle: () => void;
  pause: () => void;
  stop: () => void;
  next: () => void;
  previous: () => void;
  seek: (seconds: number) => void;
  setVolume: (value: number) => void;
  toggleMute: () => void;
  toggleShuffle: () => void;
  cycleLoop: () => void;
  remove: (index: number) => void;
  insertUpcoming: (items: PlayItem[], at: number) => void;
  moveUpcoming: (from: number, to: number) => void;
  clearUpcoming: () => void;
  clear: () => void;
};

type PlayerTime = { time: number; duration: number };

const PlayerContext = createContext<PlayerApi | null>(null);
const TimeContext = createContext<PlayerTime>({ time: 0, duration: 0 });

const RESTART_THRESHOLD_S = 3;
const PLAYER_STORAGE_KEY = "musyric.player.v1";
const MAX_SAVED_QUEUE = 500;
const SAVE_THROTTLE_MS = 2000;

type SavedPlayer = {
  volume: number;
  muted: boolean;
  state: QueueState;
  time: number;
};

const isPlayItem = (v: unknown): v is PlayItem =>
  isObject(v) && typeof v.uid === "string" && typeof v.album === "string" && typeof v.artist === "string" && isLibraryTrack(v);

const isLoopMode = (v: unknown): v is LoopMode => v === "off" || v === "all" || v === "one";

function readSavedPlayer(): SavedPlayer {
  const fallback: SavedPlayer = { volume: 0.9, muted: false, state: initialQueue, time: 0 };
  try {
    const raw = window.localStorage.getItem(PLAYER_STORAGE_KEY);
    if (!raw) return fallback;
    const data: unknown = JSON.parse(raw);
    if (!isObject(data)) return fallback;

    const volume = typeof data.volume === "number" && Number.isFinite(data.volume)
      ? Math.min(Math.max(data.volume, 0), 1) : 0.9;
    const muted = typeof data.muted === "boolean" ? data.muted : false;
    const shuffle = typeof data.shuffle === "boolean" ? data.shuffle : false;
    const loop = isLoopMode(data.loop) ? data.loop : "off";
    const time = typeof data.time === "number" && Number.isFinite(data.time) && data.time > 0 ? data.time : 0;

    let queue: PlayItem[] = [];
    let order: number[] = [];
    let pos = -1;
    if (Array.isArray(data.queue) && data.queue.length > 0 && data.queue.length <= MAX_SAVED_QUEUE && data.queue.every(isPlayItem)) {
      queue = data.queue;
      const validOrder = Array.isArray(data.order) &&
        data.order.length === queue.length &&
        data.order.every((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < queue.length);
      order = validOrder ? data.order as number[] : queue.map((_, i) => i);
      if (typeof data.pos === "number" && Number.isInteger(data.pos) && data.pos >= 0 && data.pos < order.length) {
        pos = data.pos;
      }
    }

    return {
      volume,
      muted,
      time: pos >= 0 ? time : 0,
      state: {
        queue,
        order,
        pos,
        loop,
        shuffle,
        wantPlay: false,
        loadToken: pos >= 0 ? 1 : 0,
      },
    };
  } catch {
    return fallback;
  }
}

function writeSavedPlayer(volume: number, muted: boolean, state: QueueState, time: number): void {
  try {
    const keepQueue = state.queue.length <= MAX_SAVED_QUEUE;
    window.localStorage.setItem(PLAYER_STORAGE_KEY, JSON.stringify({
      volume,
      muted,
      shuffle: state.shuffle,
      loop: state.loop,
      queue: keepQueue ? state.queue : [],
      order: keepQueue ? state.order : [],
      pos: keepQueue ? state.pos : -1,
      time: keepQueue && state.pos >= 0 && Number.isFinite(time) ? Math.floor(time) : 0,
    }));
  } catch {
    // storage full or unavailable; ignore
  }
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const savedRef = useRef<SavedPlayer | null>(null);
  if (savedRef.current === null) savedRef.current = readSavedPlayer();
  const initial = savedRef.current;

  const audioRef = useRef<HTMLAudioElement | null>(null);
  if (audioRef.current === null) {
    audioRef.current = new Audio();
    audioRef.current.preload = "metadata";
  }
  const audio = audioRef.current;

  const [state, dispatch] = useReducer(queueReducer, initial.state);
  const [playing, setPlaying] = useState(false);
  const [assetsReady, setAssetsReady] = useState(false);
  const markAssetsReady = useCallback(() => setAssetsReady(true), []);
  const [time, setTime] = useState<PlayerTime>({ time: initial.time, duration: 0 });
  const [volume, setVolumeState] = useState(initial.volume);
  const [muted, setMuted] = useState(initial.muted);
  const [error, setError] = useState(false);
  const current = currentItem(state);

  const pendingSeekRef = useRef<number | null>(initial.time > 0 ? initial.time : null);
  const initialMountRef = useRef(true);
  const latestRef = useRef({ volume, muted, state });
  latestRef.current = { volume, muted, state };
  const lastSaveRef = useRef(0);

  // Audio element -> React state.
  useEffect(() => {
    const onTime = () => {
      const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
      setTime({ time: audio.currentTime, duration: dur });
      const now = Date.now();
      if (now - lastSaveRef.current >= SAVE_THROTTLE_MS) {
        lastSaveRef.current = now;
        const { volume: v, muted: m, state: s } = latestRef.current;
        writeSavedPlayer(v, m, s, audio.currentTime);
      }
    };
    const onLoadedMetadata = () => {
      if (pendingSeekRef.current !== null) {
        const target = Number.isFinite(audio.duration)
          ? Math.min(pendingSeekRef.current, Math.max(audio.duration - 0.5, 0))
          : pendingSeekRef.current;
        pendingSeekRef.current = null;
        audio.currentTime = target;
      }
      onTime();
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => {
      setPlaying(false);
      const { volume: v, muted: m, state: s } = latestRef.current;
      writeSavedPlayer(v, m, s, audio.currentTime);
    };
    const onEnded = () => dispatch({ type: "ended" });
    const onError = () => {
      if (!audio.getAttribute("src")) return;
      setPlaying(false);
      setError(true);
      dispatch({ type: "pause" });
    };
    audio.addEventListener("timeupdate", onTime);
    audio.addEventListener("durationchange", onTime);
    audio.addEventListener("loadedmetadata", onLoadedMetadata);
    audio.addEventListener("play", onPlay);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("error", onError);
    return () => {
      audio.removeEventListener("timeupdate", onTime);
      audio.removeEventListener("durationchange", onTime);
      audio.removeEventListener("loadedmetadata", onLoadedMetadata);
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("error", onError);
      audio.pause();
    };
  }, [audio]);

  // Persist immediately on queue/volume/mute changes and right before window closes.
  useEffect(() => {
    lastSaveRef.current = Date.now();
    writeSavedPlayer(volume, muted, state, pendingSeekRef.current ?? audio.currentTime);
  }, [volume, muted, state, audio]);

  useEffect(() => {
    const onUnload = () => {
      const { volume: v, muted: m, state: s } = latestRef.current;
      writeSavedPlayer(v, m, s, pendingSeekRef.current ?? audio.currentTime);
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [audio]);

  // Load the current song whenever the queue asks for a (re)load, once the asset protocol allows the music dir.
  useEffect(() => {
    if (!assetsReady) return;
    const isInitialRestore = initialMountRef.current;
    initialMountRef.current = false;
    setError(false);
    if (!current) {
      pendingSeekRef.current = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      setTime({ time: 0, duration: 0 });
      return;
    }
    audio.src = convertFileSrc(current.path);
    if (!isInitialRestore) {
      pendingSeekRef.current = null;
      audio.currentTime = 0;
      setTime({ time: 0, duration: 0 });
    }
    if (state.wantPlay) {
      audio.play().catch(() => setPlaying(false));
    }
    // Only a new load token means "load now" (the same song can be reloaded, e.g. "repeat one");
    // play/pause changes without a reload are handled by the next effect.
  }, [state.loadToken, assetsReady]);

  useEffect(() => {
    if (!current || !audio.getAttribute("src")) return;
    if (state.wantPlay && audio.paused) audio.play().catch(() => setPlaying(false));
    if (!state.wantPlay && !audio.paused) audio.pause();
  }, [state.wantPlay, current, audio]);

  useEffect(() => {
    audio.volume = volume;
    audio.muted = muted;
  }, [audio, volume, muted]);

  const api = useMemo<PlayerApi>(() => {
    const resumeOrPlay = () => {
      dispatch({ type: "play" });
      if (current && audio.getAttribute("src") && audio.paused) {
        audio.play().catch(() => setPlaying(false));
      }
    };
    const previous = () => {
      if (audio.currentTime > RESTART_THRESHOLD_S || !hasPrevious(state)) {
        audio.currentTime = 0;
        return;
      }
      dispatch({ type: "previous" });
    };
    return {
      state, current, playing, assetsReady, markAssetsReady, volume, muted, error,
      getTime: () => audio.currentTime,
      canNext: hasNext(state),
      canPrevious: current !== null,
      playList: (items, start, shuffle) => dispatch({ type: "playList", items, start, shuffle }),
      enqueue: (items) => dispatch({ type: "enqueue", items }),
      playAt: (index) => dispatch({ type: "playAt", index }),
      toggle: () => (playing ? dispatch({ type: "pause" }) : resumeOrPlay()),
      pause: () => {
        dispatch({ type: "pause" });
        audio.pause();
      },
      stop: () => {
        dispatch({ type: "pause" });
        audio.pause();
        audio.currentTime = 0;
      },
      next: () => dispatch({ type: "next" }),
      previous,
      seek: (seconds) => {
        if (Number.isFinite(seconds)) audio.currentTime = seconds;
      },
      setVolume: (value) => {
        setVolumeState(Math.min(Math.max(value, 0), 1));
        setMuted(false);
      },
      toggleMute: () => setMuted((m) => !m),
      toggleShuffle: () => dispatch({ type: "toggleShuffle" }),
      cycleLoop: () => dispatch({ type: "cycleLoop" }),
      remove: (index) => dispatch({ type: "remove", index }),
      insertUpcoming: (items, at) => dispatch({ type: "insertUpcoming", items, at }),
      moveUpcoming: (from, to) => dispatch({ type: "moveUpcoming", from, to }),
      clearUpcoming: () => dispatch({ type: "clearUpcoming" }),
      clear: () => dispatch({ type: "clear" }),
    };
  }, [state, current, playing, assetsReady, markAssetsReady, volume, muted, error, audio]);

  // Windows media keys and the system media overlay.
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;
    session.metadata = current
      ? new MediaMetadata({
        title: current.title, artist: current.artist, album: current.album,
        artwork: assetsReady && current.cover ? [{ src: convertFileSrc(current.cover), sizes: "600x600", type: "image/jpeg" }] : [],
      })
      : null;
    session.playbackState = current ? (playing ? "playing" : "paused") : "none";
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ["play", () => {
        dispatch({ type: "play" });
        if (current && audio.getAttribute("src") && audio.paused) {
          audio.play().catch(() => setPlaying(false));
        }
      }],
      ["pause", () => dispatch({ type: "pause" })],
      ["stop", api.stop],
      ["nexttrack", api.next],
      ["previoustrack", api.previous],
    ];
    for (const [action, handler] of handlers) session.setActionHandler(action, handler);
    return () => {
      for (const [action] of handlers) session.setActionHandler(action, null);
    };
  }, [current, playing, assetsReady, api]);

  return (
    <PlayerContext.Provider value={api}>
      <TimeContext.Provider value={time}>{children}</TimeContext.Provider>
    </PlayerContext.Provider>
  );
}

export function usePlayer(): PlayerApi {
  const api = useContext(PlayerContext);
  if (!api) throw new Error("usePlayer must be used inside <PlayerProvider>");
  return api;
}

/** Playback position; only components that show time should read it (it changes ~4 times a second). */
export const usePlayerTime = (): PlayerTime => useContext(TimeContext);
