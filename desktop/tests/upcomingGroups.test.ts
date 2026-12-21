import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlayItem, QueueState } from "../src/features/player/queue.ts";
import { groupQueueUpcoming, groupUpcomingByAlbum } from "../src/features/player/upcomingGroups.ts";

function makeItem(id: number, album: string, artist: string, title = `Song ${id}`, duration?: number | null): PlayItem {
  return {
    uid: `u-${id}`,
    disc: 1,
    track: id,
    title,
    path: `/${artist}/${album}/${id}.m4a`,
    cover: null,
    has_lyrics: false,
    album,
    artist,
    ...(duration !== undefined ? { duration } : {}),
  };
}

test("groups consecutive tracks from the same album and artist into one run", () => {
  const queue = [
    makeItem(1, "In Rainbows", "Radiohead", "15 Step", 237),
    makeItem(2, "In Rainbows", "Radiohead", "Bodysnatchers", 242),
    makeItem(3, "Kid A", "Radiohead", "Everything In Its Right Place", 251),
    makeItem(4, "Kid A", "Radiohead", "Kid A", 284),
  ];

  const groups = groupUpcomingByAlbum(queue, [0, 1, 2, 3]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].album, "In Rainbows");
  assert.equal(groups[0].artist, "Radiohead");
  assert.deepEqual(groups[0].items.map((r) => [r.queueIndex, r.position, r.offset]), [[0, 1, 0], [1, 2, 1]]);
  assert.equal(groups[1].album, "Kid A");
  assert.deepEqual(groups[1].items.map((r) => [r.queueIndex, r.position, r.offset]), [[2, 3, 2], [3, 4, 3]]);
});

test("keeps interleaved albums separate (A -> B -> A under shuffle) in exact play order", () => {
  const queue = [
    makeItem(1, "Album A", "Artist A"),
    makeItem(2, "Album B", "Artist B"),
    makeItem(3, "Album A", "Artist A"),
    makeItem(4, "Album A", "Artist A"),
  ];

  const groups = groupUpcomingByAlbum(queue, [0, 1, 2, 3]);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.map((g) => g.album), ["Album A", "Album B", "Album A"]);
  assert.equal(new Set(groups.map((g) => g.key)).size, 3);
  assert.deepEqual(groups[0].items.map((r) => r.position), [1]);
  assert.deepEqual(groups[1].items.map((r) => r.position), [2]);
  assert.deepEqual(groups[2].items.map((r) => r.position), [3, 4]);
});

test("splits identical album titles when artists differ", () => {
  const queue = [
    makeItem(1, "Greatest Hits", "Queen"),
    makeItem(2, "Greatest Hits", "Bon Jovi"),
    makeItem(3, "Greatest Hits", "bon jovi"),
  ];

  const groups = groupUpcomingByAlbum(queue, [0, 1, 2]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].artist, "Queen");
  assert.equal(groups[0].items.length, 1);
  assert.equal(groups[1].artist, "Bon Jovi");
  assert.equal(groups[1].items.length, 2);
  assert.deepEqual(groups[1].items.map((r) => r.position), [2, 3]);
});

test("handles empty queue, empty upcoming, and out-of-range queue indexes", () => {
  assert.deepEqual(groupUpcomingByAlbum([], []), []);
  const queue = [makeItem(1, "Solo", "Artist")];
  assert.deepEqual(groupUpcomingByAlbum(queue, []), []);
  const groups = groupUpcomingByAlbum(queue, [99, -1, 0, 5]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].items.map((r) => [r.queueIndex, r.position, r.offset]), [[0, 1, 0]]);
});

test("groupQueueUpcoming respects current pos and shuffled order", () => {
  const state: QueueState = {
    queue: [
      makeItem(0, "Alpha", "Artist 1"),
      makeItem(1, "Alpha", "Artist 1"),
      makeItem(2, "Beta", "Artist 2"),
      makeItem(3, "Alpha", "Artist 1"),
    ],
    order: [2, 0, 2, 3, 1],
    pos: 1,
    loop: "off",
    shuffle: true,
    wantPlay: true,
    loadToken: 1,
  };

  const groups = groupQueueUpcoming(state);
  assert.deepEqual(groups.map((g) => g.album), ["Beta", "Alpha"]);
  assert.deepEqual(groups[0].items.map((r) => [r.queueIndex, r.position]), [[2, 1]]);
  assert.deepEqual(groups[1].items.map((r) => [r.queueIndex, r.position]), [[3, 2], [1, 3]]);
});
