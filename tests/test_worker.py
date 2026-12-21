"""Server worker mode: per-user folders from the environment, relative paths only, one request per process."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from musyric import config, db, worker

REPO_ROOT = Path(__file__).resolve().parent.parent


class ForcedMusicDirTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        data = mock.patch.object(config, "DEFAULT_DATA_DIR", self.root / "data")
        data.start()
        self.addCleanup(data.stop)

    def test_env_music_dir_wins_over_saved_setting(self) -> None:
        saved = self.root / "saved"
        saved.mkdir()
        config.save_settings(music_dir=str(saved))
        forced = self.root / "users" / "7" / "music"
        with mock.patch.dict(os.environ, {"MUSYRIC_MUSIC_DIR": str(forced)}):
            self.assertEqual(config.load_settings().music_dir, forced)

    def test_music_dir_cannot_be_changed_when_forced(self) -> None:
        other = self.root / "other"
        other.mkdir()
        with mock.patch.dict(os.environ, {"MUSYRIC_MUSIC_DIR": str(self.root / "m")}):
            with self.assertRaises(ValueError):
                config.save_settings(music_dir=str(other))
            self.assertEqual(config.save_settings(quality="192").quality, "192")

    def test_relative_env_music_dir_is_refused(self) -> None:
        with mock.patch.dict(os.environ, {"MUSYRIC_MUSIC_DIR": "relative/music"}):
            with self.assertRaises(ValueError):
                config.forced_music_dir()

    def test_unset_env_keeps_desktop_behaviour(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(config.forced_music_dir())


class PathMappingTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name) / "music"
        self.root.mkdir()

    def test_relative_path_maps_inside_root(self) -> None:
        absolute = worker.to_absolute("Pink Floyd/The Wall/01 - Hey You.m4a", self.root)
        self.assertEqual(Path(absolute), self.root / "Pink Floyd" / "The Wall" / "01 - Hey You.m4a")

    def test_escaping_paths_are_refused(self) -> None:
        for bad in ("../x.m4a", "a/../../x.m4a", "/etc/passwd", "C:/x.m4a", "a\\..\\x.m4a", "", "   ", None, 5):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                worker.to_absolute(bad, self.root)

    def test_results_carry_no_absolute_paths(self) -> None:
        inside = self.root / "A" / "B" / "01 - x.m4a"
        result = worker._relativize(
            [{"path": str(inside), "cover": None, "title": "x", "folder_path": "/srv/elsewhere/A"}], self.root)
        self.assertEqual(result, [{"path": "A/B/01 - x.m4a", "cover": None, "title": "x", "folder_path": None}])


class WorkerProcessTests(unittest.TestCase):
    """Runs the real entry point the Go server starts, with network-free methods."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        base = Path(self._tmp.name)
        self.env = {**os.environ, "MUSYRIC_DATA_DIR": str(base / "data"), "MUSYRIC_MUSIC_DIR": str(base / "music"),
                    "PYTHONPATH": str(REPO_ROOT)}

    def call(self, request: str) -> tuple:
        proc = subprocess.run([sys.executable, "-m", "musyric.worker"], input=request + "\n", env=self.env,
                              capture_output=True, text=True, encoding="utf-8", timeout=60, check=False)
        lines = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
        return proc.returncode, lines

    def test_settings_hide_server_paths(self) -> None:
        code, lines = self.call('{"method": "settings"}')
        self.assertEqual(code, 0)
        self.assertNotIn("music_dir", lines[-1]["result"])
        self.assertEqual(lines[-1]["result"]["quality"], config.DEFAULT_QUALITY)

    def test_empty_library_lists_nothing(self) -> None:
        code, lines = self.call('{"method": "library_all_tracks"}')
        self.assertEqual((code, lines[-1]), (0, {"result": []}))

    def test_desktop_only_methods_are_not_exposed(self) -> None:
        for method in ("set_settings", "queue", "cancel", "ping"):
            with self.subTest(method=method):
                code, lines = self.call(json.dumps({"method": method}))
                self.assertEqual((code, lines[-1]), (1, {"error": "unknown method"}))

    def test_lyrics_path_outside_music_dir_is_refused(self) -> None:
        code, lines = self.call('{"method": "lyrics", "params": {"path": "../../data/history.db"}}')
        self.assertEqual(code, 1)
        self.assertIn("inside the music folder", lines[-1]["error"])

    def test_bad_json_reports_error(self) -> None:
        code, lines = self.call("{not json")
        self.assertEqual(code, 1)
        self.assertIn("error", lines[-1])


