// Simple geometric icons drawn for this app (no third-party icon set, so no license to track).
// Decorative by default: the control that holds an icon carries the accessible name.

const FILLED = {
  play: "M8 5v14l11-7z",
  pause: "M7 5h4v14H7zM13 5h4v14h-4z",
  stop: "M6 6h12v12H6z",
  previous: "M6 6h2v12H6zM9.5 12 18 18V6z",
  next: "M16 6h2v12h-2zM6 18l8.5-6L6 6z",
  heartFilled: "M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z",
  moreVertical: "M12 5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm0 5.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm0 5.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z",
} as const;

const STROKED = {
  shuffle: "M4 7h3c4 0 6 10 10 10h3M4 17h3c1.6 0 2.8-1.5 3.8-3.4M13.2 9.4C14.2 7.5 15.4 7 17 7h3M17 4l3 3-3 3M17 14l3 3-3 3",
  repeat: "M17 2l3 3-3 3M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3M20 13v2a4 4 0 0 1-4 4H4",
  repeatOne: "M17 2l3 3-3 3M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3M20 13v2a4 4 0 0 1-4 4H4M11.5 10.5 13 9.5V15",
  volume: "M11 5 6 9H3v6h3l5 4zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13",
  muted: "M11 5 6 9H3v6h3l5 4zM16 9l5 6M21 9l-5 6",
  lyrics: "M4 6h16M4 10h16M4 14h10M4 18h7",
  queue: "M3 6h13M3 11h13M3 16h8M17 11v8M17 19a2 2 0 1 1-2-2h2",
  close: "M6 6l12 12M18 6 6 18",
  plus: "M12 5v14M5 12h14",
  playNext: "M4 6h11M4 11h11M4 16h7M15 13l5 3.5-5 3.5v-7z",
  note: "M9 18V5l11-2v13M9 18a3 3 0 1 1-3-3 3 3 0 0 1 3 3zM20 16a3 3 0 1 1-3-3 3 3 0 0 1 3 3z",
  chevronUp: "M6 15l6-6 6 6",
  chevronDown: "M6 9l6 6 6-6",
  chevronLeft: "M15 6l-6 6 6 6",
  chevronRight: "M9 6l6 6-6 6",
  miniPlayer: "M3 5h18v14H3zM12 12h7v5h-7z",
  expand: "M15 4h5v5M20 4l-6 6M9 20H4v-5M4 20l6-6",
  quoteLyrics: "M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-4 4v-4H6a2 2 0 0 1-2-2zM9 9h.01M10 9c0 1.2-.4 2-1.2 2.4M14 9h.01M15 9c0 1.2-.4 2-1.2 2.4",
  pin: "M9 4h6M10 4v5l-3 3v2h10v-2l-3-3V4M12 14v7",
  opacity: "M12 3s6 6.5 6 11a6 6 0 1 1-12 0c0-4.5 6-11 6-11zM12 9v9a3 3 0 0 0 3-3c0-2.2-1.5-4.4-3-6z",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4.2-4.2",
  download: "M12 4v11M7 10l5 5 5-5M5 20h14",
  library: "M5 4h3v16H5zM10.5 4h3v16h-3zM16 5.2l2.9-.8 3.1 14.8-2.9.8z",
  settings: "M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4",
  guide: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.6 9.2a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .9-1 1.6v.4M12 17h.01",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  refresh: "M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5",
  heart: "M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z",
  playlist: "M4 6h12M4 11h12M4 16h8M18 14v6M15 17h6",
} as const;

export type IconName = keyof typeof FILLED | keyof typeof STROKED;

const isFilled = (name: IconName): name is keyof typeof FILLED => name in FILLED;

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  const filled = isFilled(name);
  return (
    <svg className="ui-icon" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" focusable="false"
      fill={filled ? "currentColor" : "none"} stroke={filled ? "none" : "currentColor"}
      strokeWidth={filled ? undefined : 2} strokeLinecap="round" strokeLinejoin="round">
      <path d={filled ? FILLED[name] : STROKED[name]} />
    </svg>
  );
}
