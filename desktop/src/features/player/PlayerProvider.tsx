import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import * as nativeAudio from "../../lib/nativeAudio";
import { IS_ANDROID, type NativePlaybackState, type NativeTrack } from "../../lib/nativeAudio";
import { isLibraryTrack, isObject } from "../../lib/types";
import { clearSongOffsets } from "./lyricsState";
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
  releaseForDelete: (paths: readonly string[]) => Promise<{ released: boolean; wasPlaying: boolean }>;
  commitDeletedPaths: (paths: readonly string[]) => void;
  restoreAfterDeleteFailed: (info: { released: boolean; wasPlaying: boolean }) => void;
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

const normPlayerPath = (p: string): string => p.replace(/\\/g, "/").toLowerCase();

const isPlayItem = (v: unknown): v is PlayItem =>
  isObject(v) && typeof v.uid === "string" && typeof v.album === "string" && typeof v.artist === "string" && isLibraryTrack(v);

const isLoopMode = (v: unknown): v is LoopMode => v === "off" || v === "all" || v === "one";

function orderedNativeTracks(s: QueueState): NativeTrack[] {
  const out: NativeTrack[] = [];
  for (const qi of s.order) {
    const item = s.queue[qi];
    if (!item) continue;
    out.push({
      path: item.path,
      title: item.title,
      artist: item.artist,
      album: item.album,
      cover: item.cover,
    });
  }
  return out;
}

