// Pure play-queue logic, kept apart from the audio element so it can be reasoned about and tested.
// `order` lists queue indexes in play order (natural, or shuffled); `pos` points into `order`.

import type { LibraryTrack } from "../../lib/types";

export type PlayItem = LibraryTrack & { uid: string; album: string; artist: string };
export type LoopMode = "off" | "all" | "one";

export type QueueState = {
  queue: PlayItem[];
  order: number[];
  pos: number;
  loop: LoopMode;
  shuffle: boolean;
  /** Whether the loaded track should be playing. */
  wantPlay: boolean;
  /** Bumped whenever the audio element must load (or reload) the current track. */
  loadToken: number;
};

export type QueueAction =
  | { type: "playList"; items: PlayItem[]; start: number; shuffle?: boolean }
  | { type: "enqueue"; items: PlayItem[] }
  | { type: "playAt"; index: number }
  | { type: "next" }
  | { type: "previous" }
  | { type: "ended" }
  | { type: "play" }
  | { type: "pause" }
  | { type: "toggleShuffle" }
  | { type: "cycleLoop" }
  | { type: "remove"; index: number }
  /** Put songs back into "up next" at `at` (0 = play next); used by Undo. */
  | { type: "insertUpcoming"; items: PlayItem[]; at: number }
  /** Reorder an item within "up next" (`0` = next song). */
  | { type: "moveUpcoming"; from: number; to: number }
  /** Empty "up next" but keep the song that is playing. */
  | { type: "clearUpcoming" }
  | { type: "clear" }
  | { type: "removePaths"; paths: readonly string[] }
  /** Native player moved to another index (e.g. lock-screen Next/Prev or sleep auto-advance) without reloading. */
  | { type: "syncPos"; pos: number; wantPlay?: boolean };

export const initialQueue: QueueState = { queue: [], order: [], pos: -1, loop: "off", shuffle: false, wantPlay: false, loadToken: 0 };

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

