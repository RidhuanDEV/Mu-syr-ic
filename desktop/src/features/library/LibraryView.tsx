import { useCallback, useEffect, useMemo, useState, type FormEvent, type MouseEvent } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { ActionMenu, type ActionMenuAnchor, type ActionMenuItem } from "../../components/ui/ActionMenu";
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
  isDeleteResult, isLibrarySnapshot, isLibraryTrack, listOf,
  type HistoryEntry, type LibrarySong, type LibraryTrack,
} from "../../lib/types";
import { usePlayer } from "../player/PlayerProvider";
import type { PlayItem } from "../player/queue";
import { useQueueActions } from "../player/useQueueActions";
import { PlaylistPickerDialog } from "./PlaylistPickerDialog";

type LibraryMode = "albums" | "songs" | "favorites" | "playlists";
type DeleteScope = "everywhere" | "device";

let uidCounter = 0;
const normPath = (p: string): string => p.replace(/\\/g, "/");
const toItems = (album: { album: string; artist: string }, tracks: readonly LibraryTrack[]): PlayItem[] =>
  tracks.map((t) => ({ ...t, uid: `${t.path}#${uidCounter++}`, album: album.album, artist: album.artist }));
const songsToItems = (songs: readonly LibrarySong[]): PlayItem[] =>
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

type DeleteRequest =
  | { kind: "track"; song: LibraryTrack; artist: string; album: string; collectionId: number }
  | { kind: "album"; collectionId: number; album: string; artist: string; paths: string[]; songCount: number; fileCount: number; sizeBytes: number };

type AlbumChangeInfo = {
  collectionId?: number;
  deletedCount?: number;
  deletedAlbum?: boolean;
};

type MenuState = {
  targetKey: string;
  anchor: ActionMenuAnchor;
  ariaLabel: string;
  items: ActionMenuItem[];
};

