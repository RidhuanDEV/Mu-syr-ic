// Pure run-length grouping for upcoming queue items so play order stays truthful under shuffle.
import type { PlayItem, QueueState } from "./queue";

export type UpcomingRow = {
  /** Index inside `state.queue`, passed to `playAt` / `remove`. */
  queueIndex: number;
  /** 1-based playback position inside "up next" (`1` = plays next). */
  position: number;
  /** 0-based offset inside "up next" (`0` = plays next), used for Undo restore. */
  offset: number;
  item: PlayItem;
};

export type UpcomingAlbumGroup = {
  key: string;
  album: string;
  artist: string;
  items: UpcomingRow[];
};

const normKey = (s: string): string => s.trim().toLowerCase();

/**
 * Groups upcoming tracks by consecutive `(album, artist)` runs without reordering playback.
 * Interleaved albums (e.g. A -> B -> A under shuffle) produce separate groups, and identical
 * album titles from different artists are never merged.
 */
export function groupUpcomingByAlbum(
  queue: readonly PlayItem[],
  upcomingIndexes: readonly number[],
): UpcomingAlbumGroup[] {
  const groups: UpcomingAlbumGroup[] = [];
  let prevAlbum = "";
  let prevArtist = "";
  let offset = 0;

  for (const queueIndex of upcomingIndexes) {
    const item = queue[queueIndex];
    if (!item) continue;

    const albumKey = normKey(item.album);
    const artistKey = normKey(item.artist);
    const row: UpcomingRow = {
      queueIndex,
      position: offset + 1,
      offset,
      item,
    };
    offset += 1;

    const last = groups[groups.length - 1];
    if (last && albumKey === prevAlbum && artistKey === prevArtist) {
      last.items.push(row);
    } else {
      prevAlbum = albumKey;
      prevArtist = artistKey;
      groups.push({
        key: `${groups.length}:${albumKey}\0${artistKey}`,
        album: item.album,
        artist: item.artist,
        items: [row],
      });
    }
  }

  return groups;
}

export function groupQueueUpcoming(state: QueueState): UpcomingAlbumGroup[] {
  return groupUpcomingByAlbum(state.queue, state.order.slice(state.pos + 1));
}
