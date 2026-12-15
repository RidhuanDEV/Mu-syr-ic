import hashlib
import os
import re
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Optional, Set, List, Dict, Any, Tuple
from . import config, utils

# (disc_number, track_number): track numbers restart on every disc of a multi-disc album.
TrackKey = Tuple[int, int]

_FILENAME_NUMBER_RE = re.compile(r"^(?:(\d+)-)?(\d+) - ")
_INITIALIZED_DB_PATH: Optional[Path] = None

_TRACKS_DDL = """
    CREATE TABLE IF NOT EXISTS {name} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        collection_id INTEGER NOT NULL,
        disc_number INTEGER NOT NULL DEFAULT 1,
        track_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        file_path TEXT NOT NULL,
        duration REAL,
        downloaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(collection_id, disc_number, track_number),
        FOREIGN KEY(collection_id) REFERENCES albums(collection_id) ON DELETE CASCADE
    )
"""

_UPSERT_ALBUM = """
    INSERT INTO albums (collection_id, artist, album, track_count, year, folder_path, last_downloaded_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(collection_id) DO UPDATE SET
        folder_path = excluded.folder_path,
        last_downloaded_at = CURRENT_TIMESTAMP
"""

_UPSERT_TRACK = """
    INSERT INTO tracks (collection_id, disc_number, track_number, title, file_path, duration, downloaded_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(collection_id, disc_number, track_number) DO UPDATE SET
        title = excluded.title,
        file_path = excluded.file_path,
        duration = COALESCE(excluded.duration, tracks.duration),
        downloaded_at = CURRENT_TIMESTAMP
"""

def get_connection() -> sqlite3.Connection:
    """Returns a SQLite connection with row_factory set. Callers must close it (use contextlib.closing)."""
    db_path = config.get_db_path()
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    return conn

def _migrate_tracks_add_disc_number(db_path: Path) -> None:
    """
    v1 -> v2: tracks were unique on (collection_id, track_number), so disc 2 track 1 overwrote disc 1 track 1.
    SQLite cannot change a UNIQUE constraint in place, so the table is rebuilt inside one transaction,
    after a consistent backup copy of the database is written next to it.
    """
    with closing(sqlite3.connect(str(db_path), isolation_level=None)) as conn:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(tracks)")}
        if not columns or "disc_number" in columns:
            return

        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        backup_path = db_path.with_name(f"{db_path.name}.bak-v1-{stamp}")
        with closing(sqlite3.connect(str(backup_path))) as backup_conn:
            conn.backup(backup_conn)

        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.execute("DROP TABLE IF EXISTS tracks_v2")
            conn.execute(_TRACKS_DDL.format(name="tracks_v2"))
            conn.execute("""
                INSERT INTO tracks_v2 (id, collection_id, disc_number, track_number, title, file_path, downloaded_at)
                SELECT id, collection_id, 1, track_number, title, file_path, downloaded_at FROM tracks
            """)
            conn.execute("DROP TABLE tracks")
            conn.execute("ALTER TABLE tracks_v2 RENAME TO tracks")
            conn.execute("COMMIT")
        except sqlite3.Error:
            conn.execute("ROLLBACK")
            raise

def _migrate_tracks_add_duration(db_path: Path) -> None:
    """v2 -> v3: cache audio duration in tracks so Library doesn't re-open every .m4a file."""
    with closing(sqlite3.connect(str(db_path))) as conn, conn:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(tracks)")}
        if columns and "duration" not in columns:
            conn.execute("ALTER TABLE tracks ADD COLUMN duration REAL")


