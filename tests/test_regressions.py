"""Regression tests for the multi-disc, migration, cover download, TLS and LRCLIB fixes.

Run: python -m unittest discover -s tests -v
Every test points the data and music folders at a temporary directory; nothing touches ~/.musyric or ~/Music.
"""
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest import mock

import requests

from musyric import config, db, itunes_client, lyrics_client, utils, youtube_client
from musyric.itunes_client import TrackInfo

V1_TRACKS_DDL = """
    CREATE TABLE tracks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        collection_id INTEGER NOT NULL,
        track_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        file_path TEXT NOT NULL,
        downloaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(collection_id, track_number),
        FOREIGN KEY(collection_id) REFERENCES albums(collection_id) ON DELETE CASCADE
    )
"""


def make_track(disc: int, number: int, title: str) -> TrackInfo:
    return TrackInfo(title=title, artist="Pink Floyd", album="The Wall", track_number=number,
                     duration_ms=200_000, year="1979", genre="Rock", disc_number=disc)


class TempDirsTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.data_dir = root / "data"
        self.music_dir = root / "Music"
        self.music_dir.mkdir()
        patches = [
            mock.patch.object(config, "DEFAULT_DATA_DIR", self.data_dir),
            mock.patch.object(config, "DEFAULT_MUSIC_DIR", self.music_dir),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self._tmp.cleanup)

    def audio_file(self, name: str) -> Path:
        path = self.music_dir / "Pink Floyd" / "The Wall" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"not really audio")
        return path


class MultiDiscTests(TempDirsTestCase):
    def test_same_track_number_on_two_discs_does_not_collide(self) -> None:
        disc1 = self.audio_file("1-01 - In the Flesh.m4a")
        disc2 = self.audio_file("2-01 - Hey You.m4a")
        for disc, path, title in ((1, disc1, "In the Flesh?"), (2, disc2, "Hey You")):
            db.record_download(1065975633, "Pink Floyd", "The Wall", 26, "1979", path.parent,
                               track_number=1, title=title, file_path=path, disc_number=disc)

        self.assertEqual(db.get_downloaded_track_keys(1065975633), {(1, 1), (2, 1)})
        with closing(db.get_connection()) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM tracks").fetchone()[0], 2)

    def test_disc_two_is_not_marked_downloaded_when_only_disc_one_exists(self) -> None:
        disc1 = self.audio_file("1-01 - In the Flesh.m4a")
        db.record_download(1065975633, "Pink Floyd", "The Wall", 26, "1979", disc1.parent,
                           track_number=1, title="In the Flesh?", file_path=disc1, disc_number=1)
        self.assertNotIn((2, 1), db.get_downloaded_track_keys(1065975633))

    def test_filenames(self) -> None:
        self.assertEqual(utils.track_filename(1, "Hey You", "m4a"), "01 - Hey You.m4a")
        self.assertEqual(utils.track_filename(1, "Hey You", "m4a", disc_number=2, multi_disc=True),
                         "2-01 - Hey You.m4a")

    def test_get_tracks_orders_by_disc_then_track(self) -> None:
        payload = {"results": [
            {"wrapperType": "track", "kind": "song", "trackName": "Hey You", "trackNumber": 1, "discNumber": 2},
            {"wrapperType": "track", "kind": "song", "trackName": "In the Flesh?", "trackNumber": 1, "discNumber": 1},
            {"wrapperType": "track", "kind": "song", "trackName": "The Thin Ice", "trackNumber": 2, "discNumber": 1},
        ]}
        response = mock.Mock(status_code=200)
        response.json.return_value = payload
        with mock.patch.object(itunes_client.requests, "get", return_value=response):
            tracks = itunes_client.get_tracks(1065975633)
        self.assertEqual([(t.disc_number, t.track_number) for t in tracks], [(1, 1), (1, 2), (2, 1)])