function AlbumTracks({
  album,
  refreshKey,
  deleteDisabled,
  deleteReason,
  openMenuKey,
  onBack,
  onPlayed,
  onToggleTrackMenu,
  onContextTrackMenu,
  onRequestDeleteAlbum,
}: {
  album: HistoryEntry;
  refreshKey: number;
  deleteDisabled: boolean;
  deleteReason?: string;
  openMenuKey: string | null;
  onBack: () => void;
  onPlayed: () => void;
  onToggleTrackMenu: (e: MouseEvent<HTMLButtonElement>, targetKey: string, song: LibraryTrack) => void;
  onContextTrackMenu: (e: MouseEvent<HTMLElement>, targetKey: string, song: LibraryTrack) => void;
  onRequestDeleteAlbum: (tracks: LibraryTrack[]) => void;
}) {
  const { t, engine } = useI18n();
  const player = usePlayer();
  const notify = useToast();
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
          <span className="lib-album__delete">
            <Button variant="danger" disabled={list.length === 0 || deleteDisabled} title={deleteReason}
              onClick={() => onRequestDeleteAlbum(list)}>
              <Icon name="trash" size={18} /> {t("lib.deleteAlbum")}
            </Button>
          </span>
        </div>
      </div>
      {tracks.state === "loading" && <p className="muted pad">{t("lib.loadingSongs")}</p>}
      {tracks.state === "error" && <p className="error pad" role="alert">{engine(tracks.message)}</p>}
      {tracks.state === "ok" && list.length === 0 && <p className="muted pad">{t("lib.noFiles")}</p>}
      {list.length > 0 && (
        <ol className="lib-tracks">
          {list.map((x, i) => {
            const playingThis = player.current?.path === x.path;
            const targetKey = `detail-track:${x.path}`;
            const menuOpen = openMenuKey === targetKey;
            const number = multiDisc ? `${x.disc}-${String(x.track).padStart(2, "0")}` : String(x.track).padStart(2, "0");
            return (
              <li
                key={x.path}
                className="lib-track"
                data-playing={playingThis || undefined}
                data-menu-open={menuOpen || undefined}
                onContextMenu={(e) => onContextTrackMenu(e, targetKey, x)}
              >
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
                  <IconButton
                    icon="moreVertical"
                    label={t("lib.moreTrack", { title: x.title })}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    onClick={(e) => onToggleTrackMenu(e, targetKey, x)}
                  />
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
  refreshKey,
  onPlayed,
  onLibraryChanged,
  onStorageMeasured,
  activeAlbumIds,
  backRef,
  offline = false,
}: {
  refreshKey: number;
  onPlayed: () => void;
  onLibraryChanged?: (info?: AlbumChangeInfo) => void;
  onStorageMeasured?: (usage: { bytes: number; songs: number }) => void;
  activeAlbumIds?: ReadonlySet<number>;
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
    setMenu(null);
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
  const [playlistNameError, setPlaylistNameError] = useState<string | null>(null);
  const [deletePlaylistTarget, setDeletePlaylistTarget] = useState<LocalPlaylist | null>(null);
  const [pickerTrack, setPickerTrack] = useState<{ path: string; title: string } | null>(null);
  const [query, setQuery] = useState("");
  const [localRefresh, setLocalRefresh] = useState(0);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<DeleteRequest | null>(null);
  const [deletingScope, setDeletingScope] = useState<DeleteScope | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  if (backRef) {
    backRef.current = () => {
      if (menu) {
        setMenu(null);
        return true;
      }
      if (pickerTrack) {
        setPickerTrack(null);
        return true;
      }
      if (deletePlaylistTarget) {
        setDeletePlaylistTarget(null);
        return true;
      }
      if (pendingDelete) {
        if (deletingScope === null) setPendingDelete(null);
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
  const songsByAlbum = useMemo(() => {
    const map = new Map<number, LibrarySong[]>();
    for (const s of allSongs) {
      const list = map.get(s.collection_id);
      if (list) list.push(s);
      else map.set(s.collection_id, [s]);
    }
    return map;
  }, [allSongs]);
  const albumEntryById = useMemo(() => {
    const map = new Map<number, HistoryEntry>();
    for (const entry of all) map.set(entry.collection_id, entry);
    return map;
  }, [all]);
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

  const showFolder = useCallback(
    (folder: string) => void revealItemInDir(folder).catch(() => notify({ message: t("toast.folderFailed"), tone: "error", key: "folder" })),
    [notify, t],
  );

  const openAlbumDelete = useCallback((collectionId: number, albumName: string, artist: string, tracks: readonly LibraryTrack[]) => {
    const fullAlbumSongs = songsByAlbum.get(collectionId) ?? [];
    const source = fullAlbumSongs.length >= tracks.length ? fullAlbumSongs : tracks;
    const sizeBytes = source.reduce((sum, item) => sum + (item.size_bytes ?? 0), 0);
    const hasCover = source.some((item) => item.cover !== null);
    const fileCount = source.reduce((sum, item) => sum + 1 + (item.has_lyrics ? 1 : 0), 0) + (hasCover ? 1 : 0);
    setDeleteError(null);
    setPendingDelete({
      kind: "album",
      collectionId,
      album: albumName,
      artist,
      paths: source.map((item) => item.path),
      songCount: source.length,
      fileCount,
      sizeBytes,
    });
  }, [songsByAlbum]);

  const deleteBlocked = (albumBusy: boolean): boolean => (!SERVER_MODE && offline) || albumBusy;
  const deleteBlockReason = (albumBusy: boolean): string | undefined =>
    !SERVER_MODE && offline
      ? t("lib.deleteDisabledOffline")
      : albumBusy
        ? t("lib.deleteDisabledBusy")
        : undefined;

  const buildTrackItems = (
    song: LibraryTrack,
    artist: string,
    albumName: string,
    collectionId: number,
    albumBusy: boolean,
    playlistId?: string,
  ): ActionMenuItem[] => {
    const disabled = deleteBlocked(albumBusy);
    const disabledReason = deleteBlockReason(albumBusy);
    const playItem = toItems({ album: albumName, artist }, [song]);
    const fav = plStore.isFavorite(song.path);
    const items: ActionMenuItem[] = [
      { id: "playNext", label: t("lib.menuPlayNext"), icon: "playNext", onSelect: () => playNext(playItem) },
      { id: "addQueue", label: t("lib.menuAddQueue"), icon: "plus", onSelect: () => addToQueue(playItem) },
      {
        id: "favorite",
        label: t(fav ? "pl.unfavTrack" : "pl.favTrack", { title: song.title }),
        icon: fav ? "heartFilled" : "heart",
        onSelect: () => plStore.toggleFavorite(song.path),
      },
      {
        id: "playlist",
        label: t("pl.addTrack", { title: song.title }),
        icon: "playlist",
        onSelect: () => setPickerTrack({ path: song.path, title: song.title }),
      },
    ];
    if (playlistId) {
      items.push({
        id: "removeFromPlaylist",
        label: t("pl.removeTrack", { title: song.title }),
        icon: "close",
        separatorBefore: true,
        onSelect: () => plStore.removeTrackFromPlaylist(playlistId, song.path),
      });
    } else {
      items.push({
        id: "delete",
        label: t("lib.menuDeleteTrack"),
        icon: "trash",
        tone: "danger",
        disabled,
        title: disabledReason,
        separatorBefore: true,
        onSelect: () => {
          setDeleteError(null);
          setPendingDelete({ kind: "track", song, artist, album: albumName, collectionId });
        },
      });
    }
    return items;
  };

  const buildAlbumItems = (
    collectionId: number,
    albumName: string,
    artist: string,
    albumTracks: readonly LibraryTrack[],
    folderPath: string | null | undefined,
    albumBusy: boolean,
  ): ActionMenuItem[] => {
    const disabled = albumTracks.length === 0 || deleteBlocked(albumBusy);
    const disabledReason = deleteBlockReason(albumBusy);
    const items = toItems({ album: albumName, artist }, albumTracks);
    const entries: ActionMenuItem[] = [
      {
        id: "playAlbum",
        label: t("lib.menuPlayAlbum"),
        icon: "play",
        disabled: items.length === 0,
        onSelect: () => { player.playList(items, 0); onPlayed(); },
      },
      {
        id: "playNext",
        label: t("lib.menuPlayNext"),
        icon: "playNext",
        disabled: items.length === 0,
        onSelect: () => playNext(items),
      },
      {
        id: "addQueue",
        label: t("lib.menuAddQueue"),
        icon: "plus",
        disabled: items.length === 0,
        onSelect: () => addToQueue(items),
      },
    ];
    if (folderPath) {
      entries.push({
        id: "showFolder",
        label: t("lib.menuShowFolder"),
        icon: "folder",
        onSelect: () => showFolder(folderPath),
      });
    }
    entries.push({
      id: "deleteAlbum",
      label: t("lib.menuDeleteAlbum"),
      icon: "trash",
      tone: "danger",
      disabled,
      title: disabledReason,
      separatorBefore: true,
      onSelect: () => openAlbumDelete(collectionId, albumName, artist, albumTracks),
    });
    return entries;
  };

  const toggleButtonMenu = (e: MouseEvent<HTMLButtonElement>, targetKey: string, ariaLabel: string, items: ActionMenuItem[]) => {
    e.stopPropagation();
    if (menu?.targetKey === targetKey) {
      setMenu(null);
      return;
    }
    setMenu({
      targetKey,
      anchor: { kind: "element", rect: e.currentTarget.getBoundingClientRect(), el: e.currentTarget },
      ariaLabel,
      items,
    });
  };

  const openContextMenu = (e: MouseEvent<HTMLElement>, targetKey: string, ariaLabel: string, items: ActionMenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({
      targetKey,
      anchor: { kind: "point", x: e.clientX, y: e.clientY },
      ariaLabel,
      items,
    });
  };

  const executeDelete = useCallback(async (req: DeleteRequest, scope: DeleteScope) => {
    if (deletingScope !== null) return;
    const targetPaths = req.kind === "track" ? [req.song.path] : req.paths;
    setDeletingScope(scope);
    setDeleteError(null);
    const lockState = await player.releaseForDelete(targetPaths);
    try {
      const res = req.kind === "track"
        ? await request("delete_track", { path: req.song.path, collection_id: req.collectionId, scope }, isDeleteResult)
        : await request("delete_album", { collection_id: req.collectionId, scope }, isDeleteResult);
      const removed = res.deleted_paths.length > 0 ? res.deleted_paths : targetPaths;
      player.commitDeletedPaths(removed);
      plStore.prunePaths(removed);
      setPendingDelete(null);
      if (res.deleted_album && open?.collection_id === req.collectionId) {
        setOpen(null);
      }
      setLocalRefresh((n) => n + 1);
      await load();
      onLibraryChanged?.({
        collectionId: res.collection_id,
        deletedCount: removed.length,
        deletedAlbum: res.deleted_album,
      });
      if (req.kind === "track") {
        const freed = formatBytes(res.freed_bytes || (req.song.size_bytes ?? 0));
        notify({
          message: scope === "device" && SERVER_MODE
            ? t("lib.deletedTrackDevice", { title: req.song.title, size: freed })
            : t("lib.deleteTrackDone", { title: req.song.title, size: freed }),
          tone: "info",
          key: "delete",
        });
      } else {
        const freed = formatBytes(res.freed_bytes || req.sizeBytes);
        notify({
          message: scope === "device" && SERVER_MODE
            ? t("lib.deletedAlbumDevice", { album: req.album, n: req.songCount, size: freed })
            : t("lib.deleteAlbumDone", { album: req.album, n: req.songCount, size: freed }),
          tone: "info",
          key: "delete",
        });
      }
    } catch (err) {
      player.restoreAfterDeleteFailed(lockState);
      setDeleteError(engine(errorText(err)));
    } finally {
      setDeletingScope(null);
    }
  }, [deletingScope, player, plStore, open, load, onLibraryChanged, notify, t, engine]);

  const deleteDialogActions: DialogAction[] = useMemo(() => {
    if (!pendingDelete) return [];
    const showDualScope = SERVER_MODE && !offline;
    if (showDualScope) {
      return [
        {
          label: t("lib.deleteDeviceOnly"),
          variant: "secondary",
          busy: deletingScope === "device",
          onClick: () => void executeDelete(pendingDelete, "device"),
        },
        {
          label: t("lib.deleteEverywhere"),
          variant: "danger",
          busy: deletingScope === "everywhere",
          onClick: () => void executeDelete(pendingDelete, "everywhere"),
        },
      ];
    }
    const scope: DeleteScope = SERVER_MODE ? "device" : "everywhere";
    return [
      {
        label: t("lib.confirmDeleteAction"),
        variant: "danger",
        busy: deletingScope !== null,
        onClick: () => void executeDelete(pendingDelete, scope),
      },
    ];
  }, [pendingDelete, offline, deletingScope, executeDelete, t]);

  const actionMenu = (
    <ActionMenu
      open={menu !== null}
      anchor={menu?.anchor ?? null}
      ariaLabel={menu?.ariaLabel ?? ""}
      items={menu?.items ?? []}
      onClose={() => setMenu(null)}
    />
  );

  const dialogs = (
    <>
      <ConfirmDialog
        open={pendingDelete !== null}
        title={pendingDelete ? t(pendingDelete.kind === "track" ? "lib.confirmDeleteTrackTitle" : "lib.confirmDeleteAlbumTitle") : ""}
        description={pendingDelete === null
          ? ""
          : pendingDelete.kind === "track"
            ? t("lib.confirmDeleteTrackBody", { title: pendingDelete.song.title, artist: pendingDelete.artist })
            : t("lib.confirmDeleteAlbumBody", { album: pendingDelete.album, artist: pendingDelete.artist })}
        detail={pendingDelete === null
          ? undefined
          : SERVER_MODE
            ? (offline ? t("lib.deleteOfflineHint") : t("lib.deleteScopeHint"))
            : pendingDelete.kind === "track"
              ? t("lib.confirmDeleteDetail", {
                n: pendingDelete.song.has_lyrics ? 2 : 1,
                size: formatBytes(pendingDelete.song.size_bytes ?? 0),
              })
              : t("lib.confirmDeleteDetail", {
                n: pendingDelete.fileCount,
                size: formatBytes(pendingDelete.sizeBytes),
              })}
        error={deleteError}
        cancelLabel={t("lib.confirmCancel")}
        actions={deleteDialogActions}
        busy={deletingScope !== null}
        onClose={() => { if (deletingScope === null) setPendingDelete(null); }}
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
    const trimmed = newPlaylistName.trim();
    if (!trimmed) return;
    if (plStore.hasPlaylistName(trimmed)) {
      setPlaylistNameError(t("pl.duplicateName", { name: trimmed }));
      return;
    }
    const created = plStore.createPlaylist(trimmed);
    if (created) {
      setNewPlaylistName("");
      setPlaylistNameError(null);
      notify({ message: t("pl.created", { name: created.name }), tone: "success", key: "playlist" });
    }
  }

  if (open) {
    const busy = activeAlbumIds?.has(open.collection_id) ?? false;
    return (
      <main className="library">
        <AlbumTracks
          album={open}
          refreshKey={refreshKey + localRefresh}
          deleteDisabled={deleteBlocked(busy)}
          deleteReason={deleteBlockReason(busy)}
          openMenuKey={menu?.targetKey ?? null}
          onBack={() => { setMenu(null); setOpen(null); }}
          onPlayed={onPlayed}
          onToggleTrackMenu={(e, key, song) =>
            toggleButtonMenu(e, key, t("lib.moreTrack", { title: song.title }), buildTrackItems(song, open.artist, open.album, open.collection_id, busy))}
          onContextTrackMenu={(e, key, song) =>
            openContextMenu(e, key, t("lib.moreTrack", { title: song.title }), buildTrackItems(song, open.artist, open.album, open.collection_id, busy))}
          onRequestDeleteAlbum={(tracks) => openAlbumDelete(open.collection_id, open.album, open.artist, tracks)}
        />
        {actionMenu}
        {dialogs}
      </main>
    );
  }

  const hasContent = all.length > 0 || allSongs.length > 0;
  const renderFlatSongRow = (s: LibrarySong, list: LibrarySong[], idx: number, playlistId?: string) => {
    const playingThis = player.current?.path === s.path;
    const busyAlbum = activeAlbumIds?.has(s.collection_id) ?? false;
    const targetKey = `${playlistId ?? "fav"}:${s.path}`;
    const menuOpen = menu?.targetKey === targetKey;
    const trackLabel = t("lib.moreTrack", { title: s.title });
    const getTrackItems = () => buildTrackItems(s, s.artist, s.album, s.collection_id, busyAlbum, playlistId);
    return (
      <li
        key={`${playlistId ?? "song"}-${s.path}`}
        className="lib-track lib-row"
        data-playing={playingThis || undefined}
        data-menu-open={menuOpen || undefined}
        onContextMenu={(e) => openContextMenu(e, targetKey, trackLabel, getTrackItems())}
      >
        <Button variant="row" aria-current={playingThis || undefined} aria-label={t("lib.playTrack", { title: s.title })}
          onClick={() => { setMenu(null); player.playList(songsToItems(list), idx); onPlayed(); }}>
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
          <IconButton
            icon="moreVertical"
            label={trackLabel}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(e) => toggleButtonMenu(e, targetKey, trackLabel, getTrackItems())}
          />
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
                const albumSongs = songsByAlbum.get(h.collection_id) ?? [];
                const albumBusy = activeAlbumIds?.has(h.collection_id) ?? false;
                const targetKey = `album:${h.collection_id}`;
                const menuOpen = menu?.targetKey === targetKey;
                const albumLabel = t("lib.moreAlbum", { album: h.album });
                const getItems = () => buildAlbumItems(h.collection_id, h.album, h.artist, albumSongs, h.folder_path, albumBusy);
                return (
                  <li
                    key={h.collection_id}
                    className="lib-album-row"
                    data-menu-open={menuOpen || undefined}
                    onContextMenu={(e) => openContextMenu(e, targetKey, albumLabel, getItems())}
                  >
                    <Button variant="row" onClick={() => { setMenu(null); setOpen(h); }}>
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
                    <span className="lib-track__actions">
                      <IconButton
                        icon="moreVertical"
                        label={albumLabel}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        onClick={(e) => toggleButtonMenu(e, targetKey, albumLabel, getItems())}
                      />
                    </span>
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
              {groupByAlbum(shownSongs).map((g) => {
                const head = g.songs[0];
                const groupBusy = activeAlbumIds?.has(head.collection_id) ?? false;
                const fullAlbumSongs = songsByAlbum.get(head.collection_id) ?? g.songs;
                const folderPath = albumEntryById.get(head.collection_id)?.folder_path;
                const groupKey = `group:${g.first}-${head.collection_id}`;
                const groupMenuOpen = menu?.targetKey === groupKey;
                const groupLabel = t("lib.moreAlbum", { album: head.album });
                const getGroupItems = () =>
                  buildAlbumItems(head.collection_id, head.album, head.artist, fullAlbumSongs, folderPath, groupBusy);
                return (
                  <section key={`${g.first}-${head.collection_id}`} className="lib-group" aria-label={head.album}>
                    <header
                      className="lib-group__head"
                      data-menu-open={groupMenuOpen || undefined}
                      onContextMenu={(e) => openContextMenu(e, groupKey, groupLabel, getGroupItems())}
                    >
                      {head.cover ? (
                        <img className="lib-group__cover" src={convertFileSrc(head.cover)} alt="" width={44} height={44} loading="lazy" />
                      ) : (
                        <span className="lib-group__cover lib-song__cover--empty" aria-hidden="true"><Icon name="note" size={18} /></span>
                      )}
                      <span className="lib-group__text">
                        <span className="lib-group__album">{head.album}{head.year ? ` (${head.year})` : ""}</span>
                        <span className="muted lib-group__artist">{head.artist}</span>
                      </span>
                      <span className="lib-track__actions">
                        <IconButton
                          icon="moreVertical"
                          label={groupLabel}
                          aria-haspopup="menu"
                          aria-expanded={groupMenuOpen}
                          onClick={(e) => toggleButtonMenu(e, groupKey, groupLabel, getGroupItems())}
                        />
                      </span>
                    </header>
                    <ol className="lib-tracks">
                      {g.songs.map((s, k) => {
                        const i = g.first + k;
                        const playingThis = player.current?.path === s.path;
                        const targetKey = `song:${s.path}`;
                        const menuOpen = menu?.targetKey === targetKey;
                        const trackLabel = t("lib.moreTrack", { title: s.title });
                        const getTrackItems = () => buildTrackItems(s, s.artist, s.album, s.collection_id, groupBusy);
                        return (
                          <li
                            key={s.path}
                            className="lib-track lib-row"
                            data-playing={playingThis || undefined}
                            data-menu-open={menuOpen || undefined}
                            onContextMenu={(e) => openContextMenu(e, targetKey, trackLabel, getTrackItems())}
                          >
                            <Button variant="row" aria-current={playingThis || undefined} aria-label={t("lib.playTrack", { title: s.title })}
                              onClick={() => { setMenu(null); player.playList(songsToItems(shownSongs), i); onPlayed(); }}>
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
                              <IconButton
                                icon="moreVertical"
                                label={trackLabel}
                                aria-haspopup="menu"
                                aria-expanded={menuOpen}
                                onClick={(e) => toggleButtonMenu(e, targetKey, trackLabel, getTrackItems())}
                              />
                            </span>
                          </li>
                        );
                      })}
                    </ol>
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}

      {mode === "favorites" && (
        <>
          {songs.state === "loading" && <p className="muted">{t("lib.loadingSongs")}</p>}
          {songs.state === "error" && (
            <div className="search-error">
              <p className="error" role="alert">{engine(songs.message)}</p>
              <Button variant="ghost" onClick={() => void load()}>{t("search.retry")}</Button>
            </div>
          )}
          {songs.state === "ok" && (
            favoriteSongs.length === 0 ? (
              <p className="muted">{t("pl.emptyFavorites")}</p>
            ) : (
              <ol className="lib-tracks">
                {favoriteSongs.map((s, idx) => renderFlatSongRow(s, favoriteSongs, idx))}
              </ol>
            )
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
                onChange={(e) => {
                  setNewPlaylistName(e.currentTarget.value);
                  if (playlistNameError) setPlaylistNameError(null);
                }}
                aria-invalid={playlistNameError ? true : undefined}
                aria-describedby={playlistNameError ? "pl-create-error" : undefined}
                maxLength={80}
              />
              <Button type="submit" variant="primary" disabled={!newPlaylistName.trim()}>{t("pl.create")}</Button>
            </form>
            {playlistNameError && <p id="pl-create-error" className="error pl-picker__error" role="alert">{playlistNameError}</p>}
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

      {actionMenu}
      {dialogs}
    </main>
  );
}