function shuffled(values: number[]): number[] {
  const out = [...values];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Shuffle order that starts with `first`, so turning shuffle on never jumps away from the current song. */
const shuffledFrom = (n: number, first: number): number[] => [first, ...shuffled(range(n).filter((i) => i !== first))];

export const currentIndex = (s: QueueState): number => (s.pos >= 0 ? s.order[s.pos] ?? -1 : -1);
export const currentItem = (s: QueueState): PlayItem | null => s.queue[currentIndex(s)] ?? null;
/** Queue indexes still to play after the current song, in play order (first = next). */
export const upcoming = (s: QueueState): number[] => s.order.slice(s.pos + 1);
export const hasNext = (s: QueueState): boolean => s.queue.length > 0 && (s.pos < s.order.length - 1 || s.loop !== "off");
export const hasPrevious = (s: QueueState): boolean => s.queue.length > 0 && (s.pos > 0 || s.loop !== "off");

const load = (s: QueueState, pos: number, wantPlay = true): QueueState => ({ ...s, pos, wantPlay, loadToken: s.loadToken + 1 });

function advance(s: QueueState): QueueState {
  if (s.pos < s.order.length - 1) return load(s, s.pos + 1);
  if (s.loop === "off") return s;
  // Wrap around; a fresh shuffle each lap keeps "shuffle + loop all" from repeating the same order.
  const order = s.shuffle ? shuffled(range(s.queue.length)) : s.order;
  return load({ ...s, order }, 0);
}

export function queueReducer(s: QueueState, a: QueueAction): QueueState {
  switch (a.type) {
    case "playList": {
      if (a.items.length === 0) return s;
      const shuffle = a.shuffle ?? s.shuffle;
      const start = a.shuffle
        ? Math.floor(Math.random() * a.items.length)
        : Math.min(Math.max(a.start, 0), a.items.length - 1);
      const order = shuffle ? shuffledFrom(a.items.length, start) : range(a.items.length);
      return load({ ...s, shuffle, queue: a.items, order }, shuffle ? 0 : start);
    }
    case "enqueue": {
      if (a.items.length === 0) return s;
      const queue = [...s.queue, ...a.items];
      const added = range(a.items.length).map((i) => s.queue.length + i);
      const next = { ...s, queue, order: [...s.order, ...(s.shuffle ? shuffled(added) : added)] };
      return s.pos === -1 ? load(next, 0) : next;
    }
    case "playAt": {
      const pos = s.order.indexOf(a.index);
      return pos === -1 ? s : load(s, pos);
    }
    case "next":
      return advance(s);
    case "previous":
      if (s.pos > 0) return load(s, s.pos - 1);
      return s.loop === "off" ? load(s, s.pos) : load(s, s.order.length - 1);
    case "ended": {
      if (s.loop === "one") return load(s, s.pos);
      const moved = advance(s);
      // End of the queue with loop off: stay on the last song, stopped at 0:00.
      return moved === s ? load(s, s.pos, false) : moved;
    }
    case "play":
      return s.pos === -1 && s.queue.length > 0 ? load(s, 0) : { ...s, wantPlay: true };
    case "pause":
      return { ...s, wantPlay: false };
    case "toggleShuffle": {
      const shuffle = !s.shuffle;
      const current = currentIndex(s);
      if (s.queue.length === 0) return { ...s, shuffle };
      if (shuffle) return { ...s, shuffle, order: shuffledFrom(s.queue.length, Math.max(current, 0)), pos: current === -1 ? -1 : 0 };
      return { ...s, shuffle, order: range(s.queue.length), pos: current };
    }
    case "cycleLoop":
      return { ...s, loop: s.loop === "off" ? "all" : s.loop === "all" ? "one" : "off" };
    case "remove": {
      if (a.index < 0 || a.index >= s.queue.length) return s;
      const current = currentIndex(s);
      const queue = s.queue.filter((_, i) => i !== a.index);
      if (queue.length === 0) return { ...initialQueue, loop: s.loop, shuffle: s.shuffle, loadToken: s.loadToken + 1 };
      const order = s.order.filter((i) => i !== a.index).map((i) => (i > a.index ? i - 1 : i));
      if (a.index !== current) {
        const newCurrent = current > a.index ? current - 1 : current;
        return { ...s, queue, order, pos: order.indexOf(newCurrent) };
      }
      // Removing the playing song moves on to whatever now sits at its place.
      return load({ ...s, queue, order }, Math.min(s.pos, order.length - 1), s.wantPlay);
    }
    case "insertUpcoming": {
      if (a.items.length === 0) return s;
      const queue = [...s.queue, ...a.items];
      const added = range(a.items.length).map((i) => s.queue.length + i);
      const at = Math.min(s.pos + 1 + Math.max(a.at, 0), s.order.length);
      const next = { ...s, queue, order: [...s.order.slice(0, at), ...added, ...s.order.slice(at)] };
      return s.pos === -1 ? load(next, 0) : next;
    }
    case "moveUpcoming": {
      const base = s.pos + 1;
      const len = s.order.length - base;
      if (a.from < 0 || a.from >= len || a.to < 0 || a.to >= len || a.from === a.to) return s;
      const order = [...s.order];
      const [moved] = order.splice(base + a.from, 1);
      order.splice(base + a.to, 0, moved);
      return { ...s, order };
    }
    case "clearUpcoming": {
      const current = currentItem(s);
      if (!current) return { ...initialQueue, loop: s.loop, shuffle: s.shuffle, loadToken: s.loadToken + 1 };
      // Same song object and no new load token: playback carries on untouched.
      return { ...s, queue: [current], order: [0], pos: 0 };
    }
    case "clear":
      return { ...initialQueue, loop: s.loop, shuffle: s.shuffle, loadToken: s.loadToken + 1 };
    case "removePaths": {
      if (a.paths.length === 0 || s.queue.length === 0) return s;
      const blocked = new Set(a.paths.map((p) => p.replace(/\\/g, "/").toLowerCase()));
      const keepOldIndex: number[] = [];
      const indexMap = new Map<number, number>();
      s.queue.forEach((item, i) => {
        if (!blocked.has(item.path.replace(/\\/g, "/").toLowerCase())) {
          indexMap.set(i, keepOldIndex.length);
          keepOldIndex.push(i);
        }
      });
      if (keepOldIndex.length === s.queue.length) return s;
      if (keepOldIndex.length === 0) {
        return { ...initialQueue, loop: s.loop, shuffle: s.shuffle, loadToken: s.loadToken + 1 };
      }
      const queue = keepOldIndex.map((oldIdx) => s.queue[oldIdx]);
      const order: number[] = [];
      for (const oldIdx of s.order) {
        const mapped = indexMap.get(oldIdx);
        if (mapped !== undefined) order.push(mapped);
      }
      const curOld = currentIndex(s);
      const curMapped = curOld >= 0 ? indexMap.get(curOld) : undefined;
      if (curMapped !== undefined) {
        return { ...s, queue, order, pos: order.indexOf(curMapped) };
      }
      const nextPos = Math.min(Math.max(s.pos, 0), order.length - 1);
      return load({ ...s, queue, order }, nextPos, false);
    }
    case "syncPos": {
      if (a.pos < 0 || a.pos >= s.order.length) return s;
      const wantPlay = a.wantPlay ?? s.wantPlay;
      if (a.pos === s.pos && wantPlay === s.wantPlay) return s;
      return { ...s, pos: a.pos, wantPlay };
    }
  }
}
