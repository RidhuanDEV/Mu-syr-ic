import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button } from "../../components/ui/Button";
import { Checkbox } from "../../components/ui/Checkbox";
import { Icon } from "../../components/ui/Icon";
import { IconButton } from "../../components/ui/IconButton";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SurfaceButton } from "../../components/ui/SurfaceButton";
import { TextField } from "../../components/ui/TextField";
import { useToast } from "../../components/ui/Toast";
import { formatBytes, formatEta, formatSpeed } from "../../lib/format";
import { useI18n, type Translate } from "../../lib/i18n";
import { errorText, type Load } from "../../lib/load";
import { request } from "../../lib/engine";
import {
  isAlbum, isNullableListOf, isObject, isSongSearchHit, isTrack, listOf, trackKey,
  type Album, type DownloadSummary, type QueueJob, type SongSearchHit, type Track, type TrackKey,
} from "../../lib/types";
import { TrackRow, type TrackProgress } from "./TrackRow";
import { useTrackPreview } from "./useTrackPreview";

type SearchMode = "artist" | "song" | "album";
type RecentSearch = { query: string; mode: SearchMode };

const RECENT_STORAGE_KEY = "musyric.recentSearches.v1";
const MAX_RECENT = 8;

const isSearchMode = (v: unknown): v is SearchMode => v === "artist" || v === "song" || v === "album";
const isRecentSearch = (v: unknown): v is RecentSearch =>
  isObject(v) && typeof v.query === "string" && v.query.trim().length > 0 && isSearchMode(v.mode);

function readRecentSearches(): RecentSearch[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(RECENT_STORAGE_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isRecentSearch).slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

function writeRecentSearches(items: RecentSearch[]): void {
  try {
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_RECENT)));
  } catch {
    // ignore storage errors
  }
}

// Same estimate as the CLI: AAC at the default 256 kbps.
const estimateMb = (ms: number): number => (ms / 1000) * 256 / 8 / 1024;
const thumb = (url: string): string => url.replace("600x600bb", "120x120bb");
const formatDuration = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const isQueued = (v: unknown): v is { job_id: number; position: number } =>
  isObject(v) && typeof v.job_id === "number" && typeof v.position === "number";

export const progressKey = (collectionId: number, disc: number, track: number): string => `${collectionId}:${disc}-${track}`;

function hitToAlbum(hit: SongSearchHit): Album {
  return {
    collection_id: hit.collection_id,
    artist: hit.artist,
    album: hit.album,
    cover_url_hq: hit.cover_url_hq,
    track_count: hit.track_count,
    year: hit.year,
    downloaded_count: hit.downloaded ? 1 : 0,
    is_complete: false,
  };
}

export type DeletedLibrarySignal = {
  version: number;
  collectionId?: number;
  deletedCount?: number;
  deletedAlbum?: boolean;
};

type Props = {
  active: boolean;
  engineReady: boolean;
  progress: ReadonlyMap<string, TrackProgress>;
  jobs: QueueJob[];
  lastSummary: DownloadSummary | null;
  deletedSignal?: DeletedLibrarySignal;
  onAlbumQueued?: (jobId: number, album: Album) => void;
  backRef?: { current: (() => boolean) | null };
};

