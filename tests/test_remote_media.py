import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from musyric import config, db, service


class RemoteMediaTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.data_dir = self.root / "engine"
        self.music_dir = self.root / "music"
        self.data_dir.mkdir(parents=True)
        self.music_dir.mkdir(parents=True)
        self.env = mock.patch.dict(os.environ, {"MUSYRIC_REMOTE_MEDIA": "1"})
        self.env.start()
        self.folders = config.user_folders(self.data_dir, self.music_dir)
        self.folders.__enter__()
        db.init_db()

    def tearDown(self) -> None:
        self.folders.__exit__(None, None, None)
        self.env.stop()
        self.tmp.cleanup()

    def _seed_remote_track(self) -> Path:
        album_dir = self.music_dir / "Coldplay" / "Parachutes"
        track_path = album_dir / "01 - Yellow.m4a"
        db.record_download(
            collection_id=12345,
            artist="Coldplay",
            album="Parachutes",
            track_count=1,
            year="2000",
            folder_path=album_dir,
            track_number=1,
            title="Yellow",
            file_path=track_path,
            disc_number=1,
            duration=269.0,
        )
        config.save_remote_media({
            "Coldplay/Parachutes/01 - Yellow.m4a": {
                "size_bytes": 5432100,
                "has_cover": True,
                "has_lyrics": True,
            }
        })
        return track_path

    def test_snapshot_and_sync_preserve_remote_only_tracks(self) -> None:
        self._seed_remote_track()
        snap = service.library_snapshot(sync=True)
        self.assertEqual(len(snap["albums"]), 1)
        self.assertEqual(len(snap["songs"]), 1)
        song = snap["songs"][0]
        self.assertEqual(song["size_bytes"], 5432100)
        self.assertTrue(song["has_lyrics"])
        self.assertTrue(str(song["cover"]).endswith("cover.jpg"))

    def test_delete_remote_only_track_cleans_db_and_manifest(self) -> None:
        track_path = self._seed_remote_track()
        res = service.delete_track(str(track_path))
        self.assertTrue(res["deleted"])
        self.assertTrue(res["deleted_album"])
        self.assertEqual(res["freed_bytes"], 5432100)
        self.assertEqual(res["deleted_paths"], [str(track_path.resolve())])
        self.assertEqual(config.load_remote_media(), {})
        self.assertEqual(service.library_snapshot(sync=True)["songs"], [])

    def test_delete_remote_only_album_returns_deleted_paths(self) -> None:
        track_path = self._seed_remote_track()
        res = service.delete_album(12345)
        self.assertTrue(res["deleted_album"])
        self.assertEqual(res["deleted_tracks"], 1)
        self.assertEqual(res["freed_bytes"], 5432100)
        self.assertEqual(res["deleted_paths"], [str(track_path.resolve())])
        self.assertEqual(config.load_remote_media(), {})


if __name__ == "__main__":
    unittest.main()