def init_db():
    """Initializes the SQLite database schema and migrates older schemas."""
    global _INITIALIZED_DB_PATH
    db_path = config.get_db_path()
    if _INITIALIZED_DB_PATH == db_path and db_path.is_file():
        return
    _migrate_tracks_add_disc_number(db_path)
    _migrate_tracks_add_duration(db_path)
    with closing(get_connection()) as conn, conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS albums (
                collection_id INTEGER PRIMARY KEY,
                artist TEXT NOT NULL,
                album TEXT NOT NULL,
                track_count INTEGER,
                year TEXT,
                folder_path TEXT,
                last_downloaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        """)
        conn.execute(_TRACKS_DDL.format(name="tracks"))
    _INITIALIZED_DB_PATH = db_path

def record_download(
    collection_id: int,
    artist: str,
    album: str,
    track_count: int,
    year: str,
    folder_path: Path,
    track_number: int,
    title: str,
    file_path: Path,
    disc_number: int = 1,
    duration: Optional[float] = None,
):
    """Records or updates a downloaded track and its parent album in SQLite."""
    init_db()
    with closing(get_connection()) as conn, conn:
        conn.execute(_UPSERT_ALBUM, (collection_id, artist, album, track_count, year, str(folder_path)))
        conn.execute(_UPSERT_TRACK, (collection_id, disc_number, track_number, title, str(file_path), duration))

def get_album_download_status(collection_id: int, total_expected: int = 0, artist: Optional[str] = None, album: Optional[str] = None) -> Dict[str, Any]:
    """
    Returns download status for an album.
    Status dict: {"downloaded_count": int, "total_count": int, "is_complete": bool}
    Also checks if the files actually exist on disk and scans directory if not yet in DB.
    """
    init_db()
    with closing(get_connection()) as conn:
        rows = conn.execute(
            "SELECT file_path FROM tracks WHERE collection_id = ?", (collection_id,)
        ).fetchall()

    valid_downloaded = sum(1 for r in rows if Path(r["file_path"]).exists())

    # If not recorded in DB yet, check the actual filesystem directory
    if valid_downloaded == 0 and artist and album:
        album_dir = config.get_output_dir() / utils.sanitize_filename(artist) / utils.sanitize_filename(album)
        if album_dir.exists():
            valid_downloaded = len(list(album_dir.glob("*.m4a")))

    is_complete = (valid_downloaded >= total_expected and total_expected > 0)
    return {
        "downloaded_count": valid_downloaded,
        "total_count": total_expected,
        "is_complete": is_complete
    }

def get_downloaded_track_keys(collection_id: int) -> Set[TrackKey]:
    """Returns the (disc, track) keys already downloaded for this album that still exist on disk."""
    init_db()
    with closing(get_connection()) as conn:
        rows = conn.execute(
            "SELECT disc_number, track_number, file_path FROM tracks WHERE collection_id = ?",
            (collection_id,),
        ).fetchall()
    return {
        (r["disc_number"], r["track_number"])
        for r in rows
        if Path(r["file_path"]).exists()
    }

def prune_missing_files(conn: Optional[sqlite3.Connection] = None) -> Dict[str, int]:
    """Removes track rows whose audio files no longer exist on disk and prunes empty albums."""
    own_conn = conn is None
    if own_conn:
        init_db()
        conn = get_connection()

    try:
        cursor = conn.cursor()
        cursor.execute("SELECT id, file_path FROM tracks")
        rows = cursor.fetchall()

        missing_ids = [(r["id"],) for r in rows if not Path(r["file_path"]).exists()]
        if missing_ids:
            cursor.executemany("DELETE FROM tracks WHERE id = ?", missing_ids)

        cursor.execute("""
            DELETE FROM albums
            WHERE NOT EXISTS (
                SELECT 1 FROM tracks WHERE tracks.collection_id = albums.collection_id
            )
        """)
        deleted_albums = cursor.rowcount

        if own_conn:
            conn.commit()

        return {
            "deleted_tracks": len(missing_ids),
            "deleted_albums": deleted_albums,
        }
    finally:
        if own_conn:
            conn.close()

def _synthetic_collection_id(artist: str, album: str) -> int:
    """Stable id for albums found on disk only. Negative, so it never collides with a real iTunes collectionId."""
    key = f"{artist.lower().strip()}:{album.lower().strip()}".encode("utf-8")
    return -int(hashlib.md5(key, usedforsecurity=False).hexdigest()[:15], 16)

def _number_pair(tag_value: Any) -> Tuple[int, int]:
    """Reads an MP4 (number, total) pair tag such as trkn or disk."""
    if isinstance(tag_value, (tuple, list)) and tag_value:
        number = tag_value[0] or 0
        total = tag_value[1] if len(tag_value) > 1 else 0
        return int(number), int(total or 0)
    return 0, 0

def sync_from_disk():
    """Prunes missing files from SQLite and indexes any unrecorded audio files from disk."""
    init_db()
    music_dir = config.get_output_dir()

    try:
        from mutagen.mp4 import MP4
    except ImportError:
        MP4 = None

    with closing(get_connection()) as conn:
        with conn:
            prune_missing_files(conn)

            if music_dir.exists() and MP4 is not None:
                cursor = conn.cursor()
                cursor.execute("SELECT file_path FROM tracks")
                existing_paths = {
                    os.path.normcase(os.path.normpath(r["file_path"]))
                    for r in cursor.fetchall()
                }

                for m4a_file in music_dir.glob("*/*/*.m4a"):
                    norm_path = os.path.normcase(os.path.normpath(str(m4a_file)))
                    if norm_path in existing_paths:
                        continue

                    try:
                        audio = MP4(m4a_file)
                        title = str(audio.get("\xa9nam", [m4a_file.stem])[0])
                        artist = str(audio.get("\xa9ART", [m4a_file.parent.parent.name])[0])
                        album = str(audio.get("\xa9alb", [m4a_file.parent.name])[0])
                        year = str(audio.get("\xa9day", [""])[0]) if audio.get("\xa9day") else ""
                        track_number, total_tracks = _number_pair(audio.get("trkn", [(0, 0)])[0])
                        disc_number, _ = _number_pair(audio.get("disk", [(1, 1)])[0])

                        if track_number == 0:
                            # Untagged file: fall back to our own "D-NN - Title" / "NN - Title" naming.
                            name_match = _FILENAME_NUMBER_RE.match(m4a_file.name)
                            if not name_match:
                                # Without a track number it would overwrite other untagged rows; skip it.
                                continue
                            track_number = int(name_match.group(2))
                            if name_match.group(1):
                                disc_number = int(name_match.group(1))

                        disc_number = disc_number or 1

                        # Check if album already exists in DB by artist and album name
                        cursor.execute(
                            "SELECT collection_id FROM albums WHERE LOWER(artist) = ? AND LOWER(album) = ?",
                            (artist.lower(), album.lower())
                        )
                        existing_row = cursor.fetchone()
                        if existing_row:
                            cid = existing_row["collection_id"]
                        else:
                            cid = _synthetic_collection_id(artist, album)

                        cursor.execute(_UPSERT_ALBUM, (cid, artist, album, total_tracks, year, str(m4a_file.parent)))
                        length = getattr(getattr(audio, "info", None), "length", None)
                        dur = round(float(length), 1) if length else None
                        cursor.execute(_UPSERT_TRACK, (cid, disc_number, track_number, title, str(m4a_file), dur))

                        existing_paths.add(norm_path)
                    except Exception:
                        continue

def find_tracks_in_other_albums(
    artist: str,
    tracks: List[Any],
    exclude_collection_id: int,
    exclude_album: str = ""
) -> Dict[TrackKey, List[str]]:
    """Finds tracks by the same artist that already exist on disk in other albums, keyed by (disc, track)."""
    init_db()
    norm_exclude_artist = utils.normalize_artist_name(artist)
    norm_exclude_album = utils.normalize_track_title(exclude_album) if exclude_album else ""

    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT a.collection_id, a.artist, a.album, t.title, t.file_path
            FROM tracks t
            JOIN albums a ON t.collection_id = a.collection_id
        """)
        rows = cursor.fetchall()

    index: Dict[Tuple[str, str], Set[str]] = {}
    for row in rows:
        if not Path(row["file_path"]).exists():
            continue
        if row["collection_id"] == exclude_collection_id:
            continue

        row_artist_norm = utils.normalize_artist_name(row["artist"])
        if (
            norm_exclude_album
            and row_artist_norm == norm_exclude_artist
            and utils.normalize_track_title(row["album"]) == norm_exclude_album
        ):
            continue

        key = (row_artist_norm, utils.normalize_track_title(row["title"]))
        index.setdefault(key, set()).add(row["album"])

    matches: Dict[TrackKey, List[str]] = {}
    for t in tracks:
        norm_title = utils.normalize_track_title(t.title)
        if not norm_title:
            continue

        candidate_artists = {norm_exclude_artist}
        track_artist = getattr(t, "artist", None)
        if track_artist:
            candidate_artists.add(utils.normalize_artist_name(track_artist))

        matched_albums: Set[str] = set()
        for cand_artist in candidate_artists:
            found = index.get((cand_artist, norm_title))
            if found:
                matched_albums.update(found)

        if matched_albums:
            matches[(getattr(t, "disc_number", 1), t.track_number)] = sorted(matched_albums)

    return matches