if __name__ == "__main__":
    unittest.main()


class ServeModeTests(unittest.TestCase):
    def test_answers_carry_the_request_id_and_downloads_are_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {"MUSYRIC_MUSIC_DIR": tmp}):
            ok = worker._answer('{"id": 7, "method": "settings", "params": {}}', allow_download=False)
            self.assertEqual(ok["id"], 7)
            self.assertIn("result", ok)
            self.assertNotIn("music_dir", ok["result"])
            refused = worker._answer('{"id": 8, "method": "download", "params": {}}', allow_download=False)
            self.assertEqual(refused, {"error": "downloads run in their own process", "id": 8})
            broken = worker._answer("not json", allow_download=False)
            self.assertNotIn("id", broken)
            self.assertIn("error", broken)


class SharedServeTests(unittest.TestCase):
    """One --serve process for every user: folders are per request and per thread."""

    def test_user_folders_are_thread_local(self) -> None:
        import threading
        root = Path(tempfile.mkdtemp())
        barrier = threading.Barrier(8)
        seen: dict = {}

        def probe(n: int) -> None:
            data, music = root / f"u{n}" / "engine", root / f"u{n}" / "music"
            with config.user_folders(data, music):
                barrier.wait()  # every thread is inside its own scope at the same time
                seen[n] = (config.get_db_path().parent, config.forced_music_dir(), config.get_output_dir())

        threads = [threading.Thread(target=probe, args=(n,)) for n in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        for n in range(8):
            self.assertEqual(seen[n], (root / f"u{n}" / "engine", root / f"u{n}" / "music", root / f"u{n}" / "music"))
        self.assertIsNone(config.forced_music_dir() if not os.getenv("MUSYRIC_MUSIC_DIR") else None)

    def test_folders_outside_the_users_root_are_refused(self) -> None:
        root = Path(tempfile.mkdtemp()).resolve()
        ok = worker._folders_of({"user": {"data_dir": str(root / "a" / "engine"), "music_dir": str(root / "a" / "music")}}, root)
        self.assertEqual(ok.music_dir, root / "a" / "music")
        bad = [
            {},
            {"user": {"data_dir": "rel/engine", "music_dir": "rel/music"}},
            {"user": {"data_dir": str(root / "a" / "engine"), "music_dir": str(root / "b" / "music")}},
            {"user": {"data_dir": str(root / "a" / ".." / "b" / "engine"), "music_dir": str(root / "b" / "music")}},
            {"user": {"data_dir": str(root.parent / "x" / "engine"), "music_dir": str(root.parent / "x" / "music")}},
            {"user": {"data_dir": str(root / "a" / "db"), "music_dir": str(root / "a" / "music")}},
            {"user": {"data_dir": str(root / "engine"), "music_dir": str(root / "music")}},
        ]
        for request in bad:
            with self.assertRaises(ValueError, msg=str(request)):
                worker._folders_of(request, root)

    def test_shared_process_keeps_each_users_settings(self) -> None:
        root = Path(tempfile.mkdtemp()).resolve()
        users = {name: {"data_dir": str(root / name / "engine"), "music_dir": str(root / name / "music")} for name in ("alice", "bob")}
        lines = [
            {"id": 1, "user": users["alice"], "method": "set_quality", "params": {"quality": "128"}},
            {"id": 2, "user": users["bob"], "method": "set_quality", "params": {"quality": "192"}},
            {"id": 3, "user": users["alice"], "method": "download", "params": {}},
            {"id": 4, "user": {"data_dir": str(root.parent / "evil" / "engine"), "music_dir": str(root.parent / "evil" / "music")}, "method": "settings"},
        ]
        env = dict(os.environ, MUSYRIC_USERS_ROOT=str(root), PYTHONPATH=str(Path(__file__).resolve().parents[1]))
        env.pop("MUSYRIC_DATA_DIR", None)
        env.pop("MUSYRIC_MUSIC_DIR", None)
        proc = subprocess.run([sys.executable, "-m", "musyric.worker", "--serve"], input="\n".join(json.dumps(l) for l in lines) + "\n",
                              capture_output=True, text=True, env=env, timeout=60)
        answers = {a["id"]: a for a in (json.loads(l) for l in proc.stdout.splitlines() if l.strip())}
        self.assertEqual(set(answers), {1, 2, 3, 4}, proc.stderr[-500:])
        self.assertEqual(answers[1]["result"]["quality"], "128")
        self.assertEqual(answers[2]["result"]["quality"], "192")
        self.assertEqual(answers[3], {"error": "downloads run in their own process", "id": 3})
        self.assertIn("outside", answers[4]["error"])
        for name, quality in (("alice", "128"), ("bob", "192")):
            saved = json.loads((root / name / "engine" / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(saved["quality"], quality)
            self.assertEqual(Path(saved["music_dir"]), root / name / "music")
        self.assertFalse((root.parent / "evil").exists())


class PhoneItunesTests(unittest.TestCase):
    """Server mode: the phone fetches iTunes answers; the engine asks for the next one it needs."""

    ARTIST = {"status": 200, "body": {"results": [{"artistName": "Coldplay", "artistId": 471744}]}}
    ALBUM = {"wrapperType": "collection", "collectionId": 1, "artistName": "Coldplay", "collectionName": "Parachutes",
             "artworkUrl100": "https://is1-ssl.mzstatic.com/a/100x100bb.jpg", "trackCount": 10, "releaseDate": "2000-07-10"}

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        patches = [mock.patch.dict(os.environ, {"MUSYRIC_MUSIC_DIR": str(self.tmp / "m")}),
                   mock.patch.object(config, "DEFAULT_DATA_DIR", self.tmp / "d")]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        db.init_db()

    def ask(self, method: str, params: dict) -> dict:
        return worker._answer(json.dumps({"method": method, "params": params}), allow_download=method == "download")

    def test_search_asks_for_each_answer_and_never_goes_online(self) -> None:
        with mock.patch("musyric.itunes_client.requests.get", side_effect=AssertionError("went online")):
            first = self.ask("albums", {"artist": "Coldplay", "itunes": {}})
            key1 = first["result"]["itunes_needed"][0]
            self.assertTrue(key1.startswith("search?") and "term=Coldplay" in key1)
            second = self.ask("albums", {"artist": "Coldplay", "itunes": {key1: self.ARTIST}})
            key2 = second["result"]["itunes_needed"][0]
            self.assertTrue(key2.startswith("lookup?") and "id=471744" in key2)
            done = self.ask("albums", {"artist": "Coldplay", "itunes": {key1: self.ARTIST, key2: {"status": 200, "body": {"results": [self.ALBUM]}}}})
        self.assertEqual([a["album"] for a in done["result"]], ["Parachutes"])

    def test_untrusted_answers_are_checked(self) -> None:
        key = self.ask("albums", {"artist": "Coldplay", "itunes": {}})["result"]["itunes_needed"][0]
        self.assertIn("limiting", self.ask("albums", {"artist": "Coldplay", "itunes": {key: {"status": 429, "body": None}}})["error"])
        self.assertIn("error", self.ask("albums", {"artist": "Coldplay", "itunes": {key: "not an answer"}}))
        self.assertIn("error", self.ask("albums", {"artist": "Coldplay", "itunes": ["not", "a", "dict"]}))
        too_many = {f"lookup?id={n}": {"status": 200, "body": {}} for n in range(41)}
        self.assertIn("at most 40", self.ask("albums", {"artist": "Coldplay", "itunes": too_many})["error"])

    def test_download_without_the_track_answers_fails_clearly(self) -> None:
        album = {"collection_id": 1, "artist": "Coldplay", "album": "Parachutes", "cover_url_hq": "", "track_count": 10, "year": "2000"}
        out = self.ask("download", {"album": album, "keys": [[1, 1]], "itunes": {}})
        self.assertEqual(out["error"], "The album's track list from iTunes is missing. Open the album again.")

    def test_without_answers_the_engine_still_fetches_itself(self) -> None:
        response = mock.Mock(status_code=200)
        response.json.return_value = {"results": []}
        with mock.patch("musyric.itunes_client.requests.get", return_value=response) as get:
            self.assertEqual(self.ask("albums", {"artist": "Nobody"}), {"result": []})
        self.assertGreater(get.call_count, 0)


class DeleteWorkerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp()).resolve()
        self.music_dir = self.tmp / "m"
        self.data_dir = self.tmp / "d"
        self.music_dir.mkdir(parents=True)
        patches = [
            mock.patch.dict(os.environ, {"MUSYRIC_MUSIC_DIR": str(self.music_dir)}),
            mock.patch.object(config, "DEFAULT_DATA_DIR", self.data_dir),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        db.init_db()

    def ask(self, method: str, params: dict) -> dict:
        return worker._answer(json.dumps({"method": method, "params": params}), allow_download=False)

    def test_delete_track_and_album_return_relative_paths_and_refuse_escape(self) -> None:
        album_dir = self.music_dir / "Coldplay" / "Parachutes"
        album_dir.mkdir(parents=True)
        t1 = album_dir / "01 - Shiver.m4a"
        t2 = album_dir / "02 - Yellow.m4a"
        t1.write_bytes(b"a1")
        t2.write_bytes(b"a2")
        db.record_download(100, "Coldplay", "Parachutes", 2, "2000", album_dir, 1, "Shiver", t1)
        db.record_download(100, "Coldplay", "Parachutes", 2, "2000", album_dir, 2, "Yellow", t2)

        bad = self.ask("delete_track", {"path": "../secret.m4a"})
        self.assertIn("error", bad)

        res1 = self.ask("delete_track", {"path": "Coldplay/Parachutes/01 - Shiver.m4a"})
        self.assertEqual(res1["result"]["deleted_paths"], ["Coldplay/Parachutes/01 - Shiver.m4a"])
        self.assertFalse(t1.exists())

        res2 = self.ask("delete_album", {"collection_id": 100})
        self.assertEqual(res2["result"]["deleted_paths"], ["Coldplay/Parachutes/02 - Yellow.m4a"])
        self.assertTrue(res2["result"]["deleted_album"])
        self.assertFalse(album_dir.exists())


class DownloadFailFastTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp()).resolve()
        self.music_dir = self.tmp / "m"
        self.data_dir = self.tmp / "d"
        self.music_dir.mkdir(parents=True)
        patches = [
            mock.patch.dict(os.environ, {"MUSYRIC_MUSIC_DIR": str(self.music_dir)}),
            mock.patch.object(config, "DEFAULT_DATA_DIR", self.data_dir),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        db.init_db()

    def _tracks(self):
        from musyric.itunes_client import TrackInfo
        return [
            TrackInfo(track_number=i, title=f"Track {i}", artist="Test", album="Album", year="2026", genre="Alt", disc_number=1, duration_ms=180000)
            for i in range(1, 5)
        ]

    def _params(self):
        return {
            "album": {"collection_id": 999, "artist": "Test", "album": "Album", "cover_url_hq": "", "track_count": 4, "year": "2026"},
            "keys": [[1, 1], [1, 2], [1, 3], [1, 4]],
        }

    def test_aborts_after_two_consecutive_failures_with_zero_success(self) -> None:
        tracks = self._tracks()
        calls = []

        def fake_dl(_layout, track, on_stage, url=None, on_progress=None):
            calls.append(track.track_number)
            on_stage("failed", "blocked")
            return "failed"

        with (
            mock.patch.object(worker, "get_tracks", return_value=tracks),
            mock.patch.object(worker.service, "download_track", side_effect=fake_dl),
            mock.patch.object(worker.service, "prepare_album") as prep,
            mock.patch.object(worker.sidecar, "_emit"),
        ):
            prep.return_value = mock.Mock(album_dir=self.music_dir / "Test" / "Album")
            with self.assertRaisesRegex(RuntimeError, "Stopped early"):
                worker._download(self._params())
        self.assertEqual(calls, [1, 2])

    def test_continues_when_first_track_succeeds_then_others_fail(self) -> None:
        tracks = self._tracks()
        outcomes = iter(["done", "failed", "failed", "failed"])
        calls = []

        def fake_dl(_layout, track, on_stage, url=None, on_progress=None):
            calls.append(track.track_number)
            return next(outcomes)

        with (
            mock.patch.object(worker, "get_tracks", return_value=tracks),
            mock.patch.object(worker.service, "download_track", side_effect=fake_dl),
            mock.patch.object(worker.service, "prepare_album") as prep,
            mock.patch.object(worker.sidecar, "_emit"),
        ):
            prep.return_value = mock.Mock(album_dir=self.music_dir / "Test" / "Album")
            summary = worker._download(self._params())
        self.assertEqual(calls, [1, 2, 3, 4])
        self.assertEqual(summary["done"], 1)
        self.assertEqual(summary["failed"], 3)


