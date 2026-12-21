// Contracts mirror musyric/service.py and musyric/sidecar.py. Every value crossing the sidecar boundary
// is checked at runtime by the guards below before the UI trusts it.

export type Album = {
  collection_id: number;
  artist: string;
  album: string;
  cover_url_hq: string;
  track_count: number;
  year: string;
  downloaded_count: number;
  is_complete: boolean;
};

export type SongSearchHit = {
  collection_id: number;
  artist: string;
  album: string;
  cover_url_hq: string;
  track_count: number;
  year: string;
  title: string;
  track_number: number;
  disc_number: number;
  duration_ms: number;
  preview_url: string;
  downloaded: boolean;
};

export type Track = {
  title: string;
  artist: string;
  album: string;
  track_number: number;
  duration_ms: number;
  year: string;
  genre: string;
  disc_number: number;
  preview_url: string;
  downloaded: boolean;
  also_in: string[];
};

export type HistoryEntry = {
  collection_id: number;
  artist: string;
  album: string;
  track_count: number | null;
  year: string | null;
  folder_path: string | null;
  downloaded_tracks: number;
};

export type TrackStage =
  | "searching" | "downloading" | "lyrics" | "tagging"
  | "done" | "skipped" | "not_found" | "failed";

export type TransferProgress = {
  percent: number | null;
  downloaded_bytes: number;
  total_bytes: number | null;
  speed_bps: number | null;
  eta_seconds: number | null;
};

export type SyncProgressEvent = {
  file: string;
  title: string;
  file_index: number;
  file_total: number;
  percent: number | null;
  downloaded_bytes: number;
  total_bytes: number | null;
  speed_bps: number | null;
  eta_seconds: number | null;
};

export type TrackEvent = {
  job_id: number;
  collection_id: number;
  disc: number;
  track: number;
  title: string;
  index: number;
  total: number;
  stage: TrackStage;
  detail: string | null;
  progress?: TransferProgress | null;
};

export type DownloadSummary = {
  job_id: number;
  collection_id: number;
  done: number;
  skipped: number;
  not_found: number;
  failed: number;
  cancelled: boolean;
  error: string | null;
  folder?: string;
};

export type JobState = "queued" | "running" | "finished" | "cancelled";

export type QueueJob = {
  job_id: number;
  collection_id: number;
  album: string;
  artist: string;
  total: number;
  finished: number;
  state: JobState;
};

export type Settings = { music_dir: string; quality: string; qualities: string[] };

export type LibraryTrack = {
  disc: number;
  track: number;
  title: string;
  path: string;
  cover: string | null;
  has_lyrics: boolean;
  duration?: number | null;
  size_bytes?: number;
};

export type DeleteResult = {
  collection_id: number;
  deleted_paths: string[];
  deleted_album: boolean;
  freed_bytes: number;
};

export type LibrarySong = LibraryTrack & {
  collection_id: number;
  artist: string;
  album: string;
  year: string | null;
  duration: number | null;
  size_bytes?: number;
};

export type LibrarySnapshot = { albums: HistoryEntry[]; songs: LibrarySong[] };

export type Lyrics = { synced: string | null; plain: string | null };

export type DeleteTrackResult = {
  deleted: boolean;
  path: string;
  freed_bytes: number;
  album_removed: boolean;
};

export type DeleteAlbumResult = {
  deleted_tracks: number;
  freed_bytes: number;
  album_removed: boolean;
};

export type UpdateInfo = {
  current_version: string;
  latest_version: string;
  has_update: boolean;
  release_url: string;
  download_url: string | null;
  release_notes?: string | null;
  published_at?: string | null;
  sha256?: string | null;
  size_bytes?: number | null;
  latest_version_code?: number | null;
  mandatory?: boolean;
};

export type TrackKey = `${number}-${number}`;

export const trackKey = (disc: number, track: number): TrackKey => `${disc}-${track}`;

type Obj = Record<string, unknown>;

export const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isNullable = <T>(guard: (v: unknown) => v is T) => (v: unknown): v is T | null => v === null || guard(v);

const STAGES: readonly TrackStage[] = [
  "searching", "downloading", "lyrics", "tagging", "done", "skipped", "not_found", "failed",
];
const isStage = (v: unknown): v is TrackStage => STAGES.some((s) => s === v);

export const isAlbum = (v: unknown): v is Album =>
  isObject(v) && isInt(v.collection_id) && isStr(v.artist) && isStr(v.album) && isStr(v.cover_url_hq) &&
  isInt(v.track_count) && isStr(v.year) && isInt(v.downloaded_count) && isBool(v.is_complete);

export const isSongSearchHit = (v: unknown): v is SongSearchHit =>
  isObject(v) && isInt(v.collection_id) && isStr(v.artist) && isStr(v.album) && isStr(v.cover_url_hq) &&
  isInt(v.track_count) && isStr(v.year) && isStr(v.title) && isInt(v.track_number) &&
  isInt(v.disc_number) && isInt(v.duration_ms) && isStr(v.preview_url) && isBool(v.downloaded);

export const isTrack = (v: unknown): v is Track =>
  isObject(v) && isStr(v.title) && isStr(v.artist) && isStr(v.album) && isInt(v.track_number) &&
  isInt(v.duration_ms) && isStr(v.year) && isStr(v.genre) && isInt(v.disc_number) && isStr(v.preview_url) &&
  isBool(v.downloaded) && Array.isArray(v.also_in) && v.also_in.every(isStr);

