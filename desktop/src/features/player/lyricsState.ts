import { useCallback, useState } from "react";

export const LEAD_SECONDS = 0; // 0 s matches standard LRC players (Tauon/AIMP); per-song [offset:] and nudge handle shifts
export const OFFSET_STEP_MS = 100;
export const OFFSET_COARSE_MS = 500;
export const OFFSET_LIMIT_MS = 30000;
export const OFFSET_STORAGE_KEY = "musyric.lyricOffset.v1";

export function readOffsets(): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(OFFSET_STORAGE_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function readSongOffsetMs(path: string): number {
  return readOffsets()[path] ?? 0;
}

const normOffsetPath = (p: string): string => p.replace(/\\/g, "/").toLowerCase();

export function clearSongOffsets(paths: readonly string[]): void {
  if (paths.length === 0) return;
  try {
    const all = readOffsets();
    const targetNorms = new Set(paths.map(normOffsetPath));
    let changed = false;
    for (const key of Object.keys(all)) {
      if (targetNorms.has(normOffsetPath(key))) {
        delete all[key];
        changed = true;
      }
    }
    if (changed) {
      window.localStorage.setItem(OFFSET_STORAGE_KEY, JSON.stringify(all));
    }
  } catch {
    // ignore storage failures
  }
}

/** The user's timing nudge for one song, in milliseconds (positive = lyrics sooner), remembered per file. */
export function useLyricOffset(path: string): [number, (ms: number) => void] {
  const [ms, setMs] = useState(() => readSongOffsetMs(path));
  const set = useCallback((value: number) => {
    const next = Math.round(Math.min(Math.max(value, -OFFSET_LIMIT_MS), OFFSET_LIMIT_MS) / OFFSET_STEP_MS) * OFFSET_STEP_MS;
    setMs(next);
    try {
      const all = readOffsets();
      if (next === 0) delete all[path];
      else all[path] = next;
      window.localStorage.setItem(OFFSET_STORAGE_KEY, JSON.stringify(all));
    } catch {
      // not remembered; still applied while the song is open
    }
  }, [path]);
  return [ms, set];
}
