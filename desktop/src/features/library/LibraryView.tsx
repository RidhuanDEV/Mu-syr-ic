import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Button } from "../../components/ui/Button";
import { ConfirmDialog, type DialogAction } from "../../components/ui/ConfirmDialog";
import { Icon } from "../../components/ui/Icon";
import { IconButton } from "../../components/ui/IconButton";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { TextField } from "../../components/ui/TextField";
import { useToast } from "../../components/ui/Toast";
import { formatBytes } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import { errorText, type Load } from "../../lib/load";
import { formatTime } from "../../lib/lrc";
import { request, SERVER_MODE } from "../../lib/engine";
import { usePlaylists, type LocalPlaylist } from "../../lib/playlists";
import {
  isDeleteAlbumResult, isDeleteTrackResult, isLibrarySnapshot, isLibraryTrack, listOf,
  type HistoryEntry, type LibrarySong, type LibraryTrack,
} from "../../lib/types";
import { usePlayer } from "../player/PlayerProvider";
import type { PlayItem } from "../player/queue";
import { useQueueActions } from "../player/useQueueActions";
import { PlaylistPickerDialog } from "./PlaylistPickerDialog";

type LibraryMode = "albums" | "songs" | "favorites" | "playlists";
type DeleteScope = "everywhere" | "device";
type DeleteTarget =
  | { kind: "track"; path: string; title: string; collectionId: number }
  | { kind: "album"; album: HistoryEntry; trackPaths: string[]; trackCount: number };

let uidCounter = 0;
const normPath = (p: string): string => p.replace(/\\/g, "/");
const toItems = (album: HistoryEntry, tracks: LibraryTrack[]): PlayItem[] =>
  tracks.map((t) => ({ ...t, uid: `${t.path}#${uidCounter++}`, album: album.album, artist: album.artist }));
const songsToItems = (songs: LibrarySong[]): PlayItem[] =>
  songs.map((s) => ({ ...s, uid: `${s.path}#${uidCounter++}` }));

/** Consecutive songs of the same album, with the index of the first one in the flat list. */
function groupByAlbum(songs: LibrarySong[]): { first: number; songs: LibrarySong[] }[] {
  const groups: { first: number; songs: LibrarySong[] }[] = [];
  songs.forEach((s, i) => {
    const last = groups[groups.length - 1];
    if (last && last.songs[0].collection_id === s.collection_id) last.songs.push(s);
    else groups.push({ first: i, songs: [s] });
  });
  return groups;
}

/** Case- and accent-insensitive, so "beyonce" finds "Beyoncé". */
const fold = (s: string): string => s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();