function queueSignature(s: QueueState): string {
  return s.order.map((qi) => s.queue[qi]?.uid ?? "").join("|");
}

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
      const parsedOrder = Array.isArray(data.order) && data.order.length === queue.length
        ? data.order.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < queue.length)
        : [];
      order = parsedOrder.length === queue.length ? parsedOrder : queue.map((_, i) => i);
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

  // Android native Media3 playback sync state (60 fps lyric clock interpolation + loop/echo guards).
  const clockRef = useRef({ baseSec: initial.time, atPerfMs: performance.now(), running: false, durationSec: 0 });
  const nativeBootedRef = useRef(false);
  const nativeSyncEchoRef = useRef(false);
  const lastNativeLoadTokenRef = useRef(initial.state.loadToken);
  const lastNativeQueueSigRef = useRef(queueSignature(initial.state));

  const getTime = useCallback(() => {
    if (!IS_ANDROID) return audio.currentTime;
    const c = clockRef.current;
    if (!c.running) return c.baseSec;
    const elapsed = Math.max(0, (performance.now() - c.atPerfMs) / 1000);
    const est = c.baseSec + elapsed;
    return c.durationSec > 0 ? Math.min(est, c.durationSec) : est;
  }, [audio]);

  const applyNativeState = useCallback((ns: NativePlaybackState) => {
    const posSec = Math.max(0, ns.positionMs / 1000);
    const durSec = Math.max(0, ns.durationMs / 1000);
    clockRef.current = {
      baseSec: posSec,
      atPerfMs: performance.now(),
      running: ns.clockRunning,
      durationSec: durSec,
    };
    setTime({ time: posSec, duration: durSec });
    setPlaying(ns.playing);
    setError(ns.error);

    const { volume: v, muted: m, state: s } = latestRef.current;
    const now = Date.now();
    if (!ns.playing || now - lastSaveRef.current >= SAVE_THROTTLE_MS) {
      lastSaveRef.current = now;
      writeSavedPlayer(v, m, s, posSec);
    }

    if (ns.hasMedia && ns.index >= 0 && ns.index < s.order.length) {
      if (ns.index !== s.pos || ns.playing !== s.wantPlay) {
        nativeSyncEchoRef.current = true;
        dispatch({ type: "syncPos", pos: ns.index, wantPlay: ns.playing });
      }
    } else if (!ns.playing && s.wantPlay && (ns.error || ns.ended)) {
      nativeSyncEchoRef.current = true;
      dispatch({ type: "pause" });
    }
  }, []);

  // Android native Media3 event subscription & resume resync.
  useEffect(() => {
    if (!IS_ANDROID) return;
    let alive = true;
    let unlisten: (() => void) | undefined;
    void nativeAudio.onPlaybackState((ns) => {
      if (alive) applyNativeState(ns);
    }).then((listener) => {
      if (!listener) return;
      if (!alive) void listener.unregister();
      else unlisten = () => void listener.unregister();
    }).catch(() => undefined);

    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void nativeAudio.getState().then((ns) => {
          if (alive && ns) applyNativeState(ns);
        });
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      unlisten?.();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [applyNativeState]);

  // Desktop / Web HTML5 <audio> element -> React state.
  useEffect(() => {
    if (IS_ANDROID) return;
    const onTime = () => {
      const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
      setTime({ time: audio.currentTime, duration: dur });
      const now = Date.now();
      if (now - lastSaveRef.current >= SAVE_THROTTLE_MS) {
        lastSaveRef.current = now;
        const { volume: v, muted: m, state: s } = latestRef.current;
        writeSavedPlayer(v, m, s, audio.currentTime);
      }
      if ("mediaSession" in navigator && typeof navigator.mediaSession.setPositionState === "function" && dur > 0) {
        try {
          navigator.mediaSession.setPositionState({
            duration: dur,
            playbackRate: audio.playbackRate || 1,
            position: Math.min(Math.max(audio.currentTime, 0), dur),
          });
        } catch {
          // ignore unsupported position state
        }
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
    writeSavedPlayer(volume, muted, state, pendingSeekRef.current ?? getTime());
  }, [volume, muted, state, getTime]);

  useEffect(() => {
    const onUnload = () => {
      const { volume: v, muted: m, state: s } = latestRef.current;
      writeSavedPlayer(v, m, s, pendingSeekRef.current ?? getTime());
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [getTime]);

  // Android: bootstrap native playback service on first assetsReady, and sync queue/loadToken changes.
  useEffect(() => {
    if (!IS_ANDROID || !assetsReady) return;
    const sig = queueSignature(state);
    const effVol = muted ? 0 : volume;

    if (!nativeBootedRef.current) {
      nativeBootedRef.current = true;
      lastNativeLoadTokenRef.current = state.loadToken;
      lastNativeQueueSigRef.current = sig;
      void nativeAudio.getState().then((existing) => {
        if (existing?.hasMedia && existing.index >= 0 && existing.index < latestRef.current.state.order.length) {
          pendingSeekRef.current = null;
          applyNativeState(existing);
          return;
        }
        const s = latestRef.current.state;
        const tracks = orderedNativeTracks(s);
        if (tracks.length === 0 || s.pos < 0) return;
        const startPosMs = Math.round((pendingSeekRef.current ?? 0) * 1000);
        pendingSeekRef.current = null;
        void nativeAudio.setQueue({
          tracks,
          startIndex: s.pos,
          positionMs: startPosMs,
          play: s.wantPlay,
          repeatMode: s.loop,
          volume: latestRef.current.muted ? 0 : latestRef.current.volume,
          keepCurrent: false,
        });
      });
      return;
    }

    const loadChanged = state.loadToken !== lastNativeLoadTokenRef.current;
    const queueChanged = sig !== lastNativeQueueSigRef.current;
    if (!loadChanged && !queueChanged) return;

    lastNativeLoadTokenRef.current = state.loadToken;
    lastNativeQueueSigRef.current = sig;

    const tracks = orderedNativeTracks(state);
    if (tracks.length === 0 || state.pos < 0) {
      clockRef.current = { baseSec: 0, atPerfMs: performance.now(), running: false, durationSec: 0 };
      setTime({ time: 0, duration: 0 });
      setPlaying(false);
      setError(false);
      void nativeAudio.setQueue({
        tracks: [],
        startIndex: 0,
        positionMs: 0,
        play: false,
        repeatMode: state.loop,
        volume: effVol,
        keepCurrent: false,
      });
      return;
    }

    if (loadChanged) {
      setError(false);
      clockRef.current = { baseSec: 0, atPerfMs: performance.now(), running: false, durationSec: 0 };
      setTime({ time: 0, duration: 0 });
    }
    void nativeAudio.setQueue({
      tracks,
      startIndex: state.pos,
      positionMs: 0,
      play: state.wantPlay,
      repeatMode: state.loop,
      volume: effVol,
      keepCurrent: !loadChanged,
    });
  }, [assetsReady, state.loadToken, state.queue, state.order, state.pos, state.loop, state.wantPlay, volume, muted, applyNativeState]);

  // Android: sync play/pause intent when toggled without a loadToken change.
  useEffect(() => {
    if (!IS_ANDROID || !assetsReady || !nativeBootedRef.current) return;
    if (nativeSyncEchoRef.current) {
      nativeSyncEchoRef.current = false;
      return;
    }
    if (!current) return;
    if (state.wantPlay) void nativeAudio.play();
    else void nativeAudio.pause();
  }, [state.wantPlay, assetsReady, current]);

  // Android: sync repeat mode and volume to Media3 service.
  useEffect(() => {
    if (!IS_ANDROID || !assetsReady) return;
    void nativeAudio.setRepeatMode(state.loop);
  }, [state.loop, assetsReady]);

  useEffect(() => {
    if (!IS_ANDROID || !assetsReady) return;
    void nativeAudio.setVolume(muted ? 0 : volume);
  }, [volume, muted, assetsReady]);

  // Desktop/Web: load the current song whenever the queue asks for a (re)load, once the asset protocol allows the music dir.
  useEffect(() => {
    if (IS_ANDROID || !assetsReady) return;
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
    if (IS_ANDROID || !current || !audio.getAttribute("src")) return;
    if (state.wantPlay && audio.paused) audio.play().catch(() => setPlaying(false));
    if (!state.wantPlay && !audio.paused) audio.pause();
  }, [state.wantPlay, current, audio]);

  useEffect(() => {
    if (IS_ANDROID) return;
    audio.volume = volume;
    audio.muted = muted;
  }, [audio, volume, muted]);

  const api = useMemo<PlayerApi>(() => {
    const resumeOrPlay = () => {
      nativeAudio.hapticTap("click");
      dispatch({ type: "play" });
      if (!IS_ANDROID && current && audio.getAttribute("src") && audio.paused) {
        audio.play().catch(() => setPlaying(false));
      }
    };
    const previous = () => {
      nativeAudio.hapticTap("tick");
      if (IS_ANDROID) {
        if (getTime() > RESTART_THRESHOLD_S || !hasPrevious(state)) {
          clockRef.current = { ...clockRef.current, baseSec: 0, atPerfMs: performance.now() };
          setTime((prev) => ({ ...prev, time: 0 }));
          void nativeAudio.seek(0);
          return;
        }
        if (state.pos > 0) {
          void nativeAudio.previous();
          return;
        }
        dispatch({ type: "previous" });
        return;
      }
      if (audio.currentTime > RESTART_THRESHOLD_S || !hasPrevious(state)) {
        audio.currentTime = 0;
        return;
      }
      dispatch({ type: "previous" });
    };
    const next = () => {
      nativeAudio.hapticTap("tick");
      if (IS_ANDROID && state.pos < state.order.length - 1) {
        void nativeAudio.next();
        return;
      }
      dispatch({ type: "next" });
    };
    return {
      state, current, playing, assetsReady, markAssetsReady, volume, muted, error,
      getTime,
      canNext: hasNext(state),
      canPrevious: current !== null,
      playList: (items, start, shuffle) => dispatch({ type: "playList", items, start, shuffle }),
      enqueue: (items) => dispatch({ type: "enqueue", items }),
      playAt: (index) => dispatch({ type: "playAt", index }),
      toggle: () => {
        if (playing) {
          nativeAudio.hapticTap("click");
          dispatch({ type: "pause" });
        } else {
          resumeOrPlay();
        }
      },
      pause: () => {
        dispatch({ type: "pause" });
        if (IS_ANDROID) void nativeAudio.pause();
        else audio.pause();
      },
      stop: () => {
        nativeAudio.hapticTap("tick");
        dispatch({ type: "pause" });
        if (IS_ANDROID) {
          clockRef.current = { ...clockRef.current, baseSec: 0, atPerfMs: performance.now(), running: false };
          setTime((prev) => ({ ...prev, time: 0 }));
          void nativeAudio.stop();
        } else {
          audio.pause();
          audio.currentTime = 0;
        }
      },
      next,
      previous,
      seek: (seconds) => {
        if (!Number.isFinite(seconds)) return;
        const clamped = Math.max(0, seconds);
        if (IS_ANDROID) {
          clockRef.current = { ...clockRef.current, baseSec: clamped, atPerfMs: performance.now() };
          setTime((prev) => ({ ...prev, time: clamped }));
          void nativeAudio.seek(clamped);
        } else {
          audio.currentTime = clamped;
        }
      },
      setVolume: (value) => {
        setVolumeState(Math.min(Math.max(value, 0), 1));
        setMuted(false);
      },
      toggleMute: () => setMuted((m) => !m),
      toggleShuffle: () => {
        nativeAudio.hapticTap("tick");
        dispatch({ type: "toggleShuffle" });
      },
      cycleLoop: () => {
        nativeAudio.hapticTap("tick");
        dispatch({ type: "cycleLoop" });
      },
      remove: (index) => dispatch({ type: "remove", index }),
      insertUpcoming: (items, at) => dispatch({ type: "insertUpcoming", items, at }),
      moveUpcoming: (from, to) => dispatch({ type: "moveUpcoming", from, to }),
      clearUpcoming: () => dispatch({ type: "clearUpcoming" }),
      clear: () => dispatch({ type: "clear" }),
      releaseForDelete: async (paths) => {
        if (paths.length === 0 || !current) return { released: false, wasPlaying: false };
        const targets = new Set(paths.map(normPlayerPath));
        if (!targets.has(normPlayerPath(current.path))) return { released: false, wasPlaying: false };
        const wasPlaying = playing || state.wantPlay;
        dispatch({ type: "pause" });
        setPlaying(false);
        if (IS_ANDROID) {
          await nativeAudio.stop().catch(() => undefined);
          return { released: true, wasPlaying };
        }
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        setTime({ time: 0, duration: 0 });
        await new Promise((resolve) => window.setTimeout(resolve, 80));
        return { released: true, wasPlaying };
      },
      commitDeletedPaths: (paths) => {
        clearSongOffsets(paths);
        dispatch({ type: "removeByPaths", paths });
      },
      restoreAfterDeleteFailed: ({ released, wasPlaying }) => {
        if (!released || !current) return;
        if (IS_ANDROID) {
          const tracks = orderedNativeTracks(state);
          if (tracks.length > 0 && state.pos >= 0) {
            void nativeAudio.setQueue({
              tracks,
              startIndex: state.pos,
              positionMs: 0,
              play: wasPlaying,
              repeatMode: state.loop,
              volume: muted ? 0 : volume,
              keepCurrent: false,
            });
          }
          return;
        }
        audio.src = convertFileSrc(current.path);
        if (wasPlaying) {
          dispatch({ type: "play" });
          audio.play().catch(() => setPlaying(false));
        }
      },
    };
  }, [state, current, playing, assetsReady, markAssetsReady, volume, muted, error, audio, getTime]);

  // Desktop/Web media keys and system media overlay (Android uses native Media3 MediaSessionService).
  useEffect(() => {
    if (IS_ANDROID || !("mediaSession" in navigator)) return;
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
      ["seekto", (details) => {
        if (typeof details.seekTime === "number") api.seek(details.seekTime);
      }],
    ];
    for (const [action, handler] of handlers) {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // unsupported media session action
      }
    }
    return () => {
      for (const [action] of handlers) {
        try {
          session.setActionHandler(action, null);
        } catch {
          // ignore
        }
      }
    };
  }, [current, playing, assetsReady, api, audio]);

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
