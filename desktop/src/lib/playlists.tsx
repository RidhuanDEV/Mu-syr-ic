import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { isObject } from "./types";

export type LocalPlaylist = {
  id: string;
  name: string;
  paths: string[];
  createdAt: number;
};

type StoredState = {
  favorites: string[];
  playlists: LocalPlaylist[];
};

const STORAGE_KEY = "musyric.playlists.v1";

const normPath = (p: string): string => p.replace(/\\/g, "/");
const isStr = (v: unknown): v is string => typeof v === "string";

const isPlaylist = (v: unknown): v is LocalPlaylist =>
  isObject(v) &&
  isStr(v.id) &&
  v.id.length > 0 &&
  isStr(v.name) &&
  v.name.trim().length > 0 &&
  Array.isArray(v.paths) &&
  v.paths.every(isStr) &&
  typeof v.createdAt === "number";

function readStored(): StoredState {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (!isObject(parsed)) return { favorites: [], playlists: [] };
    const favorites = Array.isArray(parsed.favorites) ? parsed.favorites.filter(isStr).map(normPath) : [];
    const playlists = Array.isArray(parsed.playlists)
      ? parsed.playlists.filter(isPlaylist).map((pl) => ({ ...pl, paths: pl.paths.map(normPath) }))
      : [];
    return { favorites, playlists };
  } catch {
    return { favorites: [], playlists: [] };
  }
}

function writeStored(state: StoredState): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
}

export type PlaylistApi = {
  favorites: ReadonlySet<string>;
  playlists: readonly LocalPlaylist[];
  isFavorite: (path: string) => boolean;
  toggleFavorite: (path: string) => boolean;
  hasPlaylistName: (name: string) => boolean;
  createPlaylist: (name: string, initialPath?: string) => LocalPlaylist | null;
  deletePlaylist: (id: string) => void;
  toggleTrackInPlaylist: (playlistId: string, path: string) => boolean;
  removeTrackFromPlaylist: (playlistId: string, path: string) => void;
  prunePaths: (paths: readonly string[]) => void;
};

const PlaylistContext = createContext<PlaylistApi | null>(null);

export function PlaylistProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<StoredState>(readStored);

  const update = useCallback((fn: (prev: StoredState) => StoredState) => {
    setState((prev) => {
      const next = fn(prev);
      writeStored(next);
      return next;
    });
  }, []);

  const favorites = useMemo(() => new Set(state.favorites), [state.favorites]);

  const isFavorite = useCallback((path: string) => favorites.has(normPath(path)), [favorites]);

  const toggleFavorite = useCallback((path: string): boolean => {
    const key = normPath(path);
    let added = false;
    update((prev) => {
      const exists = prev.favorites.includes(key);
      added = !exists;
      return {
        ...prev,
        favorites: exists ? prev.favorites.filter((p) => p !== key) : [key, ...prev.favorites],
      };
    });
    return added;
  }, [update]);

  const hasPlaylistName = useCallback((rawName: string): boolean => {
    const folded = rawName.trim().toLowerCase();
    if (!folded) return false;
    return state.playlists.some((p) => p.name.trim().toLowerCase() === folded);
  }, [state.playlists]);

  const createPlaylist = useCallback((rawName: string, initialPath?: string): LocalPlaylist | null => {
    const name = rawName.trim().slice(0, 80);
    if (!name) return null;
    const folded = name.toLowerCase();
    if (state.playlists.some((p) => p.name.trim().toLowerCase() === folded)) return null;
    const pl: LocalPlaylist = {
      id: `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      paths: initialPath ? [normPath(initialPath)] : [],
      createdAt: Date.now(),
    };
    update((prev) => ({ ...prev, playlists: [pl, ...prev.playlists] }));
    return pl;
  }, [state.playlists, update]);

  const deletePlaylist = useCallback((id: string) => {
    update((prev) => ({ ...prev, playlists: prev.playlists.filter((p) => p.id !== id) }));
  }, [update]);

  const toggleTrackInPlaylist = useCallback((playlistId: string, path: string): boolean => {
    const key = normPath(path);
    let added = false;
    update((prev) => ({
      ...prev,
      playlists: prev.playlists.map((pl) => {
        if (pl.id !== playlistId) return pl;
        const exists = pl.paths.includes(key);
        added = !exists;
        return { ...pl, paths: exists ? pl.paths.filter((p) => p !== key) : [...pl.paths, key] };
      }),
    }));
    return added;
  }, [update]);

  const removeTrackFromPlaylist = useCallback((playlistId: string, path: string) => {
    const key = normPath(path);
    update((prev) => ({
      ...prev,
      playlists: prev.playlists.map((pl) =>
        pl.id === playlistId ? { ...pl, paths: pl.paths.filter((p) => p !== key) } : pl),
    }));
  }, [update]);

  const prunePaths = useCallback((paths: readonly string[]) => {
    if (paths.length === 0) return;
    const removed = new Set(paths.map(normPath));
    update((prev) => ({
      favorites: prev.favorites.filter((p) => !removed.has(p)),
      playlists: prev.playlists.map((pl) => ({ ...pl, paths: pl.paths.filter((p) => !removed.has(p)) })),
    }));
  }, [update]);

  const value = useMemo<PlaylistApi>(() => ({
    favorites,
    playlists: state.playlists,
    isFavorite,
    toggleFavorite,
    hasPlaylistName,
    createPlaylist,
    deletePlaylist,
    toggleTrackInPlaylist,
    removeTrackFromPlaylist,
    prunePaths,
  }), [
    favorites, state.playlists, isFavorite, toggleFavorite,
    hasPlaylistName, createPlaylist, deletePlaylist, toggleTrackInPlaylist, removeTrackFromPlaylist, prunePaths,
  ]);

  return <PlaylistContext.Provider value={value}>{children}</PlaylistContext.Provider>;
}

export function usePlaylists(): PlaylistApi {
  const ctx = useContext(PlaylistContext);
  if (!ctx) throw new Error("usePlaylists must be used inside <PlaylistProvider>");
  return ctx;
}
