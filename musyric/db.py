import hashlib
import os
import re
import sqlite3
import threading
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Optional, Set, List, Dict, Any, Tuple
from . import config, utils

# (disc_number, track_number): track numbers restart on every disc of a multi-disc album.
TrackKey = Tuple[int, int]

_FILENAME_NUMBER_RE = re.compile(r"^(?:(\d+)-)?(\d+) - ")
# Databases whose schema is ready. A shared server process serves many users, so it is a set, guarded by a lock.
_initialized_db_paths: Set[Path] = set()
_init_lock = threading.Lock()


def _norm_path(raw: str) -> str:
    return os.path.normcase(os.path.normpath(raw))


def _canonical_norm(raw: str) -> str:
    try:
        return _norm_path(str(Path(raw).resolve()))
    except OSError:
        return _norm_path(raw)


def _merge_album_into(conn: sqlite3.Connection, source_cid: int, target_cid: int) -> None:
    """Moves non-duplicate tracks from source_cid into target_cid and removes source_cid."""
    if source_cid == target_cid:
        return
    target_rows = conn.execute(
        "SELECT disc_number, track_number, file_path FROM tracks WHERE collection_id = ?",
        (target_cid,),
    ).fetchall()
    existing_keys = {(r["disc_number"], r["track_number"]) for r in target_rows}
    existing_paths = {_norm_path(r["file_path"]) for r in target_rows}

    src_rows = conn.execute(
        "SELECT id, disc_number, track_number, file_path FROM tracks WHERE collection_id = ?",
        (source_cid,),
    ).fetchall()
    for r in src_rows:
        key = (r["disc_number"], r["track_number"])
        norm = _norm_path(r["file_path"])
        if key not in existing_keys and norm not in existing_paths:
            conn.execute("UPDATE tracks SET collection_id = ? WHERE id = ?", (target_cid, r["id"]))
            existing_keys.add(key)
            existing_paths.add(norm)

    conn.execute("DELETE FROM tracks WHERE collection_id = ?", (source_cid,))
    conn.execute("DELETE FROM albums WHERE collection_id = ?", (source_cid,))


def dedupe_albums_by_folder(conn: sqlite3.Connection) -> int:
    """Merges split album rows that point to the exact same folder on disk. Returns merged count."""
    rows = conn.execute("""
        SELECT a.collection_id, a.artist, a.album, a.track_count, a.folder_path, COUNT(t.id) AS cnt
        FROM albums a
        LEFT JOIN tracks t ON t.collection_id = a.collection_id
        WHERE a.folder_path IS NOT NULL AND a.folder_path != ''
        GROUP BY a.collection_id
    """).fetchall()

    groups: Dict[str, List[sqlite3.Row]] = {}
    for row in rows:
        groups.setdefault(_norm_path(row["folder_path"]), []).append(row)

    merged = 0
    for group in groups.values():
        if len(group) < 2:
            continue
        folder_artist = Path(group[0]["folder_path"]).parent.name.strip().lower()
        canonical = max(
            group,
            key=lambda r: (
                r["artist"].strip().lower() == folder_artist,
                r["collection_id"] > 0,
                r["cnt"],
                r["track_count"] or 0,
                r["collection_id"],
            ),
        )
        for dup in group:
            if dup["collection_id"] != canonical["collection_id"]:
                _merge_album_into(conn, dup["collection_id"], canonical["collection_id"])
                merged += 1
    return merged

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
    db_path = config.get_db_path()
    if db_path in _initialized_db_paths and db_path.is_file():
        return
    with _init_lock:
        if db_path in _initialized_db_paths and db_path.is_file():
            return
        _create_schema(db_path)
        _initialized_db_paths.add(db_path)


def _create_schema(db_path: Path) -> None:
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
        norm_dir = _norm_path(str(folder_path))
        others = conn.execute(
            "SELECT collection_id, folder_path FROM albums WHERE collection_id != ? AND folder_path IS NOT NULL AND folder_path != ''",
            (collection_id,),
        ).fetchall()
        for row in others:
            if _norm_path(row["folder_path"]) == norm_dir:
                _merge_album_into(conn, row["collection_id"], collection_id)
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

    keep_remote = config.remote_media_enabled()
    valid_downloaded = sum(1 for r in rows if keep_remote or Path(r["file_path"]).exists())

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
    keep_remote = config.remote_media_enabled()
    return {
        (r["disc_number"], r["track_number"])
        for r in rows
        if keep_remote or Path(r["file_path"]).exists()
    }

