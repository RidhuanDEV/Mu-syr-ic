import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { SidecarListeners } from "./sidecar";
import {
  isAlbum, isLibrarySong, isLyrics, isObject, isSongSearchHit, isSyncProgressEvent, isTrack, isTransferProgress, listOf,
  type DownloadSummary, type JobState, type LibrarySong, type Lyrics, type QueueJob, type Settings, type TrackStage, type TransferProgress,
} from "./types";

// Server mode: the same request()/connect() contract as sidecar.ts, served by a Musyric server through the
// Rust commands in src-tauri/src/remote.rs. Rust holds the tokens; this file never sees them. Finished
// albums are copied into the app's own music folder, so the library and lyrics work offline.

export type Session = { logged_in: boolean; server: string | null; email: string | null; music_dir: string };

const isStr = (v: unknown): v is string => typeof v === "string";
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isSession = (v: unknown): v is Session =>
  isObject(v) && typeof v.logged_in === "boolean" && (v.server === null || isStr(v.server)) &&
  (v.email === null || isStr(v.email)) && isStr(v.music_dir);
const isApiResponse = (v: unknown): v is { status: number; body: unknown } => isObject(v) && isInt(v.status);
const isSyncResult = (v: unknown): v is { downloaded: string[]; failed: string[] } =>
  isObject(v) && listOf(isStr)(v.downloaded) && listOf(isStr)(v.failed);
const isDeleteLocalResult = (v: unknown): v is { deleted: number; freed_bytes: number; album_removed: boolean } =>
  isObject(v) && isInt(v.deleted) && typeof v.freed_bytes === "number" && typeof v.album_removed === "boolean";

// Errors from Rust that need their own handling; the texts match en["err.offline"] and en["err.sessionExpired"].
export const OFFLINE_MESSAGE = "You are offline. Downloaded songs still play.";
export const OFFLINE_MODE_BLOCKED = "Offline mode is active. Sign in to use server features.";
export const SESSION_EXPIRED_MESSAGE = "Your session ended. Sign in again.";
export const ITUNES_BUSY_MESSAGE = "iTunes allows 20 searches a minute. Wait a moment and try again.";