export const isHistoryEntry = (v: unknown): v is HistoryEntry =>
  isObject(v) && isInt(v.collection_id) && isStr(v.artist) && isStr(v.album) &&
  isNullable(isInt)(v.track_count) && isNullable(isStr)(v.year) && isNullable(isStr)(v.folder_path) &&
  isInt(v.downloaded_tracks);

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export const isTransferProgress = (v: unknown): v is TransferProgress =>
  isObject(v) &&
  isNullable(isNum)(v.percent) &&
  isNum(v.downloaded_bytes) &&
  isNullable(isNum)(v.total_bytes) &&
  isNullable(isNum)(v.speed_bps) &&
  isNullable(isNum)(v.eta_seconds);

export const isSyncProgressEvent = (v: unknown): v is SyncProgressEvent =>
  isObject(v) &&
  isStr(v.file) &&
  isStr(v.title) &&
  isInt(v.file_index) &&
  isInt(v.file_total) &&
  isNullable(isNum)(v.percent) &&
  isNum(v.downloaded_bytes) &&
  isNullable(isNum)(v.total_bytes) &&
  isNullable(isNum)(v.speed_bps) &&
  isNullable(isNum)(v.eta_seconds);

export const isTrackEvent = (v: unknown): v is TrackEvent =>
  isObject(v) && isInt(v.job_id) && isInt(v.collection_id) && isNullable(isStr)(v.detail) && isInt(v.disc) && isInt(v.track) && isStr(v.title) && isInt(v.index) && isInt(v.total) &&
  isStage(v.stage) && (v.progress === undefined || v.progress === null || isTransferProgress(v.progress));

export const isDownloadSummary = (v: unknown): v is DownloadSummary =>
  isObject(v) && isInt(v.job_id) && isInt(v.collection_id) && isInt(v.done) && isInt(v.skipped) && isInt(v.not_found) &&
  isInt(v.failed) && isBool(v.cancelled) && isNullable(isStr)(v.error) &&
  (v.folder === undefined || isStr(v.folder));

export const listOf = <T>(guard: (v: unknown) => v is T) => (v: unknown): v is T[] =>
  Array.isArray(v) && v.every(guard);

export const isNullableListOf = <T>(guard: (v: unknown) => v is T) => (v: unknown): v is T[] | null =>
  v === null || listOf(guard)(v);

const JOB_STATES: readonly JobState[] = ["queued", "running", "finished", "cancelled"];

export const isQueueJob = (v: unknown): v is QueueJob =>
  isObject(v) && isInt(v.job_id) && isInt(v.collection_id) && isStr(v.album) && isStr(v.artist) &&
  isInt(v.total) && isInt(v.finished) && JOB_STATES.some((s) => s === v.state);

export const isSettings = (v: unknown): v is Settings =>
  isObject(v) && isStr(v.music_dir) && isStr(v.quality) && Array.isArray(v.qualities) && v.qualities.every(isStr);

export const isLibraryTrack = (v: unknown): v is LibraryTrack =>
  isObject(v) && isInt(v.disc) && isInt(v.track) && isStr(v.title) && isStr(v.path) &&
  isNullable(isStr)(v.cover) && isBool(v.has_lyrics) &&
  (v.duration === undefined || v.duration === null || isNum(v.duration)) &&
  (v.size_bytes === undefined || typeof v.size_bytes === "number");

export const isDeleteResult = (v: unknown): v is DeleteResult =>
  isObject(v) && isInt(v.collection_id) && listOf(isStr)(v.deleted_paths) &&
  isBool(v.deleted_album) && typeof v.freed_bytes === "number";

export const isLibrarySong = (v: unknown): v is LibrarySong =>
  isObject(v) && isInt(v.collection_id) && isStr(v.artist) && isStr(v.album) &&
  isNullable(isStr)(v.year) && (v.duration === null || typeof v.duration === "number") &&
  (v.size_bytes === undefined || isNum(v.size_bytes)) && isLibraryTrack(v);

export const isLibrarySnapshot = (v: unknown): v is LibrarySnapshot =>
  isObject(v) && listOf(isHistoryEntry)(v.albums) && listOf(isLibrarySong)(v.songs);

export const isLyrics = (v: unknown): v is Lyrics =>
  isObject(v) && isNullable(isStr)(v.synced) && isNullable(isStr)(v.plain);

export const isDeleteTrackResult = (v: unknown): v is DeleteTrackResult =>
  isObject(v) && isBool(v.deleted) && isStr(v.path) && isNum(v.freed_bytes) && isBool(v.album_removed);

export const isDeleteAlbumResult = (v: unknown): v is DeleteAlbumResult =>
  isObject(v) && isInt(v.deleted_tracks) && isNum(v.freed_bytes) && isBool(v.album_removed);

export const isUpdateInfo = (v: unknown): v is UpdateInfo =>
  isObject(v) && isStr(v.current_version) && isStr(v.latest_version) &&
  isBool(v.has_update) && isStr(v.release_url) && isNullable(isStr)(v.download_url) &&
  (v.release_notes === undefined || v.release_notes === null || isStr(v.release_notes)) &&
  (v.published_at === undefined || v.published_at === null || isStr(v.published_at)) &&
  (v.sha256 === undefined || v.sha256 === null || isStr(v.sha256)) &&
  (v.size_bytes === undefined || v.size_bytes === null || isNum(v.size_bytes)) &&
  (v.latest_version_code === undefined || v.latest_version_code === null || isInt(v.latest_version_code)) &&
  (v.mandatory === undefined || isBool(v.mandatory));