def prune_missing_files(conn: Optional[sqlite3.Connection] = None) -> Dict[str, int]:
    """Removes track rows whose audio files no longer exist on disk and prunes empty albums."""
    if config.remote_media_enabled():
        return {"deleted_tracks": 0, "deleted_albums": 0}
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
            dedupe_albums_by_folder(conn)

            if music_dir.exists() and MP4 is not None:
                cursor = conn.cursor()
                cursor.execute("SELECT file_path FROM tracks")
                existing_paths = {
                    _norm_path(r["file_path"])
                    for r in cursor.fetchall()
                }
                folder_to_cid: Dict[str, int] = {
                    _norm_path(r["folder_path"]): r["collection_id"]
                    for r in conn.execute(
                        "SELECT collection_id, folder_path FROM albums WHERE folder_path IS NOT NULL AND folder_path != ''"
                    ).fetchall()
                }

                for m4a_file in music_dir.glob("*/*/*.m4a"):
                    norm_path = _norm_path(str(m4a_file))
                    if norm_path in existing_paths:
                        continue

                    try:
                        audio = MP4(m4a_file)
                        title = str(audio.get("\xa9nam", [m4a_file.stem])[0])
                        raw_aart = audio.get("aART")
                        album_artist = (
                            str(raw_aart[0]).strip()
                            if raw_aart and str(raw_aart[0]).strip()
                            else m4a_file.parent.parent.name
                        )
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

                        norm_folder = _norm_path(str(m4a_file.parent))
                        if norm_folder in folder_to_cid:
                            cid = folder_to_cid[norm_folder]
                        else:
                            cursor.execute(
                                "SELECT collection_id FROM albums WHERE LOWER(artist) = ? AND LOWER(album) = ?",
                                (album_artist.lower(), album.lower())
                            )
                            existing_row = cursor.fetchone()
                            cid = existing_row["collection_id"] if existing_row else _synthetic_collection_id(album_artist, album)
                            folder_to_cid[norm_folder] = cid

                        cursor.execute(_UPSERT_ALBUM, (cid, album_artist, album, total_tracks, year, str(m4a_file.parent)))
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

    keep_remote = config.remote_media_enabled()
    index: Dict[Tuple[str, str], Set[str]] = {}
    for row in rows:
        if not keep_remote and not Path(row["file_path"]).exists():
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
            "SELECT disc_number, track_number, title, file_path, duration FROM tracks WHERE collection_id = ? "
            "ORDER BY disc_number, track_number",
            (collection_id,),
        ).fetchall()
    keep_remote = config.remote_media_enabled()
    return [dict(r) for r in rows if keep_remote or Path(r["file_path"]).is_file()]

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
    keep_remote = config.remote_media_enabled()
    return [dict(r) for r in rows if keep_remote or Path(r["file_path"]).is_file()]

def update_track_durations(updates: List[Tuple[float, str]]) -> None:
    """Batch-persists cached track durations (in seconds) keyed by file_path."""
    if not updates:
        return
    init_db()
    with closing(get_connection()) as conn, conn:
        conn.executemany("UPDATE tracks SET duration = ? WHERE file_path = ?", updates)


def delete_track_by_path(file_path: Path) -> bool:
    """Removes a single track row matching file_path and prunes its parent album if empty.
    Returns True if the parent album was also removed."""
    init_db()
    raw_target = _norm_path(str(file_path))
    resolved_target = _canonical_norm(str(file_path))
    targets = {raw_target, resolved_target}
    with closing(get_connection()) as conn, conn:
        rows = conn.execute("SELECT id, collection_id, file_path FROM tracks").fetchall()
        matched_ids = [
            (r["id"],)
            for r in rows
            if _norm_path(r["file_path"]) in targets or _canonical_norm(r["file_path"]) == resolved_target
        ]
        if matched_ids:
            conn.executemany("DELETE FROM tracks WHERE id = ?", matched_ids)
        cur = conn.execute("""
            DELETE FROM albums
            WHERE NOT EXISTS (
                SELECT 1 FROM tracks WHERE tracks.collection_id = albums.collection_id
            )
        """)
        return cur.rowcount > 0


def delete_album_records(collection_id: int) -> bool:
    """Removes all track rows and the album row for collection_id. Returns True if an album row was removed."""
    init_db()
    with closing(get_connection()) as conn, conn:
        conn.execute("DELETE FROM tracks WHERE collection_id = ?", (collection_id,))
        cur = conn.execute("DELETE FROM albums WHERE collection_id = ?", (collection_id,))
        return cur.rowcount > 0


def get_track_by_path(file_path: Path) -> Optional[Dict[str, Any]]:
    """Returns the matching track row for an audio file path, or None."""
    init_db()
    raw_target = _norm_path(str(file_path))
    resolved_target = _canonical_norm(str(file_path))
    targets = {raw_target, resolved_target}
    with closing(get_connection()) as conn:
        rows = conn.execute(
            "SELECT id, collection_id, disc_number, track_number, title, file_path FROM tracks"
        ).fetchall()
    for r in rows:
        if _norm_path(r["file_path"]) in targets:
            return dict(r)
    for r in rows:
        if _canonical_norm(r["file_path"]) == resolved_target:
            return dict(r)
    return None


def get_album_tracks_full(collection_id: int) -> List[Dict[str, Any]]:
    """Returns all track rows recorded for an album, including entries whose files are missing on disk."""
    init_db()
    with closing(get_connection()) as conn:
        rows = conn.execute(
            "SELECT id, collection_id, disc_number, track_number, title, file_path "
            "FROM tracks WHERE collection_id = ? ORDER BY disc_number, track_number",
            (collection_id,),
        ).fetchall()
    return [dict(r) for r in rows]


def delete_tracks_by_ids(track_ids: List[int], collection_ids: Optional[List[int]] = None) -> Dict[str, int]:
    """Deletes the given track ids and removes any affected albums left without tracks."""
    init_db()
    deleted_tracks = 0
    deleted_albums = 0
    with closing(get_connection()) as conn, conn:
        if track_ids:
            placeholders = ",".join("?" for _ in track_ids)
            cur = conn.execute(f"DELETE FROM tracks WHERE id IN ({placeholders})", tuple(track_ids))
            deleted_tracks = cur.rowcount
        if collection_ids:
            c_placeholders = ",".join("?" for _ in collection_ids)
            cur = conn.execute(
                f"""
                DELETE FROM albums
                WHERE collection_id IN ({c_placeholders})
                  AND NOT EXISTS (
                      SELECT 1 FROM tracks WHERE tracks.collection_id = albums.collection_id
                  )
                """,
                tuple(collection_ids),
            )
            deleted_albums = cur.rowcount
        else:
            cur = conn.execute("""
                DELETE FROM albums
                WHERE NOT EXISTS (
                    SELECT 1 FROM tracks WHERE tracks.collection_id = albums.collection_id
                )
            """)
            deleted_albums = cur.rowcount
    return {"deleted_tracks": deleted_tracks, "deleted_albums": deleted_albums}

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