const OFFLINE_MODE_STORAGE_KEY = "musyric.offlineMode";
function readInitialOfflineMode(): boolean {
  try {
    return window.localStorage.getItem(OFFLINE_MODE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}
let offlineMode = readInitialOfflineMode();
const offlineWatchers = new Set<(offline: boolean) => void>();

export const isOfflineMode = (): boolean => offlineMode;

export function setOfflineMode(next: boolean): void {
  if (offlineMode === next) return;
  offlineMode = next;
  try {
    if (next) window.localStorage.setItem(OFFLINE_MODE_STORAGE_KEY, "1");
    else window.localStorage.removeItem(OFFLINE_MODE_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
  if (next) stopPolling();
  offlineWatchers.forEach((watch) => watch(next));
}

export function onOfflineModeChange(watch: (offline: boolean) => void): () => void {
  offlineWatchers.add(watch);
  return () => offlineWatchers.delete(watch);
}

const sessionWatchers = new Set<() => void>();
export function onSessionExpired(watch: () => void): () => void {
  sessionWatchers.add(watch);
  return () => sessionWatchers.delete(watch);
}

function rustError(err: unknown): Error {
  const text = err instanceof Error ? err.message : String(err);
  if (text === "SESSION_EXPIRED") {
    sessionWatchers.forEach((watch) => watch());
    return new Error(SESSION_EXPIRED_MESSAGE);
  }
  if (text === "OFFLINE") return new Error(OFFLINE_MESSAGE);
  if (text.startsWith("ITUNES_BUSY:")) return new Error(ITUNES_BUSY_MESSAGE);
  return new Error(text);
}

async function call(command: string, args: Record<string, unknown>): Promise<unknown> {
  try {
    return await invoke(command, args);
  } catch (err) {
    throw rustError(err);
  }
}

export async function sessionStatus(): Promise<Session> {
  const value = await call("remote_status", {});
  if (!isSession(value)) throw new Error("Unexpected answer from the app.");
  musicDir = value.music_dir;
  return value;
}

export async function login(server: string, email: string, password: string): Promise<Session> {
  const value = await call("remote_login", { server, email, password });
  if (!isSession(value)) throw new Error("Unexpected answer from the app.");
  musicDir = value.music_dir;
  setOfflineMode(false);
  return value;
}

/** Creates an account with the server's invite code, then signs in (Rust keeps the tokens). */
export async function register(server: string, email: string, password: string, inviteCode: string): Promise<Session> {
  const value = await call("remote_register", { server, email, password, inviteCode });
  if (!isSession(value)) throw new Error("Unexpected answer from the app.");
  musicDir = value.music_dir;
  setOfflineMode(false);
  return value;
}

/** The server this build talks to, fixed at build time (VITE_MUSYRIC_SERVER); empty means the user types it. */
export const DEFAULT_SERVER: string = import.meta.env.VITE_MUSYRIC_SERVER ?? "";

export async function logout(): Promise<void> {
  stopPolling();
  setOfflineMode(false);
  await call("remote_logout", {});
}

async function api(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<unknown> {
  if (offlineMode) throw new Error(OFFLINE_MODE_BLOCKED);
  const response = await call("remote_api", { method, path, body: body ?? null });
  if (!isApiResponse(response)) throw new Error("Unexpected answer from the app.");
  if (response.status >= 200 && response.status < 300) return isObject(response.body) ? response.body.data : null;
  const message = isObject(response.body) && isStr(response.body.message) ? response.body.message : `The server answered ${response.status}.`;
  throw new Error(message);
}

// ---- Paths: the server speaks paths relative to the user's folder; the player needs absolute local ones.

let musicDir = "";
const toLocal = (rel: string): string => `${musicDir.replace(/[\\/]+$/, "")}/${rel}`;
function toRelative(path: string): string {
  const base = musicDir.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
  const normal = path.replace(/\\/g, "/");
  if (!normal.startsWith(base)) throw new Error("That track is not in your music folder.");
  return normal.slice(base.length);
}
const lyricsFile = (rel: string): string => rel.replace(/\.m4a$/i, ".lrc");

// ---- Library: the server's list, cached for offline use, filtered to files on this device.

const LIBRARY_CACHE = "musyric.remoteLibrary";
const DEVICE_REMOVED_CACHE = "musyric.deviceOnlyRemoved";
let serverLibrary: LibrarySong[] = readCache();
let deviceRemoved: Set<string> = readDeviceRemoved();
let syncing: Promise<void> | null = null;

function readDeviceRemoved(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(DEVICE_REMOVED_CACHE) ?? "[]");
    return new Set(listOf(isStr)(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

function writeDeviceRemoved(): void {
  try {
    window.localStorage.setItem(DEVICE_REMOVED_CACHE, JSON.stringify([...deviceRemoved]));
  } catch {
    // ignore storage quota errors
  }
}

function readCache(): LibrarySong[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(LIBRARY_CACHE) ?? "[]");
    return listOf(isLibrarySong)(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function filesOf(song: LibrarySong): string[] {
  const files = [song.path];
  if (song.cover) files.push(song.cover);
  if (song.has_lyrics) files.push(lyricsFile(song.path));
  return files;
}

function allFiles(songs: readonly LibrarySong[]): string[] {
  const out: string[] = [];
  for (const song of songs) out.push(...filesOf(song));
  return out;
}

/** Fetches the server's library and copies missing files to this device. Concurrent calls share one run.
 * When `includeDeviceRemoved` is true (manual Sync Now), previously device-removed songs are synced again. */
export function syncLibrary(includeDeviceRemoved = false): Promise<void> {
  if (offlineMode) return Promise.reject(new Error(OFFLINE_MODE_BLOCKED));
  syncing ??= (async () => {
    try {
      if (includeDeviceRemoved && deviceRemoved.size > 0) {
        deviceRemoved.clear();
        writeDeviceRemoved();
      }
      const previous = serverLibrary;
      const list = await api("GET", "/api/music/library");
      if (!listOf(isLibrarySong)(list)) throw new Error("Unexpected answer from the server.");
      const nextPaths = new Set(list.map((s) => s.path));
      const removed = previous.filter((s) => !nextPaths.has(s.path)).map((s) => s.path);
      serverLibrary = list;
      try {
        window.localStorage.setItem(LIBRARY_CACHE, JSON.stringify(list));
      } catch {
        // cache full or unavailable: the next start syncs again
      }
      if (removed.length > 0) {
        await call("remote_delete_local", { paths: removed }).catch(() => undefined);
      }
      const toSync = list.filter((song) => !deviceRemoved.has(song.path));
      const result = await call("remote_sync", { files: allFiles(toSync), force: false });
      if (!isSyncResult(result)) throw new Error("Unexpected answer from the app.");
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

async function refreshLyricsFile(path: string): Promise<void> {
  await call("remote_sync", { files: [lyricsFile(toRelative(path))], force: true });
}

type ScannedTrack = {
  path: string;
  artist: string;
  album: string;
  disc: number;
  track: number;
  title: string;
  cover: string | null;
  has_lyrics: boolean;
  size_bytes?: number;
};

const isScannedTrack = (v: unknown): v is ScannedTrack =>
  isObject(v) && isStr(v.path) && isStr(v.artist) && isStr(v.album) &&
  isInt(v.disc) && isInt(v.track) && isStr(v.title) &&
  (v.cover === null || isStr(v.cover)) && typeof v.has_lyrics === "boolean" &&
  (v.size_bytes === undefined || typeof v.size_bytes === "number");

/** Stable negative collection_id for tracks discovered directly from disk without a cached iTunes id. */
function localAlbumId(artist: string, album: string): number {
  const key = `${artist.toLowerCase()}\0${album.toLowerCase()}`;
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return -((h >>> 0) % 1_000_000_000) - 1;
}

async function localSongs(): Promise<LibrarySong[]> {
  const result: LibrarySong[] = [];
  const seenRel = new Set<string>();
  const albumIds = new Map<string, number>();

  const sizeByRel = new Map<string, number>();
  let scannedList: ScannedTrack[] = [];
  try {
    const scanned = await call("remote_scan_local", {});
    if (listOf(isScannedTrack)(scanned)) {
      scannedList = scanned;
      for (const item of scanned) {
        if (typeof item.size_bytes === "number") sizeByRel.set(item.path, item.size_bytes);
      }
    }
  } catch {
    // ignore scan errors if unsupported
  }

  if (serverLibrary.length > 0) {
    const present = await call("remote_local_files", { files: allFiles(serverLibrary) });
    const onDevice = new Set(listOf(isStr)(present) ? present : []);
    for (const song of serverLibrary) {
      if (!onDevice.has(song.path)) continue;
      seenRel.add(song.path);
      albumIds.set(`${song.artist.toLowerCase()}\0${song.album.toLowerCase()}`, song.collection_id);
      result.push({
        ...song,
        path: toLocal(song.path),
        cover: song.cover && onDevice.has(song.cover) ? toLocal(song.cover) : null,
        has_lyrics: song.has_lyrics && onDevice.has(lyricsFile(song.path)),
        size_bytes: sizeByRel.get(song.path) ?? song.size_bytes,
      });
    }
  }

  // Fallback / supplement: add tracks discovered directly on disk without a cached server entry.
  for (const item of scannedList) {
    if (seenRel.has(item.path)) continue;
    seenRel.add(item.path);
    const key = `${item.artist.toLowerCase()}\0${item.album.toLowerCase()}`;
    const collection_id = albumIds.get(key) ?? localAlbumId(item.artist, item.album);
    albumIds.set(key, collection_id);
    result.push({
      collection_id,
      artist: item.artist,
      album: item.album,
      year: null,
      disc: item.disc,
      track: item.track,
      title: item.title,
      path: toLocal(item.path),
      cover: item.cover ? toLocal(item.cover) : null,
      has_lyrics: item.has_lyrics,
      duration: null,
      size_bytes: item.size_bytes,
    });
  }

  return result;
}

async function history(songs?: LibrarySong[]): Promise<unknown[]> {
  const albums = new Map<number, { collection_id: number; artist: string; album: string; year: string | null; count: number }>();
  for (const song of songs ?? await localSongs()) {
    const entry = albums.get(song.collection_id) ?? { collection_id: song.collection_id, artist: song.artist, album: song.album, year: song.year, count: 0 };
    entry.count += 1;
    albums.set(song.collection_id, entry);
  }
  return [...albums.values()].map((a) => ({
    collection_id: a.collection_id, artist: a.artist, album: a.album, track_count: null, year: a.year,
    folder_path: null, downloaded_tracks: a.count,
  }));
}

const LRC_TIMESTAMP = /^\s*\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/m;

async function readLyrics(path: string): Promise<Lyrics> {
  const rel = toRelative(path);
  const text = await call("remote_read_lyrics", { path: rel });
  if (isStr(text) && text.trim()) return LRC_TIMESTAMP.test(text) ? { synced: text, plain: null } : { synced: null, plain: text };
  if (offlineMode) return { synced: null, plain: null };
  try {
    const fromServer = await api("GET", `/api/music/lyrics?path=${encodeURIComponent(rel)}`);
    if (isLyrics(fromServer)) return fromServer;
  } catch {
    // offline or no lyrics: show none
  }
  return { synced: null, plain: null };
}

// ---- Download jobs: server UUIDs mapped to the small numbers the UI uses; progress comes from polling.

type TrackedJob = { id: string; view: QueueJob; seen: number; reported: boolean };
const jobs = new Map<string, TrackedJob>();
let nextJobId = 1;
let listeners: SidecarListeners | null = null;
let pollTimer: number | undefined;
const POLL_IDLE_MS = 2000;
const POLL_ACTIVE_MS = 1000;

const STATE_OF: Record<string, JobState> = { PENDING: "queued", PROCESSING: "running", DONE: "finished", FAILED: "finished", CANCELLED: "cancelled" };
const FINAL_STAGES: readonly TrackStage[] = ["done", "skipped", "not_found", "failed"];
const ALL_STAGES: readonly TrackStage[] = ["searching", "downloading", "lyrics", "tagging", ...FINAL_STAGES];

type ServerJob = {
  id: string; collection_id: number; artist: string; album: string; status: string; total: number;
  progress: unknown[]; active_progress?: unknown; summary?: unknown; error?: string;
};
const isServerJob = (v: unknown): v is ServerJob =>
  isObject(v) && isStr(v.id) && isInt(v.collection_id) && isStr(v.artist) && isStr(v.album) && isStr(v.status) &&
  isInt(v.total) && Array.isArray(v.progress) && (v.error === undefined || isStr(v.error));

type ProgressEvent = {
  disc: number; track: number; title: string; index: number; total: number; stage: TrackStage;
  detail: string | null; progress?: TransferProgress | null;
};
const isProgressEvent = (v: unknown): v is ProgressEvent =>
  isObject(v) && isInt(v.disc) && isInt(v.track) && isStr(v.title) && isInt(v.index) && isInt(v.total) &&
  ALL_STAGES.some((s) => s === v.stage) &&
  (v.detail === null || v.detail === undefined || isStr(v.detail)) &&
  (v.progress === undefined || v.progress === null || isTransferProgress(v.progress));

const snapshot = (): QueueJob[] => [...jobs.values()].map((j) => j.view).slice(-30);
const active = (): boolean => [...jobs.values()].some((j) => j.view.state === "queued" || j.view.state === "running");

function track(job: ServerJob): TrackedJob {
  let tracked = jobs.get(job.id);
  if (!tracked) {
    tracked = {
      id: job.id, seen: 0, reported: job.status === "DONE" || job.status === "FAILED" || job.status === "CANCELLED",
      view: { job_id: nextJobId++, collection_id: job.collection_id, album: job.album, artist: job.artist, total: job.total, finished: 0, state: "queued" },
    };
    jobs.set(job.id, tracked);
  }
  return tracked;
}

async function absorb(job: ServerJob): Promise<void> {
  const tracked = track(job);
  const events = job.progress.filter(isProgressEvent);
  for (const event of events.slice(tracked.seen)) {
    listeners?.onTrack({
      ...event,
      detail: event.detail ?? null,
      progress: event.progress ?? null,
      job_id: tracked.view.job_id,
      collection_id: job.collection_id,
    });
  }
  tracked.seen = events.length;
  if (job.status === "PROCESSING" && isProgressEvent(job.active_progress)) {
    listeners?.onTrack({
      ...job.active_progress,
      detail: job.active_progress.detail ?? null,
      progress: job.active_progress.progress ?? null,
      job_id: tracked.view.job_id,
      collection_id: job.collection_id,
    });
  }
  const finished = events.filter((e) => FINAL_STAGES.includes(e.stage)).length;
  tracked.view = { ...tracked.view, total: job.total, finished, state: STATE_OF[job.status] ?? "queued" };
  if (tracked.reported || tracked.view.state === "queued" || tracked.view.state === "running") return;
  tracked.reported = true;
  try {
    await syncLibrary(); // copy the new songs before telling the UI, so the library refresh finds them
  } catch {
    // the songs stay on the server; the next sync copies them
  }
  const counts = (stage: TrackStage) => events.filter((e) => e.stage === stage).length;
  const summary: DownloadSummary = {
    job_id: tracked.view.job_id, collection_id: job.collection_id,
    done: counts("done"), skipped: counts("skipped"), not_found: counts("not_found"), failed: counts("failed"),
    cancelled: job.status === "CANCELLED", error: job.status === "FAILED" ? job.error ?? "The download failed." : null,
  };
  listeners?.onFinished(summary);
}

const hasRunning = (): boolean => [...jobs.values()].some((j) => j.view.state === "running");

async function poll(): Promise<void> {
  if (offlineMode) return;
  try {
    const list = await api("GET", "/api/music/downloads");
    if (listOf(isServerJob)(list)) {
      for (const job of [...list].reverse()) await absorb(job); // oldest first keeps the numbers in order
      listeners?.onQueue(snapshot());
    }
  } catch {
    // offline for a moment: try again on the next tick
  }
  const interval = hasRunning() ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  pollTimer = !offlineMode && active() ? window.setTimeout(() => void poll(), interval) : undefined;
}

function startPolling(): void {
  if (!offlineMode && pollTimer === undefined) pollTimer = window.setTimeout(() => void poll(), 0);
}
function stopPolling(): void {
  window.clearTimeout(pollTimer);
  pollTimer = undefined;
  jobs.clear();
}

// ---- iTunes from the phone: Apple allows about 20 Search API calls a minute per IP, and a server has one IP
// for everyone. The engine runs its search on answers this device fetched (Rust: itunes_fetch, cached and
// rate limited); when it needs one more it answers {itunes_needed: [key]} and we ask again with it added.

type ItunesAnswer = { status: number; body: unknown };
type ItunesAnswers = Record<string, ItunesAnswer>;
const isItunesAnswer = (v: unknown): v is ItunesAnswer => isObject(v) && isInt(v.status);
const isItunesNeeded = (v: unknown): v is { itunes_needed: string[] } => isObject(v) && listOf(isStr)(v.itunes_needed);
const MAX_ITUNES_ROUNDS = 8;

/** The answers that produced each album's track list, sent again with its download (the job needs them). */
const trackAnswers = new Map<number, ItunesAnswers>();

async function withItunes(ask: (answers: ItunesAnswers) => Promise<unknown>): Promise<{ value: unknown; answers: ItunesAnswers }> {
  if (offlineMode) throw new Error(OFFLINE_MODE_BLOCKED);
  const answers: ItunesAnswers = {};
  for (let round = 0; round < MAX_ITUNES_ROUNDS; round++) {
    const value = await ask(answers);
    if (!isItunesNeeded(value)) return { value, answers };
    for (const key of value.itunes_needed) {
      if (key in answers) throw new Error("Unexpected answer from the server.");
      const answer = await call("itunes_fetch", { key });
      if (!isItunesAnswer(answer)) throw new Error("Unexpected answer from the app.");
      answers[key] = answer;
    }
  }
  throw new Error("iTunes took too long to respond. Try again.");
}

// ---- The sidecar-compatible surface.

const ALBUM_FIELDS = ["collection_id", "artist", "album", "cover_url_hq", "track_count", "year"] as const;
function albumBody(raw: unknown): Record<string, unknown> {
  if (!isObject(raw)) throw new Error("album must be an object");
  const out: Record<string, unknown> = {};
  for (const k of ALBUM_FIELDS) out[k] = raw[k];
  return out;
}

const SETTINGS: () => Settings = () => ({ music_dir: musicDir, quality: "256", qualities: ["256"] });

async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case "ping": {
      const session = await sessionStatus();
      if (!offlineMode && !session.logged_in) throw new Error(SESSION_EXPIRED_MESSAGE);
      return { pong: true };
    }
    case "settings":
      return SETTINGS();
    case "queue":
      return offlineMode ? [] : snapshot();
    case "albums": {
      if (offlineMode) throw new Error(OFFLINE_MODE_BLOCKED);
      const artist = isStr(params.artist) ? params.artist : "";
      const { value } = await withItunes((itunes) => api("POST", "/api/music/albums/search", { artist, itunes }));
      return listOf(isAlbum)(value) ? value : [];
    }
    case "search_albums": {
      if (offlineMode) throw new Error(OFFLINE_MODE_BLOCKED);
      const query = isStr(params.query) ? params.query : "";
      const { value } = await withItunes((itunes) => api("POST", "/api/music/albums/search-title", { query, itunes }));
      return listOf(isAlbum)(value) ? value : [];
    }
    case "search_songs": {
      if (offlineMode) throw new Error(OFFLINE_MODE_BLOCKED);
      const query = isStr(params.query) ? params.query : "";
      const { value } = await withItunes((itunes) => api("POST", "/api/music/songs/search", { query, itunes }));
      return listOf(isSongSearchHit)(value) ? value : [];
    }
    case "tracks": {
      if (offlineMode) throw new Error(OFFLINE_MODE_BLOCKED);
      const album = albumBody(params.album);
      const { value, answers } = await withItunes((itunes) => api("POST", "/api/music/tracks", { album, itunes }));
      if (isInt(album.collection_id)) trackAnswers.set(album.collection_id, answers);
      return value === null || listOf(isTrack)(value) ? value : null;
    }
    case "download": {
      if (offlineMode) throw new Error(OFFLINE_MODE_BLOCKED);
      const album = albumBody(params.album);
      let itunes = isInt(album.collection_id) ? trackAnswers.get(album.collection_id) : undefined;
      if (!itunes) { // the track list was not opened in this session: fetch its answers first
        itunes = (await withItunes((answers) => api("POST", "/api/music/tracks", { album, itunes: answers }))).answers;
      }
      // If the user explicitly downloads an album again, clear any device-only exclusions for its songs.
      if (isInt(album.collection_id) && deviceRemoved.size > 0) {
        let changed = false;
        for (const song of serverLibrary) {
          if (song.collection_id === album.collection_id && deviceRemoved.delete(song.path)) changed = true;
        }
        if (changed) writeDeviceRemoved();
      }
      const job = await api("POST", "/api/music/downloads", { album, keys: params.keys, urls: params.urls, itunes });
      if (!isServerJob(job)) throw new Error("Unexpected answer from the server.");
      const tracked = track(job);
      listeners?.onQueue(snapshot());
      startPolling();
      return { job_id: tracked.view.job_id, position: snapshot().filter((j) => j.state === "queued").length - 1 };
    }
    case "cancel": {
      if (offlineMode) throw new Error(OFFLINE_MODE_BLOCKED);
      const wanted = isInt(params.job_id) ? params.job_id : null;
      const targets = [...jobs.values()].filter((j) => (j.view.state === "queued" || j.view.state === "running") &&
        (wanted === null || j.view.job_id === wanted));
      await Promise.all(targets.map((j) => api("DELETE", `/api/music/downloads/${j.id}`)));
      startPolling();
      return { cancelling: targets.map((j) => j.view.job_id) };
    }
    case "history":
      return history();
    case "library_all_tracks":
      return localSongs();
    case "library_snapshot": {
      const songs = await localSongs();
      return { albums: await history(songs), songs };
    }
    case "library_tracks": {
      const id = params.collection_id;
      return (await localSongs()).filter((s) => s.collection_id === id)
        .map(({ disc, track: number, title, path, cover, has_lyrics, size_bytes }) => ({ disc, track: number, title, path, cover, has_lyrics, size_bytes }));
    }
    case "lyrics":
      return readLyrics(isStr(params.path) ? params.path : "");
    case "save_lyrics":
    case "save_lyrics_offset":
    case "refetch_lyrics": {
      if (offlineMode) throw new Error(OFFLINE_MODE_BLOCKED);
      const path = isStr(params.path) ? params.path : "";
      const rel = toRelative(path);
      const result = method === "save_lyrics"
        ? await api("PUT", "/api/music/lyrics", { path: rel, text: params.text })
        : method === "save_lyrics_offset"
          ? await api("PUT", "/api/music/lyrics/offset", { path: rel, offset_ms: params.offset_ms })
          : await api("POST", "/api/music/lyrics/refetch", { path: rel });
      await refreshLyricsFile(path).catch(() => undefined);
      return result;
    }
    case "delete_track": {
      const path = isStr(params.path) ? params.path : "";
      const rel = toRelative(path);
      const scope = params.scope === "device" || offlineMode ? "device" : "everywhere";
      let collectionId = 0;
      let rawPaths = [rel];
      const existingSong = serverLibrary.find((s) => s.path === rel);
      if (existingSong) collectionId = existingSong.collection_id;
      if (scope === "everywhere") {
        const res = await api("DELETE", `/api/music/track?path=${encodeURIComponent(rel)}`);
        if (isObject(res)) {
          if (isInt(res.collection_id)) collectionId = res.collection_id;
          if (listOf(isStr)(res.deleted_paths) && res.deleted_paths.length > 0) rawPaths = res.deleted_paths;
        }
        const deletedSet = new Set(rawPaths);
        serverLibrary = serverLibrary.filter((s) => !deletedSet.has(s.path));
        try {
          window.localStorage.setItem(LIBRARY_CACHE, JSON.stringify(serverLibrary));
        } catch {
          // ignore cache errors
        }
        let changed = false;
        for (const p of rawPaths) {
          if (deviceRemoved.delete(p)) changed = true;
        }
        if (changed) writeDeviceRemoved();
      } else {
        deviceRemoved.add(rel);
        writeDeviceRemoved();
      }
      const localRes = await call("remote_delete_local", { paths: rawPaths });
      const freed = isDeleteLocalResult(localRes) ? localRes.freed_bytes : 0;
      const albumRemoved = isDeleteLocalResult(localRes) ? localRes.album_removed : false;
      return {
        collection_id: collectionId,
        deleted: true,
        path,
        deleted_paths: rawPaths.map(toLocal),
        deleted_album: albumRemoved,
        album_removed: albumRemoved,
        freed_bytes: freed,
      };
    }
    case "delete_album": {
      const collectionId = params.collection_id;
      if (!isInt(collectionId)) throw new Error("collection_id must be an integer");
      const scope = params.scope === "device" || offlineMode ? "device" : "everywhere";
      const currentLocal = await localSongs();
      const targetSongs = currentLocal.filter((s) => s.collection_id === collectionId);
      let relPaths = targetSongs.map((s) => toRelative(s.path));
      if (scope === "everywhere") {
        const res = await api("DELETE", `/api/music/albums/${collectionId}`);
        if (isObject(res) && listOf(isStr)(res.deleted_paths) && res.deleted_paths.length > 0) {
          const merged = new Set([...relPaths, ...res.deleted_paths]);
          relPaths = [...merged];
        }
        const deletedSet = new Set(relPaths);
        serverLibrary = serverLibrary.filter((s) => s.collection_id !== collectionId && !deletedSet.has(s.path));
        try {
          window.localStorage.setItem(LIBRARY_CACHE, JSON.stringify(serverLibrary));
        } catch {
          // ignore cache errors
        }
        let changed = false;
        for (const rel of relPaths) {
          if (deviceRemoved.delete(rel)) changed = true;
        }
        if (changed) writeDeviceRemoved();
      } else {
        for (const rel of relPaths) deviceRemoved.add(rel);
        writeDeviceRemoved();
      }
      const localRes = relPaths.length > 0
        ? await call("remote_delete_local", { paths: relPaths })
        : { deleted: 0, freed_bytes: 0, album_removed: true };
      const deletedCount = isDeleteLocalResult(localRes) ? localRes.deleted : relPaths.length;
      const freed = isDeleteLocalResult(localRes) ? localRes.freed_bytes : 0;
      const albumRemoved = isDeleteLocalResult(localRes) ? localRes.album_removed : true;
      return {
        collection_id: collectionId,
        deleted_tracks: deletedCount,
        deleted_paths: relPaths.map(toLocal),
        deleted_album: albumRemoved,
        album_removed: albumRemoved,
        freed_bytes: freed,
      };
    }
    default:
      throw new Error("This option is not available when the app uses a server.");
  }
}

export async function connect(next: SidecarListeners): Promise<() => void> {
  listeners = next;
  let unlistenSync: UnlistenFn | null = null;
  try {
    unlistenSync = await listen<unknown>("remote://sync-progress", (e) => {
      if (e.payload === null || e.payload === undefined) {
        listeners?.onSyncProgress?.(null);
      } else if (isSyncProgressEvent(e.payload)) {
        listeners?.onSyncProgress?.(e.payload);
      }
    });
  } catch {
    // non-Tauri preview
  }
  await sessionStatus();
  next.onSettings(SETTINGS());
  if (!offlineMode) {
    startPolling(); // picks up albums still downloading from an earlier session
    void syncLibrary().catch(() => undefined);
  }
  return () => {
    unlistenSync?.();
    listeners = null;
    stopPolling();
  };
}

export async function request<T>(method: string, params: Record<string, unknown>, guard: (v: unknown) => v is T): Promise<T> {
  const value = await dispatch(method, params);
  if (!guard(value)) throw new Error("Unexpected answer from the server.");
  return value;
}