function AlbumTracks({
  album, refreshKey, activeDownload, deletingPaths, onBack, onPlayed, onDeleteTrack, onDeleteAlbum, onPickPlaylist,
}: {
  album: HistoryEntry;
  refreshKey: number;
  activeDownload: boolean;
  deletingPaths: ReadonlySet<string>;
  onBack: () => void;
  onPlayed: () => void;
  onDeleteTrack: (track: LibraryTrack) => void;
  onDeleteAlbum: (tracks: LibraryTrack[]) => void;
  onPickPlaylist: (track: { path: string; title: string }) => void;
}) {
  const { t, engine } = useI18n();
  const player = usePlayer();
  const notify = useToast();
  const { isFavorite, toggleFavorite } = usePlaylists();
  const { addToQueue, playNext } = useQueueActions();
  const [tracks, setTracks] = useState<Load<LibraryTrack[]>>({ state: "loading" });
  const showFolder = (folder: string) =>
    void revealItemInDir(folder).catch(() => notify({ message: t("toast.folderFailed"), tone: "error", key: "folder" }));

  useEffect(() => {
    let cancelled = false;
    request("library_tracks", { collection_id: album.collection_id }, listOf(isLibraryTrack))
      .then((data) => !cancelled && setTracks({ state: "ok", data }))
      .catch((err: unknown) => !cancelled && setTracks({ state: "error", message: errorText(err) }));
    return () => { cancelled = true; };
  }, [album.collection_id, refreshKey]);

  const list = tracks.state === "ok" ? tracks.data : [];
  const cover = list.find((x) => x.cover)?.cover ?? null;
  const multiDisc = list.some((x) => x.disc > 1);
  const play = (start: number) => {
    player.playList(toItems(album, list), start);
    onPlayed();
  };

  return (
    <div className="lib-album">
      <div className="lib-album__bar">
        <Button variant="ghost" onClick={onBack}>
          <Icon name="chevronLeft" size={18} />
          <span>{t("lib.back")}</span>
        </Button>
      </div>
      <div className="detail__head detail__head--lib">
        {cover ? <img src={convertFileSrc(cover)} alt={t("search.coverAlt", { album: album.album })} width={120} height={120} />
          : <span className="cover-empty" aria-hidden="true"><Icon name="note" size={36} /></span>}
        <div className="detail__head-text">
          <p className="eyebrow">{t("lib.eyebrow", { n: list.length })}</p>
          <h2>{album.album}</h2>
          <p className="muted">{album.artist}{album.year ? ` · ${album.year}` : ""}</p>
        </div>
        <div className="lib-album__actions">
          <Button variant="primary" disabled={list.length === 0} onClick={() => play(0)}>
            <Icon name="play" size={18} /> {t("lib.playAlbum")}
          </Button>
          <Button disabled={list.length === 0} onClick={() => playNext(toItems(album, list))}>
            <Icon name="playNext" size={18} /> {t("lib.playNext")}
          </Button>
          <Button disabled={list.length === 0} onClick={() => addToQueue(toItems(album, list))}>
            <Icon name="plus" size={18} /> {t("lib.addQueue")}
          </Button>
          {album.folder_path && (
            <Button variant="ghost" onClick={() => album.folder_path && showFolder(album.folder_path)}>{t("lib.showFolder")}</Button>
          )}
          <Button variant="ghost" disabled={list.length === 0 || activeDownload} onClick={() => onDeleteAlbum(list)}
            title={activeDownload ? t("lib.deleteBusy") : undefined}>
            <Icon name="trash" size={18} /> {t("lib.deleteAlbum")}
          </Button>
        </div>
      </div>
      {tracks.state === "loading" && <p className="muted pad">{t("lib.loadingSongs")}</p>}
      {tracks.state === "error" && <p className="error pad" role="alert">{engine(tracks.message)}</p>}
      {tracks.state === "ok" && list.length === 0 && <p className="muted pad">{t("lib.noFiles")}</p>}
      {list.length > 0 && (
        <ol className="lib-tracks">
          {list.map((x, i) => {
            const playingThis = player.current?.path === x.path;
            const deletingThis = deletingPaths.has(x.path);
            const fav = isFavorite(x.path);
            const number = multiDisc ? `${x.disc}-${String(x.track).padStart(2, "0")}` : String(x.track).padStart(2, "0");
            return (
              <li key={x.path} className="lib-track" data-playing={playingThis || undefined} data-deleting={deletingThis || undefined}>
                <Button variant="row" aria-current={playingThis || undefined} aria-label={t("lib.playTrack", { title: x.title })}
                  onClick={() => play(i)}>
                  <span className="track__no num">
                    {playingThis && player.playing
                      ? <span className="eq" role="img" aria-label={t("lib.playing")}><span /><span /><span /></span>
                      : number}
                  </span>
                  <span className="lib-track__title">{x.title}</span>
                  {x.has_lyrics && <span className="muted lib-track__tag">{t("lib.lyrics")}</span>}
                </Button>
                <span className="lib-track__actions">
                  <IconButton icon={fav ? "heartFilled" : "heart"} pressed={fav}
                    label={t(fav ? "pl.unfavTrack" : "pl.favTrack", { title: x.title })}
                    onClick={() => toggleFavorite(x.path)} />
                  <IconButton icon="playlist" label={t("pl.addTrack", { title: x.title })}
                    onClick={() => onPickPlaylist({ path: x.path, title: x.title })} />
                  <IconButton icon="playNext" label={t("lib.playNextTrack", { title: x.title })} onClick={() => playNext(toItems(album, [x]))} />
                  <IconButton icon="plus" label={t("lib.addTrack", { title: x.title })} onClick={() => addToQueue(toItems(album, [x]))} />
                  <IconButton icon="trash" label={t("lib.deleteTrack", { title: x.title })} disabled={activeDownload || deletingThis}
                    onClick={() => onDeleteTrack(x)} />
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

const MODE_STORAGE_KEY = "musyric.libraryMode";
const initialMode = (): LibraryMode => {
  try {
    const raw = window.localStorage.getItem(MODE_STORAGE_KEY);
    if (raw === "songs" || raw === "favorites" || raw === "playlists") return raw;
    return "albums";
  } catch {
    return "albums";
  }
};

export function LibraryView({
  refreshKey, onPlayed, onLibraryChanged, onStorageMeasured, activeCollectionIds, backRef, offline = false,
}: {
  refreshKey: number;
  onPlayed: () => void;
  onLibraryChanged?: () => void;
  onStorageMeasured?: (usage: { bytes: number; songs: number }) => void;
  activeCollectionIds?: ReadonlySet<number>;
  backRef?: { current: (() => boolean) | null };
  offline?: boolean;
}) {
  const { t, engine } = useI18n();
  const player = usePlayer();
  const notify = useToast();
  const plStore = usePlaylists();
  const { addToQueue, playNext } = useQueueActions();
  const [mode, setModeState] = useState<LibraryMode>(initialMode);
  const setMode = (next: LibraryMode) => {
    setModeState(next);
    setOpenPlaylistId(null);
    try {
      window.localStorage.setItem(MODE_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  };
  const [history, setHistory] = useState<Load<HistoryEntry[]>>({ state: "loading" });
  const [songs, setSongs] = useState<Load<LibrarySong[]>>({ state: "loading" });
  const [open, setOpen] = useState<HistoryEntry | null>(null);
  const [openPlaylistId, setOpenPlaylistId] = useState<string | null>(null);
  const [newPlaylistName, setNewPlaylistName] = useState("");
  const [deletePlaylistTarget, setDeletePlaylistTarget] = useState<LocalPlaylist | null>(null);
  const [pickerTrack, setPickerTrack] = useState<{ path: string; title: string } | null>(null);
  const [query, setQuery] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<DeleteTarget | null>(null);
  const [deletingScope, setDeletingScope] = useState<DeleteScope | null>(null);
  const [deletingPaths, setDeletingPaths] = useState<ReadonlySet<string>>(new Set());

  if (backRef) {
    backRef.current = () => {
      if (pickerTrack) {
        setPickerTrack(null);
        return true;
      }
      if (deletePlaylistTarget) {
        setDeletePlaylistTarget(null);
        return true;
      }
      if (confirmDelete) {
        if (!deletingScope) setConfirmDelete(null);
        return true;
      }
      if (openPlaylistId) {
        setOpenPlaylistId(null);
        return true;
      }
      if (!open) return false;
      setOpen(null);
      return true;
    };
  }

  const load = useCallback(async () => {
    try {
      const snap = await request("library_snapshot", {}, isLibrarySnapshot);
      setHistory({ state: "ok", data: snap.albums });
      setSongs({ state: "ok", data: snap.songs });
      setOpen((prev) => (prev && snap.albums.some((h) => h.collection_id === prev.collection_id) ? prev : null));
      const totalBytes = snap.songs.reduce((acc, s) => acc + (s.size_bytes ?? 0), 0);
      onStorageMeasured?.({ bytes: totalBytes, songs: snap.songs.length });
    } catch (err) {
      const message = errorText(err);
      setHistory({ state: "error", message });
      setSongs({ state: "error", message });
    }
  }, [onStorageMeasured]);

  useEffect(() => { void load(); }, [load, refreshKey]);

  const executeDelete = useCallback(async (target: DeleteTarget, scope: DeleteScope) => {
    const paths = target.kind === "track" ? [target.path] : target.trackPaths;
    setDeletingScope(scope);
    setDeletingPaths(new Set(paths));
    try {
      await player.releasePaths(paths);
      if (target.kind === "track") {
        const res = await request(
          "delete_track",
          { path: target.path, collection_id: target.collectionId, scope },
          isDeleteTrackResult,
        );
        const freed = formatBytes(res.freed_bytes);
        notify({
          message: scope === "device" && SERVER_MODE
            ? t("lib.deletedTrackDevice", { title: target.title, size: freed })
            : t("lib.deletedTrack", { title: target.title, size: freed }),
          tone: "success",
          key: "delete",
        });
        if (res.album_removed && open?.collection_id === target.collectionId) {
          setOpen(null);
        }
      } else {
        const res = await request(
          "delete_album",
          { collection_id: target.album.collection_id, scope },
          isDeleteAlbumResult,
        );
        const freed = formatBytes(res.freed_bytes);
        notify({
          message: scope === "device" && SERVER_MODE
            ? t("lib.deletedAlbumDevice", { album: target.album.album, n: res.deleted_tracks, size: freed })
            : t("lib.deletedAlbum", { album: target.album.album, n: res.deleted_tracks, size: freed }),
          tone: "success",
          key: "delete",
        });
        if (res.album_removed && open?.collection_id === target.album.collection_id) {
          setOpen(null);
        }
      }
      plStore.prunePaths(paths);
      setConfirmDelete(null);
      await load();
      onLibraryChanged?.();
    } catch (err) {
      notify({ message: engine(errorText(err)), tone: "error", key: "delete" });
    } finally {
      setDeletingScope(null);
      setDeletingPaths(new Set());
    }
  }, [player, notify, t, engine, open, load, onLibraryChanged, plStore]);

  const deleteDialogActions: DialogAction[] = useMemo(() => {
    if (!confirmDelete) return [];
    const showDualScope = SERVER_MODE && !offline;
    if (showDualScope) {
      return [
        {
          label: t("lib.deleteDeviceOnly"),
          variant: "secondary",
          busy: deletingScope === "device",
          onClick: () => void executeDelete(confirmDelete, "device"),
        },
        {
          label: t("lib.deleteEverywhere"),
          variant: "danger",
          busy: deletingScope === "everywhere",
          onClick: () => void executeDelete(confirmDelete, "everywhere"),
        },
      ];
    }
    const scope: DeleteScope = SERVER_MODE ? "device" : "everywhere";
    return [
      {
        label: confirmDelete.kind === "album" ? t("lib.deleteAlbumConfirm") : t("lib.deleteConfirm"),
        variant: "danger",
        busy: deletingScope !== null,
        onClick: () => void executeDelete(confirmDelete, scope),
      },
    ];
  }, [confirmDelete, offline, deletingScope, executeDelete, t]);

  const deleteDialog = (
    <>
      <ConfirmDialog
        open={confirmDelete !== null}
        title={confirmDelete?.kind === "album" ? t("lib.deleteAlbumTitle") : t("lib.deleteTrackTitle")}
        description={confirmDelete === null
          ? ""
          : confirmDelete.kind === "album"
            ? t("lib.deleteAlbumDesc", { album: confirmDelete.album.album, n: confirmDelete.trackCount })
            : t("lib.deleteTrackDesc", { title: confirmDelete.title })}
        detail={SERVER_MODE
          ? (offline ? t("lib.deleteOfflineHint") : t("lib.deleteScopeHint"))
          : t("lib.deleteDiskHint")}
        cancelLabel={t("track.cancel")}
        actions={deleteDialogActions}
        busy={deletingScope !== null}
        onClose={() => setConfirmDelete(null)}
      />
      <ConfirmDialog
        open={deletePlaylistTarget !== null}
        title={t("pl.deleteTitle")}
        description={deletePlaylistTarget ? t("pl.deleteDesc", { name: deletePlaylistTarget.name }) : ""}
        detail={t("pl.deleteHint")}
        cancelLabel={t("track.cancel")}
        actions={deletePlaylistTarget ? [{
          label: t("pl.deleteConfirm"),
          variant: "danger",
          onClick: () => {
            plStore.deletePlaylist(deletePlaylistTarget.id);
            if (openPlaylistId === deletePlaylistTarget.id) setOpenPlaylistId(null);
            setDeletePlaylistTarget(null);
          },
        }] : []}
        onClose={() => setDeletePlaylistTarget(null)}
      />
      <PlaylistPickerDialog track={pickerTrack} onClose={() => setPickerTrack(null)} />
    </>
  );

  const all = history.state === "ok" ? history.data : [];
  const allSongs = songs.state === "ok" ? songs.data : [];
  const totalBytes = useMemo(() => allSongs.reduce((acc, s) => acc + (s.size_bytes ?? 0), 0), [allSongs]);
  const songByNormPath = useMemo(() => {
    const map = new Map<string, LibrarySong>();
    for (const s of allSongs) map.set(normPath(s.path), s);
    return map;
  }, [allSongs]);
  const coverByAlbum = useMemo(() => {
    const map = new Map<number, string>();
    for (const s of allSongs) {
      if (s.cover && !map.has(s.collection_id)) map.set(s.collection_id, s.cover);
    }
    return map;
  }, [allSongs]);

  const shown = useMemo(() => {
    const q = fold(query.trim());
    return q ? all.filter((h) => fold(`${h.album} ${h.artist}`).includes(q)) : all;
  }, [all, query]);

  const shownSongs = useMemo(() => {
    const q = fold(query.trim());
    return q ? allSongs.filter((s) => fold(`${s.title} ${s.artist} ${s.album}`).includes(q)) : allSongs;
  }, [allSongs, query]);

  const favoriteSongs = useMemo(() => {
    const favs = allSongs.filter((s) => plStore.isFavorite(s.path));
    const q = fold(query.trim());
    return q ? favs.filter((s) => fold(`${s.title} ${s.artist} ${s.album}`).includes(q)) : favs;
  }, [allSongs, plStore, query]);

  const activePlaylist = useMemo(
    () => (openPlaylistId ? plStore.playlists.find((p) => p.id === openPlaylistId) ?? null : null),
    [openPlaylistId, plStore.playlists],
  );
  const activePlaylistSongs = useMemo(() => {
    if (!activePlaylist) return [];
    const out: LibrarySong[] = [];
    for (const p of activePlaylist.paths) {
      const found = songByNormPath.get(p);
      if (found) out.push(found);
    }
    return out;
  }, [activePlaylist, songByNormPath]);

  const playTarget = mode === "songs"
    ? shownSongs
    : mode === "favorites"
      ? favoriteSongs
      : mode === "playlists" && activePlaylist
        ? activePlaylistSongs
        : allSongs;

  const playAll = () => {
    if (playTarget.length === 0) return;
    player.playList(songsToItems(playTarget), 0);
    onPlayed();
  };
  const shuffleAll = () => {
    if (playTarget.length === 0) return;
    player.playList(songsToItems(playTarget), 0, true);
    onPlayed();
  };

  function handleCreatePlaylist(e: FormEvent) {
    e.preventDefault();
    const created = plStore.createPlaylist(newPlaylistName);
    if (created) {
      setNewPlaylistName("");
      notify({ message: t("pl.created", { name: created.name }), tone: "success", key: "playlist" });
    }
  }

  if (open) {
    return (
      <main className="library">
        <AlbumTracks
          album={open}
          refreshKey={refreshKey}
          activeDownload={activeCollectionIds?.has(open.collection_id) ?? false}
          deletingPaths={deletingPaths}
          onBack={() => setOpen(null)}
          onPlayed={onPlayed}
          onPickPlaylist={setPickerTrack}
          onDeleteTrack={(track) => setConfirmDelete({
            kind: "track",
            path: track.path,
            title: track.title,
            collectionId: open.collection_id,
          })}
          onDeleteAlbum={(tracks) => setConfirmDelete({
            kind: "album",
            album: open,
            trackPaths: tracks.map((x) => x.path),
            trackCount: tracks.length,
          })}
        />
        {deleteDialog}
      </main>
    );
  }

  const hasContent = all.length > 0 || allSongs.length > 0;
  const renderFlatSongRow = (s: LibrarySong, list: LibrarySong[], idx: number, playlistId?: string) => {
    const playingThis = player.current?.path === s.path;
    const deletingThis = deletingPaths.has(s.path);
    const busyAlbum = activeCollectionIds?.has(s.collection_id) ?? false;
    const fav = plStore.isFavorite(s.path);
    return (
      <li key={`${playlistId ?? "song"}-${s.path}`} className="lib-track lib-row"
        data-playing={playingThis || undefined} data-deleting={deletingThis || undefined}>
        <Button variant="row" aria-current={playingThis || undefined} aria-label={t("lib.playTrack", { title: s.title })}
          onClick={() => { player.playList(songsToItems(list), idx); onPlayed(); }}>
          <span className="track__no num">
            {playingThis && player.playing
              ? <span className="eq" role="img" aria-label={t("lib.playing")}><span /><span /><span /></span>
              : idx + 1}
          </span>
          <span className="lib-row__artist">{s.artist}</span>
          <span className="lib-track__title">{s.title}</span>
          {s.has_lyrics && <span className="muted lib-track__tag">{t("lib.lyrics")}</span>}
          <span className="num lib-row__time">{s.duration ? formatTime(s.duration) : ""}</span>
        </Button>
        <span className="lib-track__actions">
          <IconButton icon={fav ? "heartFilled" : "heart"} pressed={fav}
            label={t(fav ? "pl.unfavTrack" : "pl.favTrack", { title: s.title })}
            onClick={() => plStore.toggleFavorite(s.path)} />
          <IconButton icon="playlist" label={t("pl.addTrack", { title: s.title })}
            onClick={() => setPickerTrack({ path: s.path, title: s.title })} />
          <IconButton icon="playNext" label={t("lib.playNextTrack", { title: s.title })} onClick={() => playNext(songsToItems([s]))} />
          <IconButton icon="plus" label={t("lib.addTrack", { title: s.title })} onClick={() => addToQueue(songsToItems([s]))} />
          {playlistId ? (
            <IconButton icon="close" label={t("pl.removeTrack", { title: s.title })}
              onClick={() => plStore.removeTrackFromPlaylist(playlistId, s.path)} />
          ) : (
            <IconButton icon="trash" label={t("lib.deleteTrack", { title: s.title })} disabled={busyAlbum || deletingThis}
              onClick={() => setConfirmDelete({ kind: "track", path: s.path, title: s.title, collectionId: s.collection_id })} />
          )}
        </span>
      </li>
    );
  };

  return (
    <main className="library">
      <div className="lib-head">
        <div className="lib-head__title">
          <h2>{t("lib.title")}</h2>
          {mode === "albums" && all.length > 0 && (
            <span className="muted num">
              {t("lib.count", { n: all.length })}{totalBytes > 0 ? ` · ${formatBytes(totalBytes)}` : ""}
            </span>
          )}
          {mode === "songs" && allSongs.length > 0 && (
            <span className="muted num">
              {t("lib.songCount", { n: shownSongs.length })}{totalBytes > 0 ? ` · ${formatBytes(totalBytes)}` : ""}
            </span>
          )}
          {mode === "favorites" && (
            <span className="muted num">{t("lib.songCount", { n: favoriteSongs.length })}</span>
          )}
          {mode === "playlists" && (
            <span className="muted num">{t("pl.count", { n: plStore.playlists.length })}</span>
          )}
        </div>
        {allSongs.length > 0 && (
          <div className="lib-head__actions">
            <Button variant="primary" disabled={playTarget.length === 0} onClick={playAll}>
              <Icon name="play" size={18} /> {t("lib.playAll")}
            </Button>
            <Button disabled={playTarget.length === 0} onClick={shuffleAll}>
              <Icon name="shuffle" size={18} /> {t("lib.shuffleAll")}
            </Button>
          </div>
        )}
      </div>

      {hasContent && (
        <div className="lib-toolbar">
          <SegmentedControl
            label={t("lib.viewMode")}
            hideLabel
            value={mode}
            options={[
              { value: "albums", label: t("lib.tabAlbums") },
              { value: "songs", label: t("lib.tabSongs") },
              { value: "favorites", label: t("lib.tabFavorites") },
              { value: "playlists", label: t("lib.tabPlaylists") },
            ]}
            onChange={setMode}
          />
          {mode !== "playlists" && (
            <div className="lib-search" role="search">
              <TextField
                label={t("lib.searchLabel")}
                hideLabel
                type="search"
                placeholder={t(mode === "albums" ? "lib.searchPlaceholder" : "lib.searchSongsPlaceholder")}
                value={query}
                onChange={(e) => setQuery(e.currentTarget.value)}
                maxLength={200}
              />
            </div>
          )}
        </div>
      )}

      {mode === "albums" && (
        <>
          {history.state === "loading" && <p className="muted">{t("lib.loading")}</p>}
          {history.state === "error" && (
            <p className="error" role="alert">{engine(history.message)} <Button variant="ghost" onClick={() => void load()}>{t("lib.retry")}</Button></p>
          )}
          {history.state === "ok" && all.length === 0 && <p className="muted">{t(offline ? "lib.emptyOffline" : "lib.empty")}</p>}
          {all.length > 0 && shown.length === 0 && (
            <p className="muted">{t("lib.noMatch", { q: query.trim() })} <Button variant="ghost" onClick={() => setQuery("")}>{t("lib.clear")}</Button></p>
          )}
          {shown.length > 0 && (
            <ul className="lib-list">
              {shown.map((h) => {
                const thumbCover = coverByAlbum.get(h.collection_id);
                return (
                  <li key={h.collection_id}>
                    <Button variant="row" onClick={() => setOpen(h)}>
                      {thumbCover ? (
                        <img className="lib-album-thumb" src={convertFileSrc(thumbCover)} alt="" width={48} height={48} loading="lazy" />
                      ) : (
                        <span className="lib-album-thumb lib-song__cover--empty" aria-hidden="true"><Icon name="note" size={20} /></span>
                      )}
                      <span className="album-row__text">
                        <span className="album-row__title">{h.album}</span>
                        <span className="muted">{[h.artist, h.year].filter(Boolean).join(" · ")}</span>
                      </span>
                      <span className="badge badge--partial num">{h.downloaded_tracks}/{h.track_count ?? "?"}</span>
                      <span className="row-chevron" aria-hidden="true"><Icon name="chevronRight" size={18} /></span>
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}

      {mode === "songs" && (
        <>
          {songs.state === "loading" && <p className="muted">{t("lib.loadingSongs")}</p>}
          {songs.state === "error" && (
            <p className="error" role="alert">{engine(songs.message)} <Button variant="ghost" onClick={() => void load()}>{t("lib.retry")}</Button></p>
          )}
          {songs.state === "ok" && allSongs.length === 0 && <p className="muted">{t(offline ? "lib.emptyOffline" : "lib.empty")}</p>}
          {allSongs.length > 0 && shownSongs.length === 0 && (
            <p className="muted">{t("lib.noMatch", { q: query.trim() })} <Button variant="ghost" onClick={() => setQuery("")}>{t("lib.clear")}</Button></p>
          )}
          {shownSongs.length > 0 && (
            <div className="lib-groups">
              {groupByAlbum(shownSongs).map((g) => (
                <section key={`${g.first}-${g.songs[0].collection_id}`} className="lib-group" aria-label={g.songs[0].album}>
                  <header className="lib-group__head">
                    {g.songs[0].cover ? (
                      <img className="lib-group__cover" src={convertFileSrc(g.songs[0].cover)} alt="" width={44} height={44} loading="lazy" />
                    ) : (
                      <span className="lib-group__cover lib-song__cover--empty" aria-hidden="true"><Icon name="note" size={18} /></span>
                    )}
                    <span className="lib-group__text">
                      <span className="lib-group__album">{g.songs[0].album}{g.songs[0].year ? ` (${g.songs[0].year})` : ""}</span>
                      <span className="muted lib-group__artist">{g.songs[0].artist}</span>
                    </span>
                  </header>
                  <ol className="lib-tracks">
                    {g.songs.map((s, k) => {
                      const i = g.first + k;
                      const playingThis = player.current?.path === s.path;
                      const deletingThis = deletingPaths.has(s.path);
                      const busyAlbum = activeCollectionIds?.has(s.collection_id) ?? false;
                      const fav = plStore.isFavorite(s.path);
                      return (
                        <li key={s.path} className="lib-track lib-row" data-playing={playingThis || undefined} data-deleting={deletingThis || undefined}>
                          <Button variant="row" aria-current={playingThis || undefined} aria-label={t("lib.playTrack", { title: s.title })}
                            onClick={() => { player.playList(songsToItems(shownSongs), i); onPlayed(); }}>
                            <span className="track__no num">
                              {playingThis && player.playing
                                ? <span className="eq" role="img" aria-label={t("lib.playing")}><span /><span /><span /></span>
                                : s.track}
                            </span>
                            <span className="lib-row__artist">{s.artist}</span>
                            <span className="lib-track__title">{s.title}</span>
                            {s.has_lyrics && <span className="muted lib-track__tag">{t("lib.lyrics")}</span>}
                            <span className="num lib-row__time">{s.duration ? formatTime(s.duration) : ""}</span>
                          </Button>
                          <span className="lib-track__actions">
                            <IconButton icon={fav ? "heartFilled" : "heart"} pressed={fav}
                              label={t(fav ? "pl.unfavTrack" : "pl.favTrack", { title: s.title })}
                              onClick={() => plStore.toggleFavorite(s.path)} />
                            <IconButton icon="playlist" label={t("pl.addTrack", { title: s.title })}
                              onClick={() => setPickerTrack({ path: s.path, title: s.title })} />
                            <IconButton icon="playNext" label={t("lib.playNextTrack", { title: s.title })} onClick={() => playNext(songsToItems([s]))} />
                            <IconButton icon="plus" label={t("lib.addTrack", { title: s.title })} onClick={() => addToQueue(songsToItems([s]))} />
                            <IconButton icon="trash" label={t("lib.deleteTrack", { title: s.title })} disabled={busyAlbum || deletingThis}
                              onClick={() => setConfirmDelete({ kind: "track", path: s.path, title: s.title, collectionId: s.collection_id })} />
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                </section>
              ))}
            </div>
          )}
        </>
      )}

      {mode === "favorites" && (
        <>
          {favoriteSongs.length === 0 ? (
            <p className="muted">{t("pl.emptyFavorites")}</p>
          ) : (
            <ol className="lib-tracks">
              {favoriteSongs.map((s, idx) => renderFlatSongRow(s, favoriteSongs, idx))}
            </ol>
          )}
        </>
      )}

      {mode === "playlists" && (
        activePlaylist ? (
          <div className="lib-album">
            <div className="lib-album__bar">
              <Button variant="ghost" onClick={() => setOpenPlaylistId(null)}>
                <Icon name="chevronLeft" size={18} />
                <span>{t("pl.allPlaylists")}</span>
              </Button>
            </div>
            <div className="detail__head detail__head--lib">
              <span className="cover-empty" aria-hidden="true"><Icon name="playlist" size={36} /></span>
              <div className="detail__head-text">
                <p className="eyebrow">{t("lib.songCount", { n: activePlaylistSongs.length })}</p>
                <h2>{activePlaylist.name}</h2>
              </div>
              <div className="lib-album__actions">
                <Button variant="primary" disabled={activePlaylistSongs.length === 0} onClick={playAll}>
                  <Icon name="play" size={18} /> {t("lib.playAll")}
                </Button>
                <Button disabled={activePlaylistSongs.length === 0} onClick={shuffleAll}>
                  <Icon name="shuffle" size={18} /> {t("lib.shuffleAll")}
                </Button>
                <Button variant="ghost" onClick={() => setDeletePlaylistTarget(activePlaylist)}>
                  <Icon name="trash" size={18} /> {t("pl.deleteConfirm")}
                </Button>
              </div>
            </div>
            {activePlaylistSongs.length === 0 ? (
              <p className="muted pad">{t("pl.emptyTracks")}</p>
            ) : (
              <ol className="lib-tracks">
                {activePlaylistSongs.map((s, idx) => renderFlatSongRow(s, activePlaylistSongs, idx, activePlaylist.id))}
              </ol>
            )}
          </div>
        ) : (
          <div className="pl-section">
            <form className="pl-picker__create" onSubmit={handleCreatePlaylist}>
              <TextField
                label={t("pl.newNameLabel")}
                hideLabel
                placeholder={t("pl.newPlaceholder")}
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.currentTarget.value)}
                maxLength={80}
              />
              <Button type="submit" variant="primary" disabled={!newPlaylistName.trim()}>{t("pl.create")}</Button>
            </form>
            {plStore.playlists.length === 0 ? (
              <p className="muted">{t("pl.emptyList")}</p>
            ) : (
              <ul className="lib-list">
                {plStore.playlists.map((pl) => {
                  const count = pl.paths.filter((p) => songByNormPath.has(p)).length;
                  return (
                    <li key={pl.id} className="lib-track">
                      <Button variant="row" onClick={() => setOpenPlaylistId(pl.id)}>
                        <span className="lib-album-thumb lib-song__cover--empty" aria-hidden="true"><Icon name="playlist" size={20} /></span>
                        <span className="album-row__text">
                          <span className="album-row__title">{pl.name}</span>
                          <span className="muted num">{t("lib.songCount", { n: count })}</span>
                        </span>
                        <span className="row-chevron" aria-hidden="true"><Icon name="chevronRight" size={18} /></span>
                      </Button>
                      <span className="lib-track__actions">
                        <IconButton icon="trash" label={t("pl.deleteNamed", { name: pl.name })}
                          onClick={() => setDeletePlaylistTarget(pl)} />
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )
      )}

      {deleteDialog}
    </main>
  );
}