class MigrationTests(TempDirsTestCase):
    def test_v1_database_is_backed_up_and_migrated_without_losing_rows(self) -> None:
        self.data_dir.mkdir()
        db_path = self.data_dir / "history.db"
        with closing(sqlite3.connect(db_path)) as conn, conn:
            conn.execute("CREATE TABLE albums (collection_id INTEGER PRIMARY KEY, artist TEXT NOT NULL, "
                         "album TEXT NOT NULL, track_count INTEGER, year TEXT, folder_path TEXT, "
                         "last_downloaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)")
            conn.execute(V1_TRACKS_DDL)
            conn.execute("INSERT INTO albums (collection_id, artist, album) VALUES (7, 'A', 'B')")
            conn.executemany("INSERT INTO tracks (collection_id, track_number, title, file_path) VALUES (7, ?, ?, ?)",
                             [(1, "One", "/x/01 - One.m4a"), (2, "Two", "/x/02 - Two.m4a")])

        db.init_db()
        db.init_db()  # second run must be a no-op

        with closing(sqlite3.connect(db_path)) as conn:
            cols = [r[1] for r in conn.execute("PRAGMA table_info(tracks)")]
            rows = conn.execute("SELECT disc_number, track_number, title FROM tracks ORDER BY track_number").fetchall()
        self.assertIn("disc_number", cols)
        self.assertEqual(rows, [(1, 1, "One"), (1, 2, "Two")])

        backups = list(self.data_dir.glob("history.db.bak-v1-*"))
        self.assertEqual(len(backups), 1)
        with closing(sqlite3.connect(backups[0])) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM tracks").fetchone()[0], 2)

    def test_fresh_database_has_no_backup(self) -> None:
        db.init_db()
        self.assertEqual(list(self.data_dir.glob("*.bak-*")), [])

    def test_v2_database_migrates_to_add_duration_column(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        db_path = self.data_dir / "history.db"
        with closing(sqlite3.connect(db_path)) as conn, conn:
            conn.execute("CREATE TABLE albums (collection_id INTEGER PRIMARY KEY, artist TEXT NOT NULL, "
                         "album TEXT NOT NULL, track_count INTEGER, year TEXT, folder_path TEXT, "
                         "last_downloaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)")
            conn.execute("CREATE TABLE tracks (id INTEGER PRIMARY KEY AUTOINCREMENT, collection_id INTEGER NOT NULL, "
                         "disc_number INTEGER NOT NULL DEFAULT 1, track_number INTEGER NOT NULL, title TEXT NOT NULL, "
                         "file_path TEXT NOT NULL, downloaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, "
                         "UNIQUE(collection_id, disc_number, track_number))")
            conn.execute("INSERT INTO albums (collection_id, artist, album) VALUES (9, 'A', 'B')")
            conn.execute("INSERT INTO tracks (collection_id, disc_number, track_number, title, file_path) "
                         "VALUES (9, 1, 1, 'Song', '/x/01 - Song.m4a')")

        db.init_db()
        with closing(sqlite3.connect(db_path)) as conn:
            cols = [r[1] for r in conn.execute("PRAGMA table_info(tracks)")]
            row = conn.execute("SELECT title, duration FROM tracks WHERE collection_id = 9").fetchone()
        self.assertIn("duration", cols)
        self.assertEqual(row, ("Song", None))


class SyncFromDiskTests(TempDirsTestCase):
    def test_untagged_files_get_their_number_from_the_filename_and_unnumbered_ones_are_skipped(self) -> None:
        self.audio_file("03 - Three.m4a")
        self.audio_file("2-04 - Four.m4a")
        self.audio_file("No Number.m4a")
        fake_mp4 = mock.Mock(side_effect=lambda path: {})
        with mock.patch("mutagen.mp4.MP4", fake_mp4):
            db.sync_from_disk()
        with closing(db.get_connection()) as conn:
            rows = conn.execute("SELECT collection_id, disc_number, track_number FROM tracks "
                                "ORDER BY disc_number, track_number").fetchall()
        self.assertEqual([(r[1], r[2]) for r in rows], [(1, 3), (2, 4)])
        self.assertTrue(all(r[0] < 0 for r in rows), "synthetic ids must be negative")

    def test_collab_tracks_in_same_album_folder_do_not_split_album(self) -> None:
        folder = self.music_dir / "For Revenge" / "Perayaan Patah Hati"
        folder.mkdir(parents=True, exist_ok=True)
        t1 = folder / "03 - uKYdS.m4a"
        t2 = folder / "04 - Penyangkalan.m4a"
        t1.write_bytes(b"audio1")
        t2.write_bytes(b"audio2")

        tags_by_name = {
            t1.name: {"\xa9nam": ["uKYdS"], "\xa9ART": ["For Revenge & Stand Here Alone"], "\xa9alb": ["Perayaan Patah Hati"], "trkn": [(3, 13)], "disk": [(1, 1)]},
            t2.name: {"\xa9nam": ["Penyangkalan"], "\xa9ART": ["For Revenge"], "\xa9alb": ["Perayaan Patah Hati"], "trkn": [(4, 13)], "disk": [(1, 1)]},
        }
        with mock.patch("mutagen.mp4.MP4", side_effect=lambda p: tags_by_name[Path(p).name]):
            db.sync_from_disk()
        with closing(db.get_connection()) as conn:
            albums = conn.execute("SELECT collection_id, artist, album FROM albums").fetchall()
            tracks = conn.execute("SELECT collection_id, track_number, title FROM tracks ORDER BY track_number").fetchall()
        self.assertEqual(len(albums), 1)
        self.assertEqual(albums[0]["artist"], "For Revenge")
        self.assertEqual(len(tracks), 2)
        self.assertEqual({t["collection_id"] for t in tracks}, {albums[0]["collection_id"]})

    def test_dedupe_albums_by_folder_merges_existing_duplicates(self) -> None:
        folder = self.music_dir / "For Revenge" / "Perayaan Patah Hati"
        folder.mkdir(parents=True, exist_ok=True)
        f3 = folder / "03 - uKYdS.m4a"
        f4 = folder / "04 - Penyangkalan.m4a"
        f11 = folder / "11 - Menunggu Giliran.m4a"
        for f in (f3, f4, f11):
            f.write_bytes(b"audio")

        db.record_download(1854308296, "For Revenge", "Perayaan Patah Hati", 13, "2025", folder, 4, "Penyangkalan", f4)
        # Simulate historical split/duplicate rows sharing the same folder_path
        with closing(db.get_connection()) as conn, conn:
            conn.execute(
                "INSERT INTO albums (collection_id, artist, album, track_count, year, folder_path) VALUES (?, ?, ?, ?, ?, ?)",
                (272443533, "For Revenge & Stand Here Alone", "Perayaan Patah Hati", 13, "2025", str(folder)),
            )
            conn.execute(
                "INSERT INTO tracks (collection_id, disc_number, track_number, title, file_path) VALUES (?, ?, ?, ?, ?)",
                (272443533, 1, 3, "uKYdS", str(f3)),
            )
            conn.execute(
                "INSERT INTO albums (collection_id, artist, album, track_count, year, folder_path) VALUES (?, ?, ?, ?, ?, ?)",
                (-999999, "For Revenge & Elsa Japasal", "Perayaan Patah Hati", 13, "2025", str(folder)),
            )
            conn.execute(
                "INSERT INTO tracks (collection_id, disc_number, track_number, title, file_path) VALUES (?, ?, ?, ?, ?)",
                (-999999, 1, 11, "Menunggu Giliran", str(f11)),
            )
            conn.execute(
                "INSERT INTO tracks (collection_id, disc_number, track_number, title, file_path) VALUES (?, ?, ?, ?, ?)",
                (1854308296, 1, 11, "Menunggu Giliran", str(f11)),
            )

        db.sync_from_disk()
        with closing(db.get_connection()) as conn:
            albums = conn.execute("SELECT collection_id, artist FROM albums").fetchall()
            tracks = conn.execute("SELECT collection_id, track_number, file_path FROM tracks ORDER BY track_number").fetchall()
        self.assertEqual([(a["collection_id"], a["artist"]) for a in albums], [(1854308296, "For Revenge")])
        self.assertEqual([t["track_number"] for t in tracks], [3, 4, 11])
        self.assertTrue(all(t["collection_id"] == 1854308296 for t in tracks))


ARTWORK_URL = "https://is1-ssl.mzstatic.com/image/thumb/Music/x/600x600bb.jpg"


class CoverDownloadTests(TempDirsTestCase):
    def test_failed_download_leaves_no_cover_and_no_part_file(self) -> None:
        out = self.music_dir / "cover.jpg"
        response = mock.MagicMock()
        response.__enter__.return_value = response
        response.iter_content.side_effect = requests.ConnectionError("cut off")
        with mock.patch.object(itunes_client.requests, "get", return_value=response) as get:
            self.assertFalse(itunes_client.download_cover_art(ARTWORK_URL, out))
        self.assertIn("timeout", get.call_args.kwargs)
        self.assertFalse(get.call_args.kwargs["allow_redirects"])
        self.assertFalse(out.exists())
        self.assertFalse((self.music_dir / "cover.jpg.part").exists())

    def test_only_itunes_artwork_urls_are_fetched(self) -> None:
        refused = ["http://is1-ssl.mzstatic.com/c.jpg", "https://evil.example/c.jpg", "https://mzstatic.com.evil.example/c.jpg",
                   "https://localhost/c.jpg", "https://169.254.169.254/latest", "https://is1-ssl.mzstatic.com:8443/c.jpg",
                   "file:///etc/passwd", ""]
        with mock.patch.object(itunes_client.requests, "get") as get:
            for url in refused:
                with self.subTest(url=url):
                    self.assertFalse(itunes_client.download_cover_art(url, self.music_dir / "cover.jpg"))
        get.assert_not_called()
        self.assertTrue(itunes_client.is_artwork_url(ARTWORK_URL))

    def test_oversized_cover_is_discarded(self) -> None:
        out = self.music_dir / "cover.jpg"
        response = mock.MagicMock()
        response.__enter__.return_value = response
        response.iter_content.return_value = iter([b"x" * 8192] * (itunes_client.MAX_COVER_BYTES // 8192 + 2))
        with mock.patch.object(itunes_client.requests, "get", return_value=response):
            self.assertFalse(itunes_client.download_cover_art(ARTWORK_URL, out))
        self.assertFalse(out.exists())
        self.assertFalse((self.music_dir / "cover.jpg.part").exists())


class SecurityTests(unittest.TestCase):
    def test_tls_verification_is_not_disabled(self) -> None:
        opts = youtube_client._build_base_ydl_opts()
        self.assertNotIn("nocheckcertificate", opts)

    def test_bundled_ffmpeg_folder_is_passed_to_yt_dlp(self) -> None:
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict("os.environ", {"MUSYRIC_FFMPEG_DIR": folder}):
            self.assertEqual(youtube_client._build_base_ydl_opts()["ffmpeg_location"], folder)
        with mock.patch.dict("os.environ", {"MUSYRIC_FFMPEG_DIR": "Z:/does/not/exist"}):
            self.assertNotIn("ffmpeg_location", youtube_client._build_base_ydl_opts())

    def test_lyrics_requests_send_no_credentials_unless_configured(self) -> None:
        response = mock.Mock(status_code=404)
        with mock.patch.dict("os.environ", {}, clear=True), \
                mock.patch.object(lyrics_client.requests, "get", return_value=response) as get:
            lyrics_client.fetch_lyrics("Hey You", "Pink Floyd")
        for call in get.call_args_list:
            self.assertEqual(set(call.kwargs["headers"]), {"User-Agent"})


def fake_ydl(*results: object) -> mock.MagicMock:
    """A YoutubeDL stand-in whose extract_info returns (or raises) each result in turn."""
    ydl = mock.MagicMock()
    ydl.__enter__.return_value.extract_info.side_effect = list(results)
    return mock.MagicMock(return_value=ydl)


def yt_entry(video_id: str, title: str, channel: str, duration: int) -> dict:
    return {"url": video_id, "title": title, "channel": channel, "duration": duration}


class SearchOutcomeTests(unittest.TestCase):
    def search(self, *results: object, music: object = ()):
        with mock.patch.object(youtube_client.yt_dlp, "YoutubeDL", fake_ydl(*results)), \
                mock.patch.object(youtube_client, "_search_music", mock.Mock(return_value=list(music))):
            return youtube_client.search_track("Pink Floyd", "Hey You", expected_duration_s=280)

    def test_search_errors_are_not_reported_as_no_results(self) -> None:
        with self.assertRaises(youtube_client.SearchError):
            self.search(RuntimeError("Sign in to confirm you're not a bot"), RuntimeError("HTTP 429"))

    def test_one_failed_query_and_one_empty_query_is_still_an_error(self) -> None:
        with self.assertRaises(youtube_client.SearchError):
            self.search(RuntimeError("timed out"), {"entries": []})

    def test_empty_results_mean_not_found(self) -> None:
        self.assertIsNone(self.search({"entries": []}, {"entries": []}))

    def test_confident_match_is_flagged_confident(self) -> None:
        match = self.search({"entries": [yt_entry("abc", "Hey You", "Pink Floyd - Topic", 280)]})
        self.assertEqual(match.url, "https://www.youtube.com/watch?v=abc")
        self.assertTrue(match.confident)

    def test_weak_best_guess_is_returned_but_flagged(self) -> None:
        weak = {"entries": [yt_entry("zzz", "Hey You (karaoke)", "Sing Along", 150)]}
        match = self.search(weak, weak)
        self.assertEqual(match.url, "https://www.youtube.com/watch?v=zzz")
        self.assertFalse(match.confident)

    def test_high_scoring_video_of_the_wrong_length_is_not_confident(self) -> None:
        # Official channel, right title, but a 20 s intro: lyrics would drift, so it must be flagged.
        mv = {"entries": [yt_entry("mv1", "Pink Floyd - Hey You (Official Audio)", "Pink Floyd VEVO", 300)]}
        match = self.search(mv, mv)
        self.assertFalse(match.confident)
        self.assertEqual(match.duration_diff, 20)

    def test_right_length_beats_higher_score_of_the_wrong_length(self) -> None:
        entries = {"entries": [
            yt_entry("mv1", "Pink Floyd - Hey You (Official Audio)", "Pink Floyd VEVO", 300),
            yt_entry("ok1", "Hey You", "Pink Floyd", 281),
        ]}
        match = self.search(entries, entries)
        self.assertEqual(match.url, "https://www.youtube.com/watch?v=ok1")
        self.assertTrue(match.confident)

    def test_music_video_keywords_lower_the_score(self) -> None:
        plain = youtube_client.score_candidate(yt_entry("a", "Hey You", "Pink Floyd", 280), "Pink Floyd", "Hey You", 280)
        video = youtube_client.score_candidate(yt_entry("b", "Hey You (Official Music Video)", "Pink Floyd", 280),
                                               "Pink Floyd", "Hey You", 280)
        self.assertLess(video, plain)

    def test_youtube_music_song_of_the_right_length_skips_the_video_search(self) -> None:
        song = {"url": "https://www.youtube.com/watch?v=song", "title": "Hey You", "channel": "Pink Floyd", "duration": 280}
        ydl_class = fake_ydl()
        with mock.patch.object(youtube_client.yt_dlp, "YoutubeDL", ydl_class), \
                mock.patch.object(youtube_client, "_search_music", mock.Mock(return_value=[(120.0, song)])):
            match = youtube_client.search_track("Pink Floyd", "Hey You", expected_duration_s=280)
        self.assertEqual(match.url, "https://www.youtube.com/watch?v=song")
        self.assertTrue(match.confident)
        ydl_class.return_value.__enter__.return_value.extract_info.assert_not_called()

    def test_music_search_looks_up_length_and_artist_of_each_hit(self) -> None:
        ydl = mock.MagicMock()
        ydl.extract_info.side_effect = [
            {"entries": [{"id": "x1", "title": "Hey You"}]},
            {"title": "Hey You", "channel": "Pink Floyd", "artists": ["Pink Floyd"], "duration": 280},
        ]
        scored = youtube_client._search_music(ydl, "Pink Floyd", "Hey You", 280)
        self.assertEqual(len(scored), 1)
        self.assertEqual(scored[0][1]["url"], "https://www.youtube.com/watch?v=x1")
        self.assertEqual(scored[0][1]["duration"], 280)
        self.assertGreaterEqual(scored[0][0], youtube_client.CONFIDENT_SCORE)


class LyricsLengthTests(unittest.TestCase):
    def test_synced_lyrics_of_another_length_are_dropped_but_plain_kept(self) -> None:
        record = {"plainLyrics": "Hey you", "syncedLyrics": "[00:01.00]Hey you", "duration": 300}
        found = lyrics_client._from_result(record, 280)
        self.assertIsNone(found.synced_lyrics)
        self.assertEqual(found.plain_lyrics, "Hey you")
        self.assertEqual(lyrics_client._from_result(record, 299).synced_lyrics, "[00:01.00]Hey you")
        self.assertIsNone(lyrics_client._from_result({"syncedLyrics": "[00:01.00]x", "duration": 100}, 280))


class TrackRunnerTestCase(TempDirsTestCase):
    def run_track(self, url: object = None, **patches: object):
        from musyric import service
        track = make_track(1, 1, "Hey You")
        album_dir = self.music_dir / "Pink Floyd" / "The Wall"
        album_dir.mkdir(parents=True, exist_ok=True)
        layout = service.AlbumLayout(album=mock.Mock(artist="Pink Floyd", album="The Wall"), tracks=[track],
                                     album_dir=album_dir, cover_path=album_dir / "cover.jpg", total_discs=1)
        stages = []
        with mock.patch.multiple(service, **patches):
            outcome = service.download_track(layout, track, lambda s, d=None: stages.append((s, d)), url=url)
        return outcome, stages


class DownloadStageTests(TrackRunnerTestCase):
    def test_search_error_ends_as_failed_with_reason(self) -> None:
        outcome, stages = self.run_track(search_track=mock.Mock(side_effect=youtube_client.SearchError("HTTP 429")),
                                         download_audio=mock.Mock())
        self.assertEqual(outcome, "failed")
        self.assertEqual(stages[-1][0], "failed")
        self.assertIn("HTTP 429", stages[-1][1])

    def test_given_url_skips_search(self) -> None:
        search, download = mock.Mock(), mock.Mock(return_value=False)
        outcome, stages = self.run_track(url="https://www.youtube.com/watch?v=abc",
                                         search_track=search, download_audio=download)
        search.assert_not_called()
        self.assertEqual(download.call_args.args[0], "https://www.youtube.com/watch?v=abc")
        self.assertNotIn("searching", [s for s, _ in stages])
        self.assertEqual(outcome, "failed")

    def test_existing_file_is_skipped_and_recorded(self) -> None:
        from musyric import service
        track = make_track(1, 1, "Hey You")
        album = itunes_client.AlbumInfo(
            collection_id=1065975633, artist="Pink Floyd", album="The Wall",
            cover_url_hq="", track_count=26, year="1979",
        )
        album_dir = self.music_dir / "Pink Floyd" / "The Wall"
        album_dir.mkdir(parents=True, exist_ok=True)
        layout = service.AlbumLayout(
            album=album, tracks=[track], album_dir=album_dir,
            cover_path=album_dir / "cover.jpg", total_discs=1,
        )
        existing = layout.path_for(track)
        existing.write_bytes(b"already downloaded")
        stages = []
        with mock.patch.object(service, "_audio_seconds", return_value=280.24):
            outcome = service.download_track(layout, track, lambda s, d=None: stages.append((s, d)))
        self.assertEqual(outcome, "skipped")
        self.assertEqual(stages, [("skipped", None)])
        self.assertEqual(db.get_downloaded_track_keys(1065975633), {(1, 1)})
        with closing(db.get_connection()) as conn:
            row = conn.execute("SELECT duration FROM tracks WHERE collection_id = ?", (1065975633,)).fetchone()
        self.assertEqual(row[0], 280.2)


class LengthCheckTests(TrackRunnerTestCase):
    def test_longer_match_is_trimmed_and_a_length_mismatch_is_reported(self) -> None:
        from musyric import service

        def fake_download(url: str, path: Path, trim_offtopic: bool = False) -> bool:
            path.write_bytes(b"audio")
            return True
        download = mock.Mock(side_effect=fake_download)
        lyrics = mock.Mock(return_value=lyrics_client.LyricsData())
        match = youtube_client.SearchMatch("https://www.youtube.com/watch?v=mv", 90.0, False, duration_diff=20)
        outcome, stages = self.run_track(search_track=mock.Mock(return_value=match), download_audio=download,
                                         fetch_lyrics=lyrics, embed_metadata=mock.Mock(), _record=mock.Mock(),
                                         _audio_seconds=mock.Mock(return_value=219.6), time=mock.Mock())
        self.assertEqual(outcome, "done")
        self.assertTrue(download.call_args.kwargs["trim_offtopic"])
        self.assertEqual(lyrics.call_args.kwargs["duration_s"], 220)  # lyrics matched on the real file length
        self.assertEqual(stages[-1], ("done", service.LENGTH_MISMATCH))


class SettingsTests(TempDirsTestCase):
    def test_defaults_then_saved_values(self) -> None:
        self.assertEqual(config.load_settings().music_dir, self.music_dir)
        other = self.music_dir.parent / "Elsewhere"
        other.mkdir()
        config.save_settings(music_dir=str(other), quality="192")
        self.assertEqual(config.get_output_dir(), other.resolve())
        self.assertEqual(config.get_audio_quality(), "192")

    def test_unsafe_or_invalid_folders_are_refused(self) -> None:
        drive_root = Path(self.music_dir.anchor)
        for bad in [str(drive_root), str(Path.home()), "relative/folder", str(self.music_dir / "missing"), ""]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                config.save_settings(music_dir=bad)
        with self.assertRaises(ValueError):
            config.save_settings(quality="320")

    def test_corrupt_settings_file_falls_back_to_defaults(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        (self.data_dir / config.SETTINGS_FILE_NAME).write_text("{not json", encoding="utf-8")
        self.assertEqual(config.load_settings(), config.Settings(self.music_dir, config.DEFAULT_QUALITY))


class LyricsAccessTests(TempDirsTestCase):
    def test_synced_lrc_is_returned_and_paths_outside_music_are_refused(self) -> None:
        from musyric import service
        song = self.audio_file("01 - Hey You.m4a")
        song.with_suffix(".lrc").write_text("[00:12.30]Hey you\n", encoding="utf-8")
        self.assertEqual(service.read_lyrics(str(song))["synced"], "[00:12.30]Hey you\n")
        outside = Path(self._tmp.name) / "data" / "secret.m4a"
        outside.parent.mkdir(parents=True, exist_ok=True)
        outside.write_bytes(b"x")
        for bad in [str(outside), str(song.with_suffix(".lrc")), str(self.music_dir / ".." / "data" / "secret.m4a")]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                service.read_lyrics(bad)


class ManualLinkTests(unittest.TestCase):
    def test_only_https_youtube_links_are_accepted(self) -> None:
        from musyric import sidecar
        for good in ["https://www.youtube.com/watch?v=abc", "https://youtu.be/abc", "https://music.youtube.com/watch?v=x"]:
            self.assertEqual(sidecar.validate_youtube_url(good), good)
        for bad in ["http://www.youtube.com/watch?v=abc", "https://evil.example/watch?v=abc", "file:///C:/x",
                    "https://www.youtube.com.evil.example/", "ytsearch:hey you", 42]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                sidecar.validate_youtube_url(bad)


class ReplaceViaPartialTests(TrackRunnerTestCase):
    def test_link_replaces_existing_file_only_after_a_complete_download(self) -> None:
        def fake_download(url: str, path: Path, trim_offtopic: bool = False) -> bool:
            path.write_bytes(b"new audio")
            return True
        existing = self.audio_file("01 - Hey You.m4a")
        outcome, _ = self.run_track(url="https://youtu.be/abc", search_track=mock.Mock(),
                                    download_audio=fake_download, fetch_lyrics=mock.Mock(),
                                    embed_metadata=mock.Mock(), _record=mock.Mock())
        self.assertEqual(outcome, "done")
        self.assertEqual(existing.read_bytes(), b"new audio")
        self.assertFalse((existing.parent / ".musyric-partial").exists())

    def test_failed_download_keeps_the_old_file(self) -> None:
        existing = self.audio_file("01 - Hey You.m4a")
        outcome, _ = self.run_track(url="https://youtu.be/abc", search_track=mock.Mock(),
                                    download_audio=mock.Mock(return_value=False))
        self.assertEqual(outcome, "failed")
        self.assertEqual(existing.read_bytes(), b"not really audio")


class QueueTests(unittest.TestCase):
    def test_jobs_run_in_order_and_a_queued_job_can_be_cancelled(self) -> None:
        from musyric import sidecar
        from musyric.itunes_client import AlbumInfo
        ran, gate = [], __import__("threading").Event()

        def fake_run(job):
            gate.wait(5)
            ran.append(job.job_id)

        album = AlbumInfo(collection_id=1, artist="A", album="B", cover_url_hq="", track_count=1, year="")
        q = sidecar.DownloadQueue()
        with mock.patch.object(sidecar, "_run_job", fake_run), mock.patch.object(sidecar, "_emit"):
            first = q.add(album, [(1, 1)], {})
            second = q.add(album, [(1, 2)], {})
            third = q.add(album, [(1, 3)], {})
            self.assertEqual([first["position"], second["position"], third["position"]], [0, 1, 2])
            q.cancel(second["job_id"])
            gate.set()
            for _ in range(100):
                if not q.busy():
                    break
                __import__("time").sleep(0.02)
        self.assertEqual(ran, [first["job_id"], third["job_id"]])
        states = {j["job_id"]: j["state"] for j in q.snapshot()}
        self.assertEqual(states[second["job_id"]], "cancelled")


class FirstRunAndLibraryScopeTests(TempDirsTestCase):
    def test_publish_settings_creates_missing_music_dir(self) -> None:
        from musyric import sidecar
        missing_dir = self.music_dir.parent / "FreshMusic"
        self.assertFalse(missing_dir.exists())
        with mock.patch.object(config, "DEFAULT_MUSIC_DIR", missing_dir), \
                mock.patch.object(sidecar, "_emit") as emit:
            data = sidecar._publish_settings()
        self.assertTrue(missing_dir.is_dir())
        self.assertEqual(Path(data["music_dir"]), missing_dir)
        emit.assert_called_once_with({"event": "settings", "data": data})

    def test_library_filters_tracks_and_albums_to_active_music_dir(self) -> None:
        from musyric import service
        folder_a = self.music_dir / "Artist A" / "Album A"
        folder_a.mkdir(parents=True)
        track_a = folder_a / "01 - Track A.m4a"
        track_a.write_bytes(b"a")
        db.record_download(101, "Artist A", "Album A", 1, "2020", folder_a, 1, "Track A", track_a)

        alt_root = self.music_dir.parent / "MusicB"
        folder_b = alt_root / "Artist B" / "Album B"
        folder_b.mkdir(parents=True)
        track_b = folder_b / "01 - Track B.m4a"
        track_b.write_bytes(b"b")
        db.record_download(202, "Artist B", "Album B", 1, "2021", folder_b, 1, "Track B", track_b)

        config.save_settings(music_dir=str(alt_root))

        albums = service.library_albums()
        self.assertEqual([a["collection_id"] for a in albums], [202])
        self.assertEqual(service.library_tracks(101), [])
        self.assertEqual(len(service.library_tracks(202)), 1)
        # CLI history keeps all albums regardless of the active folder.
        self.assertEqual({h["collection_id"] for h in db.get_all_history()}, {101, 202})

    def test_library_all_tracks_returns_only_active_music_dir_across_albums(self) -> None:
        from musyric import service
        for cid, artist, album, track_no, title, with_lrc in [
            (101, "Beta", "Second Album", 1, "B1", False),
            (102, "Alpha", "First Album", 2, "A2", True),
            (102, "Alpha", "First Album", 1, "A1", False),
        ]:
            folder = self.music_dir / artist / album
            folder.mkdir(parents=True, exist_ok=True)
            path = folder / f"{track_no:02d} - {title}.m4a"
            path.write_bytes(b"audio")
            if with_lrc:
                path.with_suffix(".lrc").write_text("[00:01.00]A2\n", encoding="utf-8")
            db.record_download(cid, artist, album, 2, "2020", folder, track_no, title, path)

        alt_root = self.music_dir.parent / "MusicB"
        other_folder = alt_root / "Other" / "Other Album"
        other_folder.mkdir(parents=True)
        other_path = other_folder / "01 - Outside.m4a"
        other_path.write_bytes(b"audio")
        db.record_download(999, "Other", "Other Album", 1, "2021", other_folder, 1, "Outside", other_path)

        with mock.patch.object(db, "sync_from_disk"):
            songs = service.library_all_tracks()

        self.assertEqual(
            [(s["artist"], s["album"], s["track"], s["title"], s["has_lyrics"]) for s in songs],
            [
                ("Alpha", "First Album", 1, "A1", False),
                ("Alpha", "First Album", 2, "A2", True),
                ("Beta", "Second Album", 1, "B1", False),
            ],
        )
        self.assertTrue(all(s["collection_id"] in (101, 102) for s in songs))

    def test_library_snapshot_backfills_duration_and_filters_active_dir(self) -> None:
        from musyric import service
        folder = self.music_dir / "Artist" / "Album"
        folder.mkdir(parents=True)
        track = folder / "01 - Track.m4a"
        track.write_bytes(b"audio")
        db.record_download(301, "Artist", "Album", 1, "2024", folder, 1, "Track", track)

        alt_root = self.music_dir.parent / "OutsideMusic"
        out_folder = alt_root / "Other" / "Album"
        out_folder.mkdir(parents=True)
        out_track = out_folder / "01 - Out.m4a"
        out_track.write_bytes(b"audio")
        db.record_download(302, "Other", "Album", 1, "2024", out_folder, 1, "Out", out_track)

        fake_mp4 = mock.MagicMock()
        fake_mp4.return_value.info.length = 185.42
        with mock.patch("mutagen.mp4.MP4", fake_mp4):
            snap1 = service.library_snapshot(sync=False)
            self.assertEqual([a["collection_id"] for a in snap1["albums"]], [301])
            self.assertEqual(len(snap1["songs"]), 1)
            self.assertEqual(snap1["songs"][0]["duration"], 185.4)
            self.assertEqual(fake_mp4.call_count, 1)

            snap2 = service.library_snapshot(sync=False)
            self.assertEqual(snap2["songs"][0]["duration"], 185.4)
            self.assertEqual(fake_mp4.call_count, 1)  # second call reads cached SQLite duration


class LockedReplaceTests(TrackRunnerTestCase):
    def test_locked_file_replace_returns_failed_without_crashing(self) -> None:
        from musyric import service

        def fake_download(url: str, path: Path, trim_offtopic: bool = False) -> bool:
            path.write_bytes(b"new audio")
            return True

        existing = self.audio_file("01 - Hey You.m4a")
        with mock.patch("musyric.service.os.replace", side_effect=PermissionError("file in use")):
            outcome, stages = self.run_track(
                url="https://youtu.be/abc", search_track=mock.Mock(),
                download_audio=fake_download,
            )
        self.assertEqual(outcome, "failed")
        self.assertEqual(stages[-1], ("failed", service.FILE_IN_USE))
        self.assertEqual(existing.read_bytes(), b"not really audio")


class SidecarImportTests(unittest.TestCase):
    def test_importing_sidecar_does_not_redirect_stdout(self) -> None:
        proc = subprocess.run(
            [sys.executable, "-c", "import sys, musyric.sidecar; assert sys.stdout is not sys.stderr"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)


class LyricsEnhancementTests(TempDirsTestCase):
    def test_clean_track_title_strips_remake_and_edition_tags(self) -> None:
        cases = {
            "Lupa Bawa Nyali (Remake Version)": "Lupa Bawa Nyali",
            "Hey You (2011 Remastered Version)": "Hey You",
            "Song (Acoustic Version)": "Song",
            "Song - Remake Version": "Song",
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(lyrics_client.clean_track_title(raw), expected)

    def test_fetch_lyrics_falls_back_to_lyrics_ovh_when_lrclib_empty(self) -> None:
        def fake_get(url: str, **kwargs):
            resp = mock.Mock()
            if "api.lyrics.ovh" in url:
                resp.status_code = 200
                resp.json.return_value = {"lyrics": "Line one\nLine two"}
            else:
                resp.status_code = 404
            return resp

        with mock.patch.dict("os.environ", {}, clear=True), \
                mock.patch.object(lyrics_client.requests, "get", side_effect=fake_get) as get:
            found = lyrics_client.fetch_lyrics("Yellow", "Coldplay")
        self.assertEqual(found.plain_lyrics, "Line one\nLine two")
        self.assertIsNone(found.synced_lyrics)
        for call in get.call_args_list:
            self.assertEqual(set(call.kwargs["headers"]), {"User-Agent"})

    def test_save_lyrics_and_save_lyrics_offset(self) -> None:
        from musyric import service
        song = self.audio_file("01 - Hey You.m4a")
        saved = service.save_lyrics(str(song), "[00:10.00]Hey you")
        self.assertEqual(saved["synced"], "[00:10.00]Hey you\n")

        updated = service.save_lyrics_offset(str(song), 500)
        self.assertTrue(updated["synced"].startswith("[offset:+500]\n[00:10.00]Hey you"))

        replaced = service.save_lyrics_offset(str(song), -200)
        self.assertTrue(replaced["synced"].startswith("[offset:-200]\n[00:10.00]Hey you"))

        cleared = service.save_lyrics_offset(str(song), 0)
        self.assertEqual(cleared["synced"], "[00:10.00]Hey you\n")

        with self.assertRaises(ValueError):
            service.save_lyrics(str(self.data_dir / "outside.m4a"), "[00:01.00]x")
        with self.assertRaises(ValueError):
            service.save_lyrics_offset(str(song), 50_000)

    def test_refetch_lyrics_saves_lrc_for_existing_song(self) -> None:
        from musyric import service
        song = self.audio_file("01 - Hey You.m4a")
        fake_mp4 = mock.MagicMock()
        fake_mp4.get.side_effect = lambda key, default=None: {
            "\xa9nam": ["Hey You"],
            "\xa9ART": ["Pink Floyd"],
            "\xa9alb": ["The Wall"],
        }.get(key, default)
        fake_mp4.info.length = 280.2

        with mock.patch("mutagen.mp4.MP4", return_value=fake_mp4), \
                mock.patch.object(service, "fetch_lyrics",
                                  return_value=lyrics_client.LyricsData(synced_lyrics="[00:05.00]Hey you")):
            result = service.refetch_lyrics(str(song))
        self.assertEqual(result, {"synced": "[00:05.00]Hey you\n", "plain": None})
        self.assertTrue(song.with_suffix(".lrc").is_file())

    def test_compressed_synced_lyrics_are_rejected_and_search_picks_healthy_candidate(self) -> None:
        broken_lrc = "\n".join([
            "[00:09.50]Verse 1",
            "[00:10.00]Line 1",
            "[00:40.00]Line 2",
            "[01:10.00]Line 3",
            "[01:50.00]Line 4",
            "[02:32.70]Line 5",
        ])
        healthy_lrc = "\n".join([
            "[00:15.82]Line 1",
            "[00:50.00]Line 2",
            "[01:40.00]Line 3",
            "[02:30.00]Line 4",
            "[03:20.00]Line 5",
            "[04:04.87]Line 6",
        ])
        broken = {"duration": 256.0, "plainLyrics": "Plain text", "syncedLyrics": broken_lrc}
        healthy = {"duration": 256.0, "plainLyrics": "Plain text", "syncedLyrics": healthy_lrc}

        def fake_get(url: str, **kwargs):
            resp = mock.Mock(status_code=200)
            if url.endswith("/get"):
                resp.json.return_value = broken
            elif url.endswith("/search"):
                resp.json.return_value = [broken, healthy]
            else:
                resp.status_code = 404
            return resp

        with mock.patch.object(lyrics_client.requests, "get", side_effect=fake_get):
            found = lyrics_client.fetch_lyrics(
                "Bila Kau Tak Disampingku", "Sheila On 7", "Kisah Klasik Untuk Masa Depan", duration_s=256
            )
        self.assertEqual(found.synced_lyrics, healthy_lrc)

    def test_overlong_synced_lyrics_are_rejected(self) -> None:
        overlong = "\n".join([
            "[00:10.00]A",
            "[01:00.00]B",
            "[02:00.00]C",
            "[03:30.00]D",
            "[05:10.00]E",
        ])
        found = lyrics_client._from_result({"duration": 200.0, "plainLyrics": "Plain", "syncedLyrics": overlong}, 200)
        self.assertIsNotNone(found)
        self.assertIsNone(found.synced_lyrics)
        self.assertEqual(found.plain_lyrics, "Plain")


class ItunesClientTests(unittest.TestCase):

    def test_itunes_connection_failures_are_retried_then_succeed(self):
        ok = mock.Mock(status_code=200)
        ok.json.return_value = {"results": []}
        flaky = [requests.ConnectTimeout("edge timed out"), requests.ConnectionError("Network is unreachable"), ok]
        with mock.patch.object(itunes_client.requests, "get", side_effect=flaky) as get, \
                mock.patch.object(itunes_client.time, "sleep") as sleep:
            self.assertEqual(itunes_client._itunes_get("https://itunes.apple.com/search", {"term": "x"}), {"results": []})
        self.assertEqual(get.call_count, 3)
        self.assertEqual(sleep.call_count, 2)

    def test_itunes_read_timeout_and_rate_limit_are_not_retried(self):
        with mock.patch.object(itunes_client.requests, "get", side_effect=requests.ReadTimeout("slow")) as get, \
                mock.patch.object(itunes_client.time, "sleep"):
            with self.assertRaises(itunes_client.ItunesError) as err:
                itunes_client._itunes_get("https://itunes.apple.com/search", {"term": "x"})
        self.assertEqual(str(err.exception), itunes_client.ITUNES_TIMEOUT_ERROR)
        self.assertEqual(get.call_count, 1)
        limited = mock.Mock(status_code=429)
        with mock.patch.object(itunes_client.requests, "get", return_value=limited) as get:
            with self.assertRaises(itunes_client.ItunesError):
                itunes_client._itunes_get("https://itunes.apple.com/search", {"term": "x"})
        self.assertEqual(get.call_count, 1)
    def test_dns_or_connection_error_fails_fast(self) -> None:
        with mock.patch.object(
            itunes_client.requests, "get", side_effect=requests.ConnectionError("getaddrinfo failed")
        ) as get:
            with self.assertRaises(itunes_client.ItunesError) as albums_err:
                itunes_client.get_artist_albums("Netral")
            self.assertEqual(str(albums_err.exception), itunes_client.ITUNES_NETWORK_ERROR)
            self.assertEqual(get.call_count, 1)

            get.reset_mock()
            with self.assertRaises(itunes_client.ItunesError) as tracks_err:
                itunes_client.get_tracks(1880327694)
            self.assertEqual(str(tracks_err.exception), itunes_client.ITUNES_NETWORK_ERROR)
            self.assertEqual(get.call_count, 1)

    def test_timeout_fails_fast(self) -> None:
        with mock.patch.object(
            itunes_client.requests, "get", side_effect=requests.Timeout("timed out")
        ) as get:
            with self.assertRaises(itunes_client.ItunesError) as err:
                itunes_client.get_tracks(1880327694)
            self.assertEqual(str(err.exception), itunes_client.ITUNES_TIMEOUT_ERROR)
            self.assertEqual(get.call_count, 1)

    def test_rate_limit_429_fails_fast(self) -> None:
        resp = mock.Mock(status_code=429)
        with mock.patch.object(itunes_client.requests, "get", return_value=resp) as get:
            with self.assertRaises(itunes_client.ItunesError) as albums_err:
                itunes_client.get_artist_albums("Netral")
            self.assertEqual(str(albums_err.exception), itunes_client.ITUNES_RATE_LIMIT_ERROR)
            self.assertEqual(get.call_count, 1)

            get.reset_mock()
            with self.assertRaises(itunes_client.ItunesError) as tracks_err:
                itunes_client.get_tracks(1880327694)
            self.assertEqual(str(tracks_err.exception), itunes_client.ITUNES_RATE_LIMIT_ERROR)
            self.assertEqual(get.call_count, 1)

    def test_empty_200_falls_back_across_storefronts_and_returns_empty(self) -> None:
        resp = mock.Mock(status_code=200)
        resp.json.return_value = {"resultCount": 0, "results": []}
        with mock.patch.object(itunes_client.requests, "get", return_value=resp) as get:
            self.assertEqual(itunes_client.get_tracks(1880327694), [])
            self.assertEqual(get.call_count, 3)

            get.reset_mock()
            self.assertEqual(itunes_client.get_artist_albums("Unknown Artist"), [])
            self.assertEqual(get.call_count, 3)

    def test_get_tracks_parses_preview_url(self) -> None:
        resp = mock.Mock(status_code=200)
        resp.json.return_value = {
            "resultCount": 3,
            "results": [
                {
                    "wrapperType": "track",
                    "kind": "song",
                    "trackName": "With Preview",
                    "artistName": "Netral",
                    "collectionName": "Album",
                    "trackNumber": 1,
                    "trackTimeMillis": 180000,
                    "releaseDate": "2022-01-01T08:00:00Z",
                    "primaryGenreName": "Rock",
                    "discNumber": 1,
                    "previewUrl": "https://audio-ssl.itunes.apple.com/sample.m4a",
                },
                {
                    "wrapperType": "track",
                    "kind": "song",
                    "trackName": "No Preview",
                    "artistName": "Netral",
                    "collectionName": "Album",
                    "trackNumber": 2,
                    "trackTimeMillis": 200000,
                    "releaseDate": "2022-01-01T08:00:00Z",
                    "primaryGenreName": "Rock",
                    "discNumber": 1,
                },
                {
                    "wrapperType": "track",
                    "kind": "song",
                    "trackName": "Insecure Preview",
                    "artistName": "Netral",
                    "collectionName": "Album",
                    "trackNumber": 3,
                    "trackTimeMillis": 210000,
                    "releaseDate": "2022-01-01T08:00:00Z",
                    "primaryGenreName": "Rock",
                    "discNumber": 1,
                    "previewUrl": "http://example.com/insecure.m4a",
                },
            ],
        }
        with mock.patch.object(itunes_client.requests, "get", return_value=resp):
            tracks = itunes_client.get_tracks(1880327694)
        self.assertEqual([t.preview_url for t in tracks], [
            "https://audio-ssl.itunes.apple.com/sample.m4a",
            "",
            "",
        ])


class UpdateCheckTests(unittest.TestCase):
    def test_newer_release_returns_update_and_exe_asset(self) -> None:
        from musyric import service
        resp = mock.Mock(status_code=200)
        resp.json.return_value = {
            "tag_name": "v0.2.0",
            "html_url": "https://github.com/ilhamdsofyan/Mu-syr-ic/releases/tag/v0.2.0",
            "assets": [
                {"name": "app.apk", "browser_download_url": "https://github.com/ilhamdsofyan/Mu-syr-ic/releases/download/v0.2.0/app.apk"},
                {"name": "Musyric_0.2.0_x64-setup.exe", "browser_download_url": "https://github.com/ilhamdsofyan/Mu-syr-ic/releases/download/v0.2.0/Musyric_0.2.0_x64-setup.exe"},
            ],
        }
        with mock.patch.object(service.requests, "get", return_value=resp):
            info = service.check_update("0.1.0")
        self.assertTrue(info["has_update"])
        self.assertEqual(info["latest_version"], "0.2.0")
        self.assertEqual(
            info["download_url"],
            "https://github.com/ilhamdsofyan/Mu-syr-ic/releases/download/v0.2.0/Musyric_0.2.0_x64-setup.exe",
        )

    def test_same_or_older_version_has_no_update(self) -> None:
        from musyric import service
        resp = mock.Mock(status_code=200)
        resp.json.return_value = {
            "tag_name": "v0.1.0",
            "html_url": "https://github.com/ilhamdsofyan/Mu-syr-ic/releases/tag/v0.1.0",
            "assets": [],
        }
        with mock.patch.object(service.requests, "get", return_value=resp):
            info = service.check_update("0.1.0")
        self.assertFalse(info["has_update"])

    def test_no_releases_404_returns_up_to_date(self) -> None:
        from musyric import service
        resp = mock.Mock(status_code=404)
        with mock.patch.object(service.requests, "get", return_value=resp):
            info = service.check_update("0.1.0")
        self.assertFalse(info["has_update"])
        self.assertIsNone(info["download_url"])

    def test_network_error_raises_update_check_failed(self) -> None:
        from musyric import service
        with mock.patch.object(service.requests, "get", side_effect=requests.ConnectionError("offline")):
            with self.assertRaises(RuntimeError) as err:
                service.check_update("0.1.0")
        self.assertEqual(str(err.exception), service.UPDATE_CHECK_FAILED)


class DeleteTests(TempDirsTestCase):
    CID = 1065975633

    def _seed_two_tracks(self):
        t1 = self.audio_file("01 - Song One.m4a")
        t2 = self.audio_file("02 - Song Two.m4a")
        l1 = t1.with_suffix(".lrc")
        l2 = t2.with_suffix(".lrc")
        l1.write_text("[00:01.00]one\n", encoding="utf-8")
        l2.write_text("[00:01.00]two\n", encoding="utf-8")
        cover = t1.parent / "cover.jpg"
        cover.write_bytes(b"coverbytes")
        db.record_download(self.CID, "Pink Floyd", "The Wall", 2, "1979", t1.parent, 1, "Song One", t1)
        db.record_download(self.CID, "Pink Floyd", "The Wall", 2, "1979", t2.parent, 2, "Song Two", t2)
        return t1, t2, l1, l2, cover

    def test_delete_single_track_removes_m4a_lrc_and_db_row_keeps_album_and_cover(self) -> None:
        from musyric import service
        t1, t2, l1, l2, cover = self._seed_two_tracks()
        res = service.delete_track(str(t1))
        self.assertFalse(t1.exists())
        self.assertFalse(l1.exists())
        self.assertTrue(t2.exists())
        self.assertTrue(l2.exists())
        self.assertTrue(cover.exists())
        self.assertEqual(res["collection_id"], self.CID)
        self.assertFalse(res["deleted_album"])
        self.assertEqual(len(res["deleted_paths"]), 1)
        self.assertGreater(res["freed_bytes"], 0)
        self.assertEqual(db.get_downloaded_track_keys(self.CID), {(1, 2)})

    def test_delete_last_track_cleans_cover_and_empty_album_and_artist_dirs(self) -> None:
        from musyric import service
        t1 = self.audio_file("01 - Only.m4a")
        l1 = t1.with_suffix(".lrc")
        l1.write_text("[00:01.00]only\n", encoding="utf-8")
        cover = t1.parent / "cover.jpg"
        cover.write_bytes(b"cover")
        (t1.parent / service.PARTIAL_DIR_NAME).mkdir()
        db.record_download(self.CID, "Pink Floyd", "The Wall", 1, "1979", t1.parent, 1, "Only", t1)

        res = service.delete_track(str(t1))
        self.assertTrue(res["deleted_album"])
        self.assertFalse(t1.parent.exists())
        self.assertFalse(t1.parent.parent.exists())
        self.assertEqual(db.get_all_history(sync=False), [])

    def test_delete_album_removes_all_tracks_and_prunes_empty_dirs(self) -> None:
        from musyric import service
        t1, t2, l1, l2, cover = self._seed_two_tracks()
        res = service.delete_album(self.CID)
        self.assertTrue(res["deleted_album"])
        self.assertEqual(len(res["deleted_paths"]), 2)
        self.assertFalse(t1.exists())
        self.assertFalse(t2.exists())
        self.assertFalse(l1.exists())
        self.assertFalse(l2.exists())
        self.assertFalse(cover.exists())
        self.assertFalse(t1.parent.exists())
        self.assertFalse(t1.parent.parent.exists())
        self.assertEqual(db.get_all_tracks(), [])

    def test_delete_preserves_non_music_files_and_does_not_remove_folder(self) -> None:
        from musyric import service
        t1, t2, _, _, cover = self._seed_two_tracks()
        notes = t1.parent / "notes.txt"
        notes.write_text("liner notes", encoding="utf-8")
        res = service.delete_album(self.CID)
        self.assertTrue(res["deleted_album"])
        self.assertFalse(t1.exists())
        self.assertFalse(t2.exists())
        self.assertTrue(notes.is_file())
        self.assertTrue(cover.is_file())
        self.assertTrue(t1.parent.is_dir())

    def test_delete_refuses_path_traversal_outside_music_dir_and_symlinks(self) -> None:
        from musyric import service
        outside = Path(self._tmp.name) / "outside.m4a"
        outside.write_bytes(b"secret")
        non_m4a = self.music_dir / "Pink Floyd" / "The Wall" / "cover.jpg"
        non_m4a.parent.mkdir(parents=True, exist_ok=True)
        non_m4a.write_bytes(b"img")

        for bad in (
            str(outside),
            str(self.music_dir / ".." / "outside.m4a"),
            str(non_m4a),
            "",
        ):
            with self.assertRaises(ValueError):
                service.delete_track(bad)
        self.assertTrue(outside.exists())
        self.assertTrue(non_m4a.exists())

        t1 = self.audio_file("01 - Real.m4a")
        db.record_download(self.CID, "Pink Floyd", "The Wall", 1, "1979", t1.parent, 1, "Real", t1)
        link = t1.parent / "02 - Link.m4a"
        try:
            link.symlink_to(outside)
        except OSError:
            with mock.patch.object(Path, "is_symlink", return_value=True):
                with self.assertRaises(ValueError):
                    service.delete_track(str(t1))
            self.assertTrue(t1.exists())
        else:
            with self.assertRaises(ValueError):
                service.delete_track(str(link))
            self.assertTrue(outside.exists())

    def test_delete_locked_file_returns_error_and_keeps_db_and_lrc_intact(self) -> None:
        from musyric import service
        t1, t2, l1, _, _ = self._seed_two_tracks()
        real_remove = service.os.remove

        def fail_on_t1(path, *args, **kwargs):
            if Path(path).resolve() == t1.resolve():
                raise PermissionError("locked by player")
            return real_remove(path, *args, **kwargs)

        with mock.patch.object(service.os, "remove", side_effect=fail_on_t1):
            with self.assertRaises(RuntimeError) as err:
                service.delete_track(str(t1))
        self.assertEqual(str(err.exception), service.DELETE_FILE_IN_USE)
        self.assertTrue(t1.exists())
        self.assertTrue(l1.exists())
        self.assertEqual(db.get_downloaded_track_keys(self.CID), {(1, 1), (1, 2)})

    def test_delete_refused_while_album_download_is_active(self) -> None:
        from musyric import service, sidecar
        t1, _, _, _, _ = self._seed_two_tracks()
        with self.assertRaises(RuntimeError) as err:
            service.delete_track(str(t1), is_album_busy=lambda cid: cid == self.CID)
        self.assertEqual(str(err.exception), service.DELETE_ALBUM_BUSY)
        with self.assertRaises(RuntimeError) as err2:
            service.delete_album(self.CID, is_album_busy=lambda cid: cid == self.CID)
        self.assertEqual(str(err2.exception), service.DELETE_ALBUM_BUSY)
        self.assertTrue(t1.exists())

        q = sidecar.DownloadQueue()
        album = itunes_client.AlbumInfo(self.CID, "Pink Floyd", "The Wall", "", 2, "1979")
        q._jobs.append(sidecar.Job(1, album, [(1, 1)], {}, state="running"))
        self.assertTrue(q.has_active_album(self.CID))
        self.assertFalse(q.has_active_album(self.CID + 1))

    def test_deleted_track_does_not_reappear_after_sync_from_disk_and_can_redownload(self) -> None:
        from musyric import service
        t1, _, _, _, _ = self._seed_two_tracks()
        service.delete_track(str(t1))
        snap = service.library_snapshot(sync=True)
        paths = [Path(s["path"]).resolve() for s in snap["songs"]]
        self.assertNotIn(t1.resolve(), paths)
        self.assertEqual(db.get_downloaded_track_keys(self.CID), {(1, 2)})

    def test_delete_track_matches_windows_short_or_unresolved_db_path(self) -> None:
        from musyric import service
        t1 = self.audio_file("01 - Short Path.m4a")
        short_alias = t1.parent.parent / "ALIAS~1" / t1.name
        db.record_download(self.CID, "Pink Floyd", "The Wall", 1, "1979", short_alias.parent, 1, "Short Path", short_alias)

        real_resolve = Path.resolve
        alias_norm = db._norm_path(str(short_alias))

        def fake_resolve(path_self: Path, *args, **kwargs) -> Path:
            if db._norm_path(str(path_self)) == alias_norm:
                return real_resolve(t1, *args, **kwargs)
            return real_resolve(path_self, *args, **kwargs)

        with mock.patch.object(Path, "resolve", new=fake_resolve):
            res = service.delete_track(str(t1))

        self.assertTrue(res["deleted_album"])
        self.assertFalse(t1.exists())
        self.assertEqual(db.get_all_tracks(), [])


class SidecarShutdownTests(unittest.TestCase):
    def test_shutdown_method_cancels_active_jobs_and_sets_event(self) -> None:
        from musyric import sidecar
        sidecar._shutdown_event.clear()
        job = sidecar.Job(1, itunes_client.AlbumInfo(1, "A", "B", "", 1, "2020"), [(1, 1)], {}, state="queued")
        sidecar.QUEUE._jobs.append(job)
        try:
            with mock.patch.object(sidecar, "_emit"):
                res = sidecar.METHODS["shutdown"]({})
            self.assertEqual(res, {"shutting_down": True})
            self.assertTrue(sidecar._shutdown_event.is_set())
            self.assertTrue(job.cancel.is_set())
        finally:
            sidecar._shutdown_event.clear()
            sidecar.QUEUE._jobs.clear()


if __name__ == "__main__":
    unittest.main()