export function SearchView({ active, engineReady, progress, jobs, lastSummary, deletedSignal, onAlbumQueued, backRef }: Props) {
  const { t, engine } = useI18n();
  const [mode, setMode] = useState<SearchMode>("artist");
  const [query, setQuery] = useState("");
  const [lastQuery, setLastQuery] = useState("");
  const [recent, setRecent] = useState<RecentSearch[]>(readRecentSearches);
  const [coverAttempt, setCoverAttempt] = useState(0);
  const [albums, setAlbums] = useState<Load<Album[]>>({ state: "idle" });
  const [songs, setSongs] = useState<Load<SongSearchHit[]>>({ state: "idle" });
  const [selected, setSelected] = useState<Album | null>(null);
  const [tracks, setTracks] = useState<Load<Track[] | null>>({ state: "idle" });
  const [checked, setChecked] = useState<ReadonlySet<TrackKey>>(new Set());
  const searchReqRef = useRef(0);
  const tracksReqRef = useRef(0);
  const savedSelectionRef = useRef<Map<number, ReadonlySet<TrackKey>>>(new Map());
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const isAlbumActive = (collectionId: number): boolean =>
    jobsRef.current.some((j) => j.collection_id === collectionId && (j.state === "running" || j.state === "queued"));
  const notify = useToast();
  const preview = useTrackPreview();

  if (backRef) {
    backRef.current = () => {
      if (!selected) return false;
      preview.stop();
      setSelected(null);
      return true;
    };
  }

  useEffect(() => {
    const activeIds = new Set(
      jobs.filter((j) => j.state === "running" || j.state === "queued").map((j) => j.collection_id),
    );
    for (const id of savedSelectionRef.current.keys()) {
      if (!activeIds.has(id)) savedSelectionRef.current.delete(id);
    }
  }, [jobs]);

  useEffect(() => {
    if (!active) preview.stop();
  }, [active, preview.stop]);

  const loadTracks = useCallback(async (album: Album, preselect: boolean) => {
    const seq = ++tracksReqRef.current;
    if (preselect) setTracks({ state: "loading" });
    try {
      const data = await request("tracks", { album }, isNullableListOf(isTrack));
      if (seq !== tracksReqRef.current) return;
      setTracks({ state: "ok", data });
      // Pre-select what is missing; keep saved selection only while a download for this album is active.
      if (preselect) {
        const list = data ?? [];
        const validKeys = new Set(list.map((x) => trackKey(x.disc_number, x.track_number)));
        const saved = isAlbumActive(album.collection_id) ? savedSelectionRef.current.get(album.collection_id) : undefined;
        if (saved) {
          setChecked(new Set([...saved].filter((k) => validKeys.has(k))));
        } else {
          setChecked(new Set(list.filter((x) => !x.downloaded && x.also_in.length === 0)
            .map((x) => trackKey(x.disc_number, x.track_number))));
        }
      }
    } catch (err) {
      if (seq !== tracksReqRef.current) return;
      setTracks({ state: "error", message: errorText(err) });
    }
  }, []);

  // Refresh "On disk" marks when a download finishes (both open album and song search results).
  useEffect(() => {
    if (!lastSummary) return;
    if (selected && lastSummary.collection_id === selected.collection_id) {
      void loadTracks(selected, false);
    }
    if (lastSummary.done > 0) {
      setSongs((prev) => {
        if (prev.state !== "ok") return prev;
        return {
          state: "ok",
          data: prev.data.map((hit) => {
            if (hit.collection_id !== lastSummary.collection_id) return hit;
            const live = progress.get(progressKey(hit.collection_id, hit.disc_number, hit.track_number));
            return live?.stage === "done" || live?.stage === "skipped" ? { ...hit, downloaded: true } : hit;
          }),
        };
      });
    }
  }, [lastSummary, selected, loadTracks, progress]);

  // Refresh "On disk" marks and album badges after songs or albums are deleted in Library.
  useEffect(() => {
    if (!deletedSignal || deletedSignal.version === 0) return;
    if (deletedSignal.collectionId !== undefined) {
      const targetId = deletedSignal.collectionId;
      const drop = deletedSignal.deletedCount ?? 0;
      setAlbums((prev) => {
        if (prev.state !== "ok") return prev;
        return {
          state: "ok",
          data: prev.data.map((a) => {
            if (a.collection_id !== targetId) return a;
            const nextCount = deletedSignal.deletedAlbum ? 0 : Math.max(0, a.downloaded_count - drop);
            return { ...a, downloaded_count: nextCount, is_complete: nextCount >= a.track_count && a.track_count > 0 };
          }),
        };
      });
      if (deletedSignal.deletedAlbum) {
        setSongs((prev) => {
          if (prev.state !== "ok") return prev;
          return {
            state: "ok",
            data: prev.data.map((hit) => (hit.collection_id === targetId ? { ...hit, downloaded: false } : hit)),
          };
        });
      }
    }
    if (selected && (deletedSignal.collectionId === undefined || selected.collection_id === deletedSignal.collectionId)) {
      void loadTracks(selected, false);
    }
  }, [deletedSignal, selected, loadTracks]);

  function recordRecent(q: string, m: SearchMode) {
    setRecent((prev) => {
      const next: RecentSearch[] = [
        { query: q, mode: m },
        ...prev.filter((item) => !(item.query.toLowerCase() === q.toLowerCase() && item.mode === m)),
      ].slice(0, MAX_RECENT);
      writeRecentSearches(next);
      return next;
    });
  }

  function clearRecent() {
    setRecent([]);
    writeRecentSearches([]);
  }

  async function runSearch(rawTerm: string, targetMode: SearchMode = mode) {
    const term = rawTerm.trim();
    if (!term) return;
    preview.stop();
    const seq = ++searchReqRef.current;
    tracksReqRef.current++;
    setLastQuery(term);
    recordRecent(term, targetMode);
    setCoverAttempt((c) => c + 1);
    setSelected(null);
    setTracks({ state: "idle" });

    if (targetMode === "song") {
      setSongs({ state: "loading" });
      try {
        const data = await request("search_songs", { query: term }, listOf(isSongSearchHit));
        if (seq !== searchReqRef.current) return;
        setSongs({ state: "ok", data });
      } catch (err) {
        if (seq !== searchReqRef.current) return;
        setSongs({ state: "error", message: errorText(err) });
      }
      return;
    }

    setAlbums({ state: "loading" });
    try {
      const data = targetMode === "album"
        ? await request("search_albums", { query: term }, listOf(isAlbum))
        : await request("albums", { artist: term }, listOf(isAlbum));
      if (seq !== searchReqRef.current) return;
      setAlbums({ state: "ok", data });
    } catch (err) {
      if (seq !== searchReqRef.current) return;
      setAlbums({ state: "error", message: errorText(err) });
    }
  }

  function search(e: FormEvent) {
    e.preventDefault();
    void runSearch(query, mode);
  }

  function changeMode(next: SearchMode) {
    if (next === mode) return;
    setMode(next);
    preview.stop();
    if (query.trim() && engineReady) {
      void runSearch(query, next);
    }
  }

  function openAlbum(album: Album) {
    if (selected?.collection_id === album.collection_id && tracks.state !== "error") return;
    preview.stop();
    setSelected(album);
    setChecked(isAlbumActive(album.collection_id) ? (savedSelectionRef.current.get(album.collection_id) ?? new Set()) : new Set());
    void loadTracks(album, true);
  }

  function retryTracks() {
    if (!selected) return;
    setCoverAttempt((c) => c + 1);
    void loadTracks(selected, true);
  }

  async function enqueueFor(album: Album, keys: number[][], urls?: Record<string, string>) {
    const res = await request("download", { album, keys, ...(urls ? { urls } : {}) }, isQueued);
    onAlbumQueued?.(res.job_id, album);
    const vars = { album: album.album, n: keys.length, pos: res.position };
    notify({ message: res.position === 0 ? t("toast.downloadNow", vars) : t("toast.downloadQueued", vars), tone: "success" });
  }

  async function enqueue(keys: number[][], urls?: Record<string, string>) {
    if (!selected) return;
    await enqueueFor(selected, keys, urls);
  }
  const enqueueOrNotify = (keys: number[][]) =>
    void enqueue(keys).catch((err: unknown) => notify({ message: engine(errorText(err)), tone: "error", key: "download-error" }));

  const quickDownloadSong = (hit: SongSearchHit) => {
    const album = hitToAlbum(hit);
    void enqueueFor(album, [[hit.disc_number, hit.track_number]]).catch((err: unknown) =>
      notify({ message: engine(errorText(err)), tone: "error", key: "download-error" }));
  };

  const trackList = useMemo(() => (tracks.state === "ok" ? tracks.data ?? [] : []), [tracks]);
  const multiDisc = trackList.some((x) => x.disc_number > 1);
  const selectedTracks = trackList.filter((x) => checked.has(trackKey(x.disc_number, x.track_number)));
  const selectedMb = selectedTracks.reduce((sum, x) => sum + estimateMb(x.duration_ms), 0);
  const albumJob = selected ? jobs.find((j) => j.collection_id === selected.collection_id && (j.state === "running" || j.state === "queued")) : undefined;
  const n = selectedTracks.length;
  const searching = mode === "song" ? songs.state === "loading" : albums.state === "loading";

  function toggle(key: TrackKey, on: boolean) {
    setChecked((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      if (selected && isAlbumActive(selected.collection_id)) savedSelectionRef.current.set(selected.collection_id, next);
      return next;
    });
  }

  function toggleAll(on: boolean) {
    const next = on ? new Set(trackList.map((x) => trackKey(x.disc_number, x.track_number))) : new Set<TrackKey>();
    setChecked(next);
    if (selected && isAlbumActive(selected.collection_id)) savedSelectionRef.current.set(selected.collection_id, next);
  }

  const placeholderKey = mode === "song"
    ? "search.placeholderSong"
    : mode === "album"
      ? "search.placeholderAlbum"
      : "search.placeholder";
  const idleKey = mode === "song"
    ? "search.idleSong"
    : mode === "album"
      ? "search.idleAlbum"
      : "search.idle";

  return (
    <main className="workspace" data-detail-open={selected ? "true" : undefined}>
      <section className="albums" aria-labelledby="albums-title">
        <div className="search-head" data-tour="search">
          <form className="search" onSubmit={(e) => void search(e)} role="search">
            <TextField label={t("search.label")} hideLabel type="search" placeholder={t(placeholderKey)}
              value={query} onChange={(e) => setQuery(e.currentTarget.value)} maxLength={200} />
            <Button type="submit" variant="primary" disabled={!engineReady || !query.trim()} busy={searching}>
              {t("search.button")}
            </Button>
          </form>
          <div className="search-modes">
            <SegmentedControl
              label={t("search.byLabel")}
              hideLabel
              value={mode}
              options={[
                { value: "artist", label: t("search.modeArtist") },
                { value: "song", label: t("search.modeSong") },
                { value: "album", label: t("search.modeAlbum") },
              ]}
              onChange={changeMode}
            />
          </div>
          {recent.length > 0 && (
            <div className="recent-searches" aria-label={t("search.recent")}>
              <div className="recent-searches__chips">
                {recent.map((item) => (
                  <SurfaceButton
                    key={`${item.mode}:${item.query}`}
                    className="recent-chip"
                    onClick={() => {
                      setMode(item.mode);
                      setQuery(item.query);
                      void runSearch(item.query, item.mode);
                    }}
                  >
                    <span className="recent-chip__mode">
                      {item.mode === "song" ? t("search.modeSong") : item.mode === "album" ? t("search.modeAlbum") : t("search.modeArtist")}
                    </span>
                    <span className="recent-chip__text">{item.query}</span>
                  </SurfaceButton>
                ))}
              </div>
              <Button variant="ghost" onClick={clearRecent}>{t("search.clearRecent")}</Button>
            </div>
          )}
        </div>

        <h2 id="albums-title" className="visually-hidden">{t("search.albumsHeading")}</h2>
        <div className="albums__body" data-tour="albums">
          {mode === "song" ? (
            <>
              {songs.state === "idle" && <p className="muted pad">{t(idleKey)}</p>}
              {songs.state === "loading" && <p className="muted pad">{t("search.loadingSongs")}</p>}
              {songs.state === "error" && (
                <div className="search-error">
                  <p className="error" role="alert">{engine(songs.message)}</p>
                  <Button variant="ghost" disabled={!engineReady} onClick={() => void runSearch(lastQuery, "song")}>
                    {t("search.retry")}
                  </Button>
                </div>
              )}
              {songs.state === "ok" && songs.data.length === 0 && <p className="muted pad">{t("search.emptySongs", { q: lastQuery })}</p>}
              {songs.state === "ok" && songs.data.length > 0 && (
                <ul className="album-list song-hits">
                  {songs.data.map((hit) => {
                    const hitKey = `${hit.collection_id}:${hit.disc_number}-${hit.track_number}`;
                    const live = progress.get(hitKey);
                    const stage = live?.stage;
                    const isActive = stage === "searching" || stage === "downloading" || stage === "lyrics" || stage === "tagging";
                    const isOnDisk = hit.downloaded || stage === "done" || stage === "skipped";
                    const isProblem = stage === "failed" || stage === "not_found";
                    const transfer = stage === "downloading" ? live?.progress ?? null : null;
                    const pct = transfer?.percent !== null && transfer?.percent !== undefined
                      ? Math.min(Math.max(transfer.percent, 0), 100)
                      : null;
                    const indeterminate = stage === "searching" || stage === "lyrics" || stage === "tagging" ||
                      (stage === "downloading" && (transfer === null || pct === null));
                    const speedText = formatSpeed(transfer?.speed_bps);
                    const etaText = formatEta(transfer?.eta_seconds);
                    const bytesText = transfer && transfer.downloaded_bytes > 0
                      ? (transfer.total_bytes
                        ? `${formatBytes(transfer.downloaded_bytes)} / ${formatBytes(transfer.total_bytes)}`
                        : formatBytes(transfer.downloaded_bytes))
                      : null;
                    const handleRowClick = () => {
                      if (!engineReady || isActive) return;
                      if (isOnDisk) {
                        notify({ message: t("search.songAlreadyOnDisk", { title: hit.title }), tone: "info", key: `on-disk-${hitKey}` });
                        return;
                      }
                      quickDownloadSong(hit);
                    };
                    return (
                      <li key={hitKey} className="song-hit" data-stage={stage}>
                        <div className="song-hit__main">
                          <Button
                            variant="row"
                            aria-label={isOnDisk
                              ? t("search.songAlreadyOnDisk", { title: hit.title })
                              : t("search.downloadSongOne", { title: hit.title })}
                            disabled={!engineReady || isActive}
                            onClick={handleRowClick}
                          >
                            {hit.cover_url_hq ? (
                              <img key={`${hitKey}-${coverAttempt}`} src={thumb(hit.cover_url_hq)} alt="" width={48} height={48} loading="lazy" />
                            ) : (
                              <span className="lib-album-thumb lib-song__cover--empty" aria-hidden="true"><Icon name="note" size={18} /></span>
                            )}
                            <span className="album-row__text">
                              <span className="album-row__title">{hit.title}</span>
                              <span className="muted song-hit__sub">{hit.artist} · {hit.album}</span>
                            </span>
                            <span className="song-hit__end">
                              <span className="muted num song-hit__dur">{formatDuration(hit.duration_ms)}</span>
                              {live ? (
                                <span className={`stage stage--${live.stage} num`}>
                                  {stage === "downloading" && pct !== null
                                    ? `${Math.round(pct)}%`
                                    : t(`stage.${live.stage}`)}
                                </span>
                              ) : isOnDisk ? (
                                <span className="badge">{t("track.onDisk")}</span>
                              ) : (
                                <span className="song-hit__dl-icon" aria-hidden="true">
                                  <Icon name="download" size={18} />
                                </span>
                              )}
                            </span>
                          </Button>
                          {isProblem && (
                            <span className="song-hit__action">
                              <IconButton
                                icon="refresh"
                                label={t("track.retry")}
                                disabled={!engineReady}
                                onClick={() => quickDownloadSong(hit)}
                              />
                            </span>
                          )}
                        </div>
                        {isActive && (
                          <div className="xfer-bar song-hit__bar" role="progressbar"
                            aria-label={t("dl.trackProgressLabel", { title: hit.title })}
                            aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct !== null ? Math.round(pct) : undefined}>
                            <div className={`xfer-bar__track${indeterminate ? " xfer-bar__track--indeterminate" : ""}`}>
                              <div className="xfer-bar__fill" style={pct !== null ? { transform: `scaleX(${pct / 100})` } : undefined} />
                            </div>
                            {(bytesText || speedText || etaText) && (
                              <div className="xfer-bar__stats muted num">
                                {bytesText && <span>{bytesText}</span>}
                                {speedText && <span>{speedText}</span>}
                                {etaText && <span>{etaText}</span>}
                              </div>
                            )}
                          </div>
                        )}
                        {isProblem && live?.detail && (
                          <p className="track__detail song-hit__detail" role="alert">{engine(live.detail)}</p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          ) : (
            <>
              {albums.state === "idle" && <p className="muted pad">{t(idleKey)}</p>}
              {albums.state === "loading" && <p className="muted pad">{t("search.loading")}</p>}
              {albums.state === "error" && (
                <div className="search-error">
                  <p className="error" role="alert">{engine(albums.message)}</p>
                  <Button variant="ghost" disabled={!engineReady} onClick={() => void runSearch(lastQuery, mode)}>
                    {t("search.retry")}
                  </Button>
                </div>
              )}
              {albums.state === "ok" && albums.data.length === 0 && <p className="muted pad">{t("search.empty", { q: lastQuery })}</p>}
              {albums.state === "ok" && albums.data.length > 0 && (
                <ul className="album-list">
                  {albums.data.map((a) => (
                    <li key={a.collection_id}>
                      <Button variant="row" aria-current={selected?.collection_id === a.collection_id || undefined} onClick={() => openAlbum(a)}>
                        <img key={`${a.collection_id}-${coverAttempt}`} src={thumb(a.cover_url_hq)} alt="" width={48} height={48} loading="lazy" />
                        <span className="album-row__text">
                          <span className="album-row__title">{a.album}</span>
                          <span className="muted">
                            {[mode === "album" ? a.artist : null, a.year, t("search.tracks", { n: a.track_count })].filter(Boolean).join(" · ")}
                          </span>
                        </span>
                        {a.is_complete ? <span className="badge">{t("search.badgeDownloaded")}</span>
                          : a.downloaded_count > 0 ? <span className="badge badge--partial">{a.downloaded_count}/{a.track_count}</span> : null}
                        <span className="row-chevron" aria-hidden="true"><Icon name="chevronRight" size={18} /></span>
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </section>

      <section className="detail" aria-live="polite">
        {!selected && <p className="muted pad">{t("search.pickAlbum")}</p>}
        {selected && (
          <>
            <div className="detail__back">
              <Button variant="ghost" onClick={() => { preview.stop(); setSelected(null); }}>
                <Icon name="chevronLeft" size={18} />
                <span>{t("search.backAlbums")}</span>
              </Button>
            </div>
            <div className="detail__head">
              <img key={`${selected.collection_id}-${coverAttempt}`} src={selected.cover_url_hq} alt={t("search.coverAlt", { album: selected.album })} width={120} height={120} className="detail__cover" />
              <div className="detail__head-text">
                <p className="eyebrow">{t("search.albumEyebrow", { n: selected.track_count })}</p>
                <h2>{selected.album}</h2>
                <p className="muted">{selected.artist}{selected.year ? ` · ${selected.year}` : ""}</p>
              </div>
            </div>

            {tracks.state === "loading" && <p className="muted pad">{t("search.loadingTracks")}</p>}
            {tracks.state === "error" && (
              <div className="search-error">
                <p className="error" role="alert">{engine(tracks.message)}</p>
                <Button variant="ghost" disabled={!engineReady} onClick={retryTracks}>
                  {t("search.retry")}
                </Button>
              </div>
            )}
            {tracks.state === "ok" && tracks.data === null && <p className="error pad" role="alert">{t("search.noTracks")}</p>}
            {trackList.length > 0 && (
              <>
                <div className="tracks-toolbar">
                  <Checkbox checked={n === trackList.length} indeterminate={n > 0 && n < trackList.length}
                    onChange={toggleAll}>
                    {t("search.selectAll")}
                  </Checkbox>
                </div>
                <ol className="tracks">
                  {trackList.map((x) => {
                    const key = trackKey(x.disc_number, x.track_number);
                    const number = multiDisc ? `${x.disc_number}-${String(x.track_number).padStart(2, "0")}`
                      : String(x.track_number).padStart(2, "0");
                    const one = [[x.disc_number, x.track_number]];
                    return (
                      <TrackRow key={key} track={x} number={number} checked={checked.has(key)}
                        progress={progress.get(progressKey(selected.collection_id, x.disc_number, x.track_number))}
                        previewStatus={preview.activeKey === key ? preview.status : "idle"}
                        previewProgress={preview.activeKey === key ? preview.progress : 0}
                        onPreviewToggle={() => preview.toggle(key, x.preview_url)}
                        onToggle={(on) => toggle(key, on)} onRetry={() => enqueueOrNotify(one)}
                        onLink={(url) => enqueue(one, { [key]: url })} />
                    );
                  })}
                </ol>
              </>
            )}

            <footer className="actionbar" data-tour="download">
              <div className="actionbar__meta">
                {!albumJob && lastSummary?.collection_id === selected.collection_id && <SummaryText summary={lastSummary} t={t} engine={engine} />}
                {albumJob && (
                  <span className="badge badge--live">
                    {albumJob.state === "running" ? t("search.jobRunning", { done: albumJob.finished, total: albumJob.total }) : t("search.jobWaiting")}
                  </span>
                )}
                <span className="muted num">{t("search.selectedSize", { n, mb: selectedMb.toFixed(0) })}</span>
              </div>
              <Button variant="primary" disabled={!engineReady || n === 0}
                onClick={() => {
                  if (selected) savedSelectionRef.current.set(selected.collection_id, checked);
                  enqueueOrNotify(selectedTracks.map((x) => [x.disc_number, x.track_number]));
                }}>
                {n === 0 ? t("search.downloadNone") : n === 1 ? t("search.downloadOne") : t("search.downloadMany", { n })}
              </Button>
            </footer>
          </>
        )}
      </section>
    </main>
  );
}

function SummaryText({ summary, t, engine }: { summary: DownloadSummary; t: Translate; engine: (m: string) => string }) {
  if (summary.error) return <span className="error" role="alert">{t("summary.stopped", { message: engine(summary.error) })}</span>;
  const parts = [t("summary.downloaded", { n: summary.done })];
  if (summary.skipped) parts.push(t("summary.skipped", { n: summary.skipped }));
  if (summary.not_found) parts.push(t("summary.notFound", { n: summary.not_found }));
  if (summary.failed) parts.push(t("summary.failed", { n: summary.failed }));
  return <span role="status">{summary.cancelled ? `${t("summary.cancelled")} ` : ""}{parts.join(", ")}.</span>;
}
