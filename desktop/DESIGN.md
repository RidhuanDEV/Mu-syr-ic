# Mu(syr)ic Desktop — Design Direction

Source: the Monarch's reference board "Material Design 3 • Color Palette — Music & Lyrics (Dynamic Dark Mode)".
Values marked *derived* are not on the board and were added to cover states the board does not define.

## 1. Character

A music app at night: deep violet-black surfaces, white for what matters now, muted lavender for what comes
next, and a small set of saturated accents that each mean one thing. Dark is the default (the board is a dark
system); a light scheme follows the OS setting using the board's "quick light mode" values.

The app's jobs are **find an album → choose tracks → download them**, then **play them with lyrics**. The track
list and the download action carry the hierarchy on Search; the player bar and the lyric line carry it while
listening. Favorites and local offline playlists are supported inside Library and PlayerBar using device-local storage.

## 2. Color tokens

| Token | Dark | Light | Use in this app |
| --- | --- | --- | --- |
| `--md-primary` | `#7C3AED` | `#6200EE` | Primary button, selected album marker, checkbox fill |
| `--md-focus-ring` | `#A78BFA` *derived* | `#6200EE` | Keyboard `:focus-visible` outline (>= 3:1 across all surface elevations) |
| `--md-on-primary` | `#FFFFFF` | `#FFFFFF` | Text on primary (5.70:1 dark, 7.63:1 light) |
| `--md-primary-container` | `#2B1754` | `#EADDFF` *derived* | Selected album row |
| `--md-tertiary` | `#00E5FF` | `#006874` *derived* | Progress bar, in-progress stage, "Downloaded" badge |
| `--md-secondary` | `#FF2A6D` | — | Reserved (favourites, bookmarks). Not used yet |
| `--md-lyric` | `#FFD200` | `#7A5C00` *derived* | "Uncertain match" warning text on Search |
| `--md-scrim` | `rgb(5 3 12 / .72)` | `rgb(28 27 34 / .55)` | Walkthrough backdrop only |
| `--md-error` | `#FFB4AB` *derived* | `#B3261E` *derived* | Failed / not found / error messages |
| `--md-surface` | `#0F0C1B` | `#FAF8FF` | App background |
| `--md-surface-container` | `#1B152B` | `#F2EDFA` *derived* | Panels: album list, track list, action bar |
| `--md-surface-container-high` | `#292040` | `#E8E1F3` *derived* | Hover, top bar, table header |
| `--md-on-surface` | `#FFFFFF` | `#1C1B22` | Titles, active text |
| `--md-on-surface-variant` | `#A396BC` | `#49454F` *derived* | Secondary text: artist, year, duration |
| `--md-outline-variant` | `#564B6E` | `#CAC4D0` *derived* | Borders and dividers only |

### Accent rules
- One meaning per accent. Primary = act/select. Tertiary = progress and "already synced". Error = failure.
- Lyric gold marks only a match the user should check (Search).
- The sung lyric line is a karaoke wipe from on-surface-variant (not yet sung) to on-surface (sung): "dark to white" in
  the dark theme, per the Monarch's Now Playing sketch (2026-12-11). Past lines: on-surface at 45%; future: variant at 60%.
- Favorites (`heart` / `heartFilled`) currently use the tertiary active toggle rule; `--md-secondary` remains reserved if a distinct pink accent is ever adopted.
- Toggle state (shuffle, repeat, open panel) uses tertiary, the same "active/live" meaning as progress.
- At most one primary-filled control per view (the main action).

### Measured contrast (WCAG 2.2)
| Pair | Ratio | Result |
| --- | --- | --- |
| on-surface on surface | 19.29 | AAA |
| on-surface-variant on surface / container / container-high | 7.02 / 6.43 / 5.56 | AAA / AA / AA |
| outline-variant on container | 2.21 | **Fails for text**: borders only |
| primary on surface | 3.38 | UI (3:1) only, never small text (fails on container-high at 2.68:1) |
| focus-ring *derived* on container-high (dark) | 5.61 | AA / UI pass across all dark panels |
| tertiary on container | 11.48 | AAA |
| error *derived* on container | 10.40 | AAA |
| Light: on-surface / primary / on-surface-variant on surface | 16.22 / 7.24 / 8.87 | AAA |
| lyric on container (dark) / on container (light, `#7A5C00`) | 12.17 / 5.44 | AAA / AA |

The board's "WCAG AAA" label holds for main text only. Muted lavender reaches AA, and the past-line colour fails.

## 3. Typography
- Family: `Roboto` when installed (MD3), then `Segoe UI Variable`, `Segoe UI`, `system-ui`. No web font is bundled.
- Eyebrow labels: 12px, weight 600, uppercase, letter-spacing 0.08em, on-surface-variant (like "SEDANG DIPUTAR").
- Album title in detail: 24px / 700. Row title: 15px / 600. Body: 15px / 400. Meta: 13px, tabular numbers.

