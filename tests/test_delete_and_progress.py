import tempfile
import time
import unittest
from pathlib import Path

from musyric import config, db, itunes_client, service, youtube_client


class DeleteAndProgressTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.data_dir = root / "data"
        self.music_dir = root / "music"
        self.outside_dir = root / "outside"
        self.data_dir.mkdir()
        self.music_dir.mkdir()
        self.outside_dir.mkdir()
        self._ctx = config.user_folders(self.data_dir, self.music_dir)
        self._ctx.__enter__()
        db.init_db()

    def tearDown(self) -> None:
        self._ctx.__exit__(None, None, None)
        self._tmp.cleanup()

    def _seed_album(self, cid: int = 101, artist: str = "Radiohead", album: str = "In Rainbows"):
        album_dir = self.music_dir / artist / album
        album_dir.mkdir(parents=True, exist_ok=True)
        cover = album_dir / "cover.jpg"
        cover.write_bytes(b"cover-bytes")
        t1 = album_dir / "01 - 15 Step.m4a"
        t1.write_bytes(b"audio-1" * 100)
        lrc1 = album_dir / "01 - 15 Step.lrc"
        lrc1.write_text("[00:01.00]how come I end up", encoding="utf-8")
        t2 = album_dir / "02 - Bodysnatchers.m4a"
        t2.write_bytes(b"audio-2" * 100)
        db.record_download(cid, artist, album, 2, "2007", album_dir, 1, "15 Step", t1, 1, 237.0)
        db.record_download(cid, artist, album, 2, "2007", album_dir, 2, "Bodysnatchers", t2, 1, 242.0)
        return album_dir, cover, t1, lrc1, t2

    def test_delete_single_track_keeps_album_until_last_track(self) -> None:
        album_dir, cover, t1, lrc1, t2 = self._seed_album()

        res1 = service.delete_track(str(t1))
        self.assertTrue(res1["deleted"])
        self.assertFalse(res1["album_removed"])
        self.assertGreater(res1["freed_bytes"], 0)
        self.assertFalse(t1.exists())
        self.assertFalse(lrc1.exists())
        self.assertTrue(t2.exists())
        self.assertTrue(cover.exists())
        self.assertEqual(len(db.get_album_tracks(101)), 1)

        res2 = service.delete_track(str(t2))
        self.assertTrue(res2["deleted"])
        self.assertTrue(res2["album_removed"])
        self.assertFalse(t2.exists())
        self.assertFalse(cover.exists())
        self.assertFalse(album_dir.exists())
        self.assertTrue(self.music_dir.exists())
        self.assertEqual(len(db.get_album_tracks(101)), 0)

    def test_delete_track_rejects_outside_music_dir_and_non_m4a(self) -> None:
        _, cover, _, _, _ = self._seed_album()
        outside = self.outside_dir / "evil.m4a"
        outside.write_bytes(b"outside")

        with self.assertRaises(ValueError):
            service.delete_track(str(outside))
        self.assertTrue(outside.exists())

        with self.assertRaises(ValueError):
            service.delete_track(str(cover))
        self.assertTrue(cover.exists())

    def test_delete_album_removes_all_files_and_records(self) -> None:
        album_dir, cover, t1, lrc1, t2 = self._seed_album(cid=202)
        res = service.delete_album(202)
        self.assertEqual(res["deleted_tracks"], 2)
        self.assertTrue(res["album_removed"])
        self.assertGreater(res["freed_bytes"], 0)
        self.assertFalse(t1.exists())
        self.assertFalse(lrc1.exists())
        self.assertFalse(t2.exists())
        self.assertFalse(cover.exists())
        self.assertFalse(album_dir.exists())
        self.assertTrue(self.music_dir.exists())

    def test_progress_hook_handles_known_unknown_and_finished(self) -> None:
        emitted = []
        hook = youtube_client._build_progress_hook(emitted.append, min_interval_s=0.05)

        # Known total bytes
        hook({"status": "downloading", "downloaded_bytes": 512_000, "total_bytes": 1_024_000, "speed": 256_000.0, "eta": 2.0})
        self.assertEqual(len(emitted), 1)
        self.assertEqual(emitted[0]["percent"], 50.0)
        self.assertEqual(emitted[0]["speed_bps"], 256_000.0)

        # Unknown total bytes (HLS / fragmented stream) must emit None percent (never crash or NaN)
        time.sleep(0.06)
        hook({"status": "downloading", "downloaded_bytes": 700_000, "total_bytes": None, "speed": 100_000.0, "eta": None})
        self.assertEqual(len(emitted), 2)
        self.assertIsNone(emitted[1]["percent"])

        # Finished always emits 100% regardless of throttle window
        hook({"status": "finished", "downloaded_bytes": 1_024_000, "total_bytes": 1_024_000})
        self.assertEqual(emitted[-1]["percent"], 100.0)
        self.assertEqual(emitted[-1]["eta_seconds"], 0.0)

    def test_progress_hook_swallows_listener_errors(self) -> None:
        def broken(_payload):
            raise RuntimeError("ui listener disconnected")

        hook = youtube_client._build_progress_hook(broken, min_interval_s=0.0)
        hook({"status": "downloading", "downloaded_bytes": 100, "total_bytes": 200, "speed": 50.0, "eta": 2.0})

    def test_search_songs_and_albums_with_provided_itunes_answers(self) -> None:
        song_key = "search?country=ID&entity=song&limit=25&term=Creep"
        album_key = "search?attribute=albumTerm&country=ID&entity=album&limit=25&term=Pablo+Honey"
        answers = {
            song_key: {
                "status": 200,
                "body": {
                    "resultCount": 1,
                    "results": [
                        {
                            "wrapperType": "track",
                            "kind": "song",
                            "collectionId": 999,
                            "artistName": "Radiohead",
                            "collectionName": "Pablo Honey",
                            "trackName": "Creep",
                            "trackNumber": 2,
                            "discNumber": 1,
                            "trackCount": 12,
                            "trackTimeMillis": 238000,
                            "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg",
                            "releaseDate": "1993-02-22T08:00:00Z",
                            "previewUrl": "https://audio-ssl.itunes.apple.com/creep.m4a",
                        }
                    ],
                },
            },
            album_key: {
                "status": 200,
                "body": {
                    "resultCount": 1,
                    "results": [
                        {
                            "wrapperType": "collection",
                            "collectionId": 999,
                            "artistName": "Radiohead",
                            "collectionName": "Pablo Honey",
                            "trackCount": 12,
                            "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg",
                            "releaseDate": "1993-02-22T08:00:00Z",
                        }
                    ],
                },
            },
        }
        with itunes_client.provided_responses(answers):
            songs = service.list_songs_by_query("Creep")
            albums = service.list_albums_by_title("Pablo Honey")

        self.assertEqual(len(songs), 1)
        self.assertEqual(songs[0]["title"], "Creep")
        self.assertEqual(songs[0]["collection_id"], 999)
        self.assertFalse(songs[0]["downloaded"])
        self.assertEqual(len(albums), 1)
        self.assertEqual(albums[0]["album"], "Pablo Honey")


if __name__ == "__main__":
    unittest.main()
