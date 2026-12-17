// Parses LRC lyrics ("[mm:ss.xx]line"). A line may carry several timestamps ("[00:12.00][01:30.00]Chorus").
// Metadata tags such as [ar:...] and [offset:...] are skipped; lines without a timestamp are ignored.

export type LyricLine = { time: number; text: string };

const STAMP = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

export function parseLrc(source: string): LyricLine[] {
  const lines: LyricLine[] = [];
  for (const raw of source.split(/\r?\n/)) {
    STAMP.lastIndex = 0;
    const stamps: RegExpExecArray[] = [];
    let match: RegExpExecArray | null;
    while ((match = STAMP.exec(raw)) !== null) stamps.push(match);
    if (stamps.length === 0) continue;
    const text = raw.replace(STAMP, "").trim();
    for (const m of stamps) {
      const fraction = m[3] ? Number(`0.${m[3]}`) : 0;
      lines.push({ time: Number(m[1]) * 60 + Number(m[2]) + fraction, text });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

/** Index of the line being sung at `seconds`, or -1 before the first line. Lines must be sorted. */
export function activeLineIndex(lines: readonly LyricLine[], seconds: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= seconds) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const OFFSET_TAG = /^\s*\[offset:\s*([+-]?\d+)\s*\]/im;

/**
 * The file's own "[offset:+/-ms]" tag, in seconds. Per the LRC convention a positive offset shows
 * the lyrics sooner, so it is added to the playback time.
 */
export function lrcOffsetSeconds(source: string): number {
  const m = OFFSET_TAG.exec(source);
  return m ? Number(m[1]) / 1000 : 0;
}