## 4. Shape and elevation
- Radii: 8px controls, 16px panels and cover art, full pill for badges and the primary action.
- Elevation through surface tone (surface → container → container-high), not shadows. Two shadows only: the
  large cover in the detail header, and the walkthrough card, which floats above a scrim.
- Icon buttons are circles (36px; 48px filled for play/pause, the one primary control of the player).

## 5. States (every interactive control)
default · hover (container-high / primary +8% white) · active (+12%) · `:focus-visible` 2px primary ring with 2px
offset (3.38:1 against surface) · disabled (38% opacity, `cursor: not-allowed`). Enabled controls use
`cursor: pointer`.

### Motion (all removed by `prefers-reduced-motion`)
| Motion | Purpose |
| --- | --- |
| 120ms colour/scale on controls | Feedback on hover and press |
| 180ms fade-up when a page opens; 200ms slide for the side panel | Shows where the new content came from |
| Marquee on the playing title and artist, only while playing and only when the text overflows; pauses on hover | Lets a long title be read without truncation (falls back to an ellipsis) |
| Three "equaliser" bars beside the playing song | Shows which song is audible; stops when paused |
| Karaoke wipe on the sung line, driven every frame by the audio clock; smooth auto-scroll to centre | Keeps the eye on the word being sung; with reduced motion the whole line lights at once |

## 6. Not in scope yet
Dynamic colour from album art (the board's "Monet engine") is a later step; it needs a colour-extraction pass
and a contrast check per album, so it is not faked with a fixed palette.

## 7. CSS token block

```css
:root {
  --md-primary: #7C3AED; --md-on-primary: #FFFFFF; --md-primary-container: #2B1754;
  --md-tertiary: #00E5FF; --md-error: #FFB4AB;
  --md-surface: #0F0C1B; --md-surface-container: #1B152B; --md-surface-container-high: #292040;
  --md-on-surface: #FFFFFF; --md-on-surface-variant: #A396BC; --md-outline-variant: #564B6E;
}
@media (prefers-color-scheme: light) {
  :root {
    --md-primary: #6200EE; --md-on-primary: #FFFFFF; --md-primary-container: #EADDFF;
    --md-tertiary: #006874; --md-error: #B3261E;
    --md-surface: #FAF8FF; --md-surface-container: #F2EDFA; --md-surface-container-high: #E8E1F3;
    --md-on-surface: #1C1B22; --md-on-surface-variant: #49454F; --md-outline-variant: #CAC4D0;
  }
}
```

## 8. Screens (2026-12-11)
- **Now Playing** (from the Monarch's sketch): cover and title on the left, a 1px outline-variant divider, lyrics on
  the right; the global player bar stays at the bottom. Below 1000px the cover shrinks into a header row.
- **Library**: search field + plain list (no grid), then the album's songs; clicking a song plays it and opens Now Playing.
- **Settings and Guide** use the full content width; the Guide keeps its section list pinned on the left.
- **Language**: Bahasa Indonesia and English (`src/lib/i18n.tsx`). Layouts must hold Indonesian strings, which run
  about 20-30% longer than English.

## 9. Queue tray, toasts, small screens (2026-12-11)

**Queue tray (footer).** "Up next" sits in the dock right above the player bar and appears as soon as a song is waiting.
- Minimized (default): one row, the next song only (first in, first out), `+N more`.
- Expanded: every waiting song, numbered from 1 (1 = plays next), list scrolls after 5-10 rows (`clamp(240px, 34vh, 480px)`).
- The queue button in the player bar and the chevron toggle it; the choice is remembered (`musyric.queueTray`).
- Remove and Clear each show a toast with **Undo**; a song already waiting is not added twice.

**Toasts.** One primitive (`components/ui/Toast.tsx`), bottom right on desktop, top on small screens.
- Tones: info, success (tertiary edge), error (error edge, `role="alert"`, stays 9 s). Others stay 5 s.
- The timer pauses while hovered or focused; at most 3 on screen; a toast with the same key replaces the old one.
- Used for: add to queue (with the number it got), already queued, nothing to add, removed/cleared (Undo), song fails to play (Skip), download queued, download finished/partly failed/stopped (View), engine stopped, folder cannot be opened, settings saved. Form errors stay inline.

**Lyric timing.** The active line and the fill both read `audio.currentTime` every animation frame; lines change without a colour transition. `[offset:]` in the .lrc is honoured. A per-song nudge (±0.1 s, up to ±5 s) is stored in `musyric.lyricOffset.v1`.

**Guide.** The contents list marks the section being read (`aria-current="location"`, primary-container fill + 3px bar).

**Settings.** One column, centered, `max-width: 80%` (100% on small screens).

**Small screens (≤ 720px; the layout a phone build would use).**
- Tabs move to a bottom bar: 5 equal cells, icon over label, 52px tall.
- Player bar: cover + title (opens Now Playing), previous, play/pause, next. Seek, shuffle, stop, loop and volume appear on Now Playing.
- Now Playing stacks: small cover + title, then lyrics.
- `pointer: coarse` raises every control to 44 × 44px.