def get_album_tracks(collection_id: int) -> List[Dict[str, Any]]:
    """Downloaded tracks of one album whose files still exist, in disc/track order."""
    init_db()
    with closing(get_connection()) as conn:
        rows = conn.execute(
            "SELECT disc_number, track_number, title, file_path FROM tracks WHERE collection_id = ? "
            "ORDER BY disc_number, track_number",
            (collection_id,),
        ).fetchall()
    return [dict(r) for r in rows if Path(r["file_path"]).is_file()]

def get_all_tracks() -> List[Dict[str, Any]]:
    """All downloaded tracks whose files still exist on disk, joined with album/artist metadata."""
    init_db()
    with closing(get_connection()) as conn:
        rows = conn.execute("""
            SELECT t.collection_id, a.artist, a.album, a.year, t.disc_number, t.track_number, t.title, t.file_path, t.duration
            FROM tracks t
            JOIN albums a ON t.collection_id = a.collection_id
            ORDER BY LOWER(a.artist), LOWER(a.album), t.disc_number, t.track_number
        """).fetchall()
    return [dict(r) for r in rows if Path(r["file_path"]).is_file()]

def update_track_durations(updates: List[Tuple[float, str]]) -> None:
    """Batch-persists cached track durations (in seconds) keyed by file_path."""
    if not updates:
        return
    init_db()
    with closing(get_connection()) as conn, conn:
        conn.executemany("UPDATE tracks SET duration = ? WHERE file_path = ?", updates)

def get_all_history(sync: bool = True) -> List[Dict[str, Any]]:
    """Returns all downloaded albums with their track counts from SQLite."""
    init_db()
    if sync:
        sync_from_disk()
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT a.collection_id, a.artist, a.album, a.track_count, a.year, a.folder_path, a.last_downloaded_at,
                   COUNT(t.id) as downloaded_tracks
            FROM albums a
            LEFT JOIN tracks t ON a.collection_id = t.collection_id
            GROUP BY a.collection_id
            ORDER BY a.last_downloaded_at DESC
        """)
        return [dict(r) for r in cursor.fetchall()]
