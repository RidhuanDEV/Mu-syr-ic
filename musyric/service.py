"""UI-free download engine shared by the terminal app (downloader.py) and the desktop sidecar (sidecar.py)."""
import os
import re
import time
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Protocol, Tuple

import requests

from . import config, db, utils
from .itunes_client import (
    AlbumInfo, TrackInfo, download_cover_art, get_artist_albums, get_tracks,
    search_albums_by_title, search_songs,
)
from .lyrics_client import fetch_lyrics
from .metadata import embed_metadata
from .youtube_client import DURATION_TOLERANCE_S, SearchError, download_audio, search_track

class StageCallback(Protocol):
    """Receives each stage of a track, in order. Final stages: skipped, done, not_found, failed.

    `detail` is a short human-readable note: the reason for "failed", or a warning on "done".
    """

    def __call__(self, stage: str, detail: Optional[str] = None) -> None: ...


PARTIAL_DIR_NAME = ".musyric-partial"
UNCERTAIN_MATCH = "Uncertain YouTube match. Listen to check it is the right song."
LENGTH_MISMATCH = "The audio length differs from the album version, so synced lyrics may be off."
FILE_IN_USE = "Could not replace the file because it is currently in use. Stop playback and try again."


def _audio_seconds(path: Path) -> Optional[float]:
    try:
        from mutagen.mp4 import MP4
        return float(MP4(str(path)).info.length)
    except Exception:
        return None


def _short_reason(err: Exception) -> str:
    text = " ".join(str(err).split())
    return text[:200] or type(err).__name__


@dataclass
class AlbumLayout:
    album: AlbumInfo
    tracks: List[TrackInfo]
    album_dir: Path
    cover_path: Path
    total_discs: int

    @property
    def multi_disc(self) -> bool:
        return self.total_discs > 1

    def path_for(self, track: TrackInfo) -> Path:
        return self.album_dir / utils.track_filename(
            track.track_number, track.title, config.AUDIO_FORMAT,
            disc_number=track.disc_number, multi_disc=self.multi_disc,
        )

    def label_for(self, track: TrackInfo) -> str:
        return f"{track.disc_number}-{track.track_number:02d}" if self.multi_disc else f"{track.track_number:02d}"

    def tracks_on_disc(self, disc_number: int) -> int:
        return sum(1 for t in self.tracks if t.disc_number == disc_number)


def album_dir_for(album: AlbumInfo) -> Path:
    return config.get_output_dir() / utils.sanitize_filename(album.artist) / utils.sanitize_filename(album.album)


def prepare_album(album: AlbumInfo, tracks: List[TrackInfo]) -> AlbumLayout:
    """Creates the album folder and fetches the cover once. `tracks` must be non-empty."""
    album_dir = utils.ensure_dir(album_dir_for(album))
    cover_path = album_dir / "cover.jpg"
    if not cover_path.exists():
        download_cover_art(album.cover_url_hq, cover_path)
    return AlbumLayout(album, tracks, album_dir, cover_path, max(t.disc_number for t in tracks))


def _record(layout: AlbumLayout, track: TrackInfo, file_path: Path, duration: Optional[float] = None) -> None:
    a = layout.album
    db.record_download(
        collection_id=a.collection_id, artist=a.artist, album=a.album, track_count=a.track_count,
        year=a.year, folder_path=layout.album_dir, track_number=track.track_number, title=track.title,
        file_path=file_path, disc_number=track.disc_number, duration=duration,
    )


def download_track(layout: AlbumLayout, track: TrackInfo, on_stage: StageCallback,
                   url: Optional[str] = None,
                   on_progress: Optional[Callable[[Dict[str, Any]], None]] = None) -> str:
    """Downloads, tags and records one track. Returns the final stage.

    `url` skips the YouTube search and downloads that video instead (the user picked it). It also
    replaces an existing file, which is how the user fixes a wrong match.
    """
    file_path = layout.path_for(track)
    if file_path.exists() and url is None:
        actual_s = _audio_seconds(file_path)
        _record(layout, track, file_path, duration=round(actual_s, 1) if actual_s is not None else None)
        on_stage("skipped")
        return "skipped"

    duration_s = track.duration_ms // 1000 if track.duration_ms else None
    warning: Optional[str] = None
    trim_offtopic = False
    if url is None:
        on_stage("searching")
        try:
            match = search_track(layout.album.artist, track.title, expected_duration_s=duration_s)
        except SearchError as err:
            on_stage("failed", f"YouTube search failed: {_short_reason(err)}")
            return "failed"
        if match is None:
            on_stage("not_found", "YouTube search returned no results for this title.")
            return "not_found"
        url = match.url
        if not match.confident:
            warning = UNCERTAIN_MATCH
        # Longer than the album: likely a video with an intro or skit; cut its non-music parts.
        trim_offtopic = match.duration_diff is not None and match.duration_diff > DURATION_TOLERANCE_S

    on_stage("downloading")
    # Download beside the album, then move into place: an interrupted download never leaves a
    # half file under the final name (which the next run would skip as "already on disk").
    # The folder is one level deeper than sync_from_disk and the album "*.m4a" counts look.
    partial_dir = utils.ensure_dir(layout.album_dir / PARTIAL_DIR_NAME)
    partial_path = partial_dir / file_path.name
    dl_kwargs: Dict[str, Any] = {"trim_offtopic": trim_offtopic}
    if on_progress is not None:
        dl_kwargs["on_progress"] = on_progress
    if not download_audio(url, partial_path, **dl_kwargs) or not partial_path.is_file():
        on_stage("failed", "Download failed. YouTube may be asking for sign-in cookies; see the log.")
        return "failed"
    try:
        os.replace(partial_path, file_path)
    except OSError:
        on_stage("failed", FILE_IN_USE)
        return "failed"
    try:
        partial_dir.rmdir()  # only succeeds when empty; leftover .part files let yt-dlp resume
    except OSError:
        pass

    # Lyrics must fit the audio we actually have, so match them on the file's real length.
    actual_s = _audio_seconds(file_path)
    if actual_s is not None and duration_s and abs(actual_s - duration_s) > DURATION_TOLERANCE_S:
        warning = LENGTH_MISMATCH
    on_stage("lyrics")
    lyrics = fetch_lyrics(track_name=track.title, artist_name=layout.album.artist, album_name=layout.album.album,
                          duration_s=round(actual_s) if actual_s else duration_s)

    on_stage("tagging")
    embed_metadata(
        file_path=file_path, track=track, cover_path=layout.cover_path,
        total_tracks=layout.tracks_on_disc(track.disc_number), total_discs=layout.total_discs,
        plain_lyrics=lyrics.plain_lyrics, synced_lyrics=lyrics.synced_lyrics,
        album_artist=layout.album.artist,
    )
    _record(layout, track, file_path, duration=round(actual_s, 1) if actual_s is not None else None)
    on_stage("done", warning)
    time.sleep(1)  # be gentle with YouTube between tracks
    return "done"


# ---- Plain-data views for the desktop sidecar ----

def album_to_dict(album: AlbumInfo) -> Dict[str, Any]:
    return asdict(album)


def album_from_dict(data: Dict[str, Any]) -> AlbumInfo:
    """Builds an AlbumInfo from untrusted JSON, checking every field's type."""
    def field(name: str, kind: type) -> Any:
        value = data.get(name)
        if not isinstance(value, kind) or isinstance(value, bool):
            raise ValueError(f"album.{name} must be {kind.__name__}")
        return value
    return AlbumInfo(
        collection_id=field("collection_id", int), artist=field("artist", str), album=field("album", str),
        cover_url_hq=field("cover_url_hq", str), track_count=field("track_count", int), year=field("year", str),
    )


def list_albums(artist: str) -> List[Dict[str, Any]]:
    albums = get_artist_albums(artist)
    db.sync_from_disk()
    result = []
    for a in albums:
        status = db.get_album_download_status(a.collection_id, a.track_count, artist=a.artist, album=a.album)
        result.append({**album_to_dict(a), "downloaded_count": status["downloaded_count"],
                       "is_complete": status["is_complete"]})
    return result


def list_albums_by_title(query: str) -> List[Dict[str, Any]]:
    albums = search_albums_by_title(query)
    db.sync_from_disk()
    result = []
    for a in albums:
        status = db.get_album_download_status(a.collection_id, a.track_count, artist=a.artist, album=a.album)
        result.append({**album_to_dict(a), "downloaded_count": status["downloaded_count"],
                       "is_complete": status["is_complete"]})
    return result


def list_songs_by_query(query: str) -> List[Dict[str, Any]]:
    hits = search_songs(query)
    db.sync_from_disk()
    downloaded_by_cid: Dict[int, set[Tuple[int, int]]] = {}
    result = []
    for h in hits:
        if h.collection_id not in downloaded_by_cid:
            downloaded_by_cid[h.collection_id] = db.get_downloaded_track_keys(h.collection_id)
        key = (h.disc_number, h.track_number)
        result.append({
            **asdict(h),
            "downloaded": key in downloaded_by_cid[h.collection_id],
        })
    return result


def list_tracks(album: AlbumInfo) -> Optional[List[Dict[str, Any]]]:
    """Track list with download state; None when iTunes returns no tracks."""
    tracks = get_tracks(album.collection_id)
    if not tracks:
        return None
    db.sync_from_disk()
    downloaded = db.get_downloaded_track_keys(album.collection_id)
    elsewhere = db.find_tracks_in_other_albums(album.artist, tracks, album.collection_id, album.album)
    multi_disc = max(t.disc_number for t in tracks) > 1
    album_dir = album_dir_for(album)
    result = []
    for t in tracks:
        key = (t.disc_number, t.track_number)
        path = album_dir / utils.track_filename(t.track_number, t.title, config.AUDIO_FORMAT,
                                                disc_number=t.disc_number, multi_disc=multi_disc)
        result.append({
            **asdict(t),
            "downloaded": key in downloaded or path.exists(),
            "also_in": elsewhere.get(key, []),
        })
    return result


def settings_dict() -> Dict[str, Any]:
    s = config.load_settings()
    return {"music_dir": str(s.music_dir), "quality": s.quality, "qualities": list(config.QUALITIES)}


def _path_in_music_dir(path: Path, root: Optional[Path] = None) -> bool:
    base = (root or config.get_output_dir()).resolve()
    try:
        return path.resolve().is_relative_to(base)
    except OSError:
        return False


def _track_seconds(mp4_cls: Any, path: Path) -> Optional[float]:
    if mp4_cls is None:
        return None
    try:
        return round(float(mp4_cls(str(path)).info.length), 1)
    except Exception:
        return None


def library_snapshot(sync: bool = True) -> Dict[str, Any]:
    """Albums and all playable tracks inside the active music folder, fetched in one sync + query pass."""
    if sync:
        db.sync_from_disk()
    root = config.get_output_dir().resolve()
    entries = db.get_all_history(sync=False)
    rows = db.get_all_tracks()

    mp4_cls = None
    backfill: List[tuple[float, str]] = []
    counts_by_cid: Dict[int, int] = {}
    songs: List[Dict[str, Any]] = []

    for r in rows:
        path = Path(r["file_path"])
        if not _path_in_music_dir(path, root):
            continue
        cid = r["collection_id"]
        counts_by_cid[cid] = counts_by_cid.get(cid, 0) + 1

        duration = r.get("duration")
        if duration is None:
            if mp4_cls is None:
                try:
                    from mutagen.mp4 import MP4
                    mp4_cls = MP4
                except ImportError:
                    mp4_cls = False
            if mp4_cls:
                duration = _track_seconds(mp4_cls, path)
                if duration is not None:
                    backfill.append((duration, r["file_path"]))

        cover = path.parent / "cover.jpg"
        songs.append({
            "collection_id": cid,
            "artist": r["artist"],
            "album": r["album"],
            "year": (str(r["year"])[:4] or None) if r["year"] else None,
            "duration": duration,
            "disc": r["disc_number"],
            "track": r["track_number"],
            "title": r["title"],
            "path": str(path),
            "cover": str(cover) if cover.is_file() else None,
            "has_lyrics": path.with_suffix(".lrc").is_file(),
            "size_bytes": _safe_file_size(path),
        })

    if backfill:
        db.update_track_durations(backfill)

    albums = [
        {**entry, "downloaded_tracks": counts_by_cid[entry["collection_id"]]}
        for entry in entries
        if counts_by_cid.get(entry["collection_id"], 0) > 0
    ]
    return {"albums": albums, "songs": songs}


def library_albums() -> List[Dict[str, Any]]:
    """Downloaded albums that have at least one playable track inside the active music folder."""
    return library_snapshot()["albums"]


def library_tracks(collection_id: int) -> List[Dict[str, Any]]:
    """Playable tracks of a downloaded album inside the active music folder, with cover when present."""
    root = config.get_output_dir().resolve()
    rows = db.get_album_tracks(collection_id)
    result = []
    for r in rows:
        path = Path(r["file_path"])
        if not _path_in_music_dir(path, root):
            continue
        cover = path.parent / "cover.jpg"
        result.append({
            "disc": r["disc_number"], "track": r["track_number"], "title": r["title"], "path": str(path),
            "cover": str(cover) if cover.is_file() else None,
            "has_lyrics": path.with_suffix(".lrc").is_file(),
        })
    return result


def library_all_tracks() -> List[Dict[str, Any]]:
    """All playable tracks inside the active music folder across every album."""
    return library_snapshot()["songs"]


MAX_LYRICS_BYTES = 512 * 1024
MAX_OFFSET_MS = 30_000
_LRC_TIMESTAMP = re.compile(r"^\s*\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]", re.MULTILINE)
_OFFSET_LINE_RE = re.compile(r"^\s*\[offset:\s*[+-]?\d+\s*\]\r?\n?", re.IGNORECASE | re.MULTILINE)
_TRACK_PREFIX_RE = re.compile(r"^(?:\d+-)?\d+\s*-\s*")


def _inside_music_dir(raw: str) -> Path:
    """Resolves a path from the UI and refuses anything outside the music folder or not an m4a file."""
    root = config.get_output_dir().resolve()
    path = Path(raw).resolve()
    if path.suffix.lower() != f".{config.AUDIO_FORMAT}" or not path.is_relative_to(root) or not path.is_file():
        raise ValueError("That track is not in your music folder.")
    return path


def _safe_file_size(path: Path) -> int:
    try:
        return path.stat().st_size if path.is_file() else 0
    except OSError:
        return 0


def _cleanup_empty_album_dirs(album_dir: Path, music_root: Path) -> Tuple[int, bool]:
    """Removes cover art and empty album/artist directories when no audio files remain.
    Never uses recursive deletion and never removes music_root itself."""
    freed = 0
    try:
        resolved_album = album_dir.resolve()
        resolved_root = music_root.resolve()
    except OSError:
        return (0, False)
    if resolved_album == resolved_root or not resolved_album.is_relative_to(resolved_root):
        return (0, False)
    if not resolved_album.is_dir():
        return (0, True)

    remaining_audio = any(resolved_album.glob(f"*.{config.AUDIO_FORMAT}"))
    if remaining_audio:
        return (0, False)

    for cover_name in ("cover.jpg", "cover.jpeg", "cover.png"):
        cover = resolved_album / cover_name
        if cover.is_file():
            freed += _safe_file_size(cover)
            try:
                cover.unlink()
            except OSError:
                pass

    partial = resolved_album / PARTIAL_DIR_NAME
    if partial.is_dir():
        try:
            partial.rmdir()
        except OSError:
            pass

    try:
        resolved_album.rmdir()
    except OSError:
        pass

    artist_dir = resolved_album.parent
    if artist_dir != resolved_root and artist_dir.is_relative_to(resolved_root):
        try:
            artist_dir.rmdir()
        except OSError:
            pass

    return (freed, True)


def delete_track(raw_path: str) -> Dict[str, Any]:
    """Deletes a single downloaded track (.m4a + companion .lrc), updates SQLite, and cleans empty album dirs."""
    path = _inside_music_dir(raw_path)
    root = config.get_output_dir().resolve()
    freed = _safe_file_size(path)
    try:
        path.unlink()
    except OSError as err:
        raise RuntimeError(FILE_IN_USE) from err

    lrc = path.with_suffix(".lrc")
    if lrc.is_file() and lrc.resolve().is_relative_to(root):
        freed += _safe_file_size(lrc)
        try:
            lrc.unlink()
        except OSError:
            pass

    extra_freed, album_empty = _cleanup_empty_album_dirs(path.parent, root)
    freed += extra_freed
    album_removed = db.delete_track_by_path(path) or album_empty
    return {
        "deleted": True,
        "path": str(path),
        "freed_bytes": freed,
        "album_removed": album_removed,
    }


def delete_album(collection_id: int) -> Dict[str, Any]:
    """Deletes every downloaded track in an album inside the active music folder, updates SQLite, and cleans dirs."""
    root = config.get_output_dir().resolve()
    rows = db.get_album_tracks(collection_id)
    if not rows:
        db.delete_album_records(collection_id)
        return {"deleted_tracks": 0, "freed_bytes": 0, "album_removed": True}

    deleted_tracks = 0
    freed = 0
    album_dirs: set[Path] = set()
    first_error: Optional[OSError] = None

    for row in rows:
        candidate = Path(row["file_path"])
        try:
            resolved = candidate.resolve()
        except OSError:
            continue
        if resolved.suffix.lower() != f".{config.AUDIO_FORMAT}" or not resolved.is_relative_to(root):
            continue
        album_dirs.add(resolved.parent)
        if not resolved.is_file():
            continue
        size = _safe_file_size(resolved)
        try:
            resolved.unlink()
        except OSError as err:
            if first_error is None:
                first_error = err
            continue
        deleted_tracks += 1
        freed += size
        lrc = resolved.with_suffix(".lrc")
        if lrc.is_file() and lrc.resolve().is_relative_to(root):
            freed += _safe_file_size(lrc)
            try:
                lrc.unlink()
            except OSError:
                pass

    album_removed = False
    for album_dir in album_dirs:
        extra_freed, emptied = _cleanup_empty_album_dirs(album_dir, root)
        freed += extra_freed
        if emptied:
            album_removed = True

    if first_error is not None:
        db.prune_missing_files()
        if deleted_tracks == 0:
            raise RuntimeError(FILE_IN_USE) from first_error
    else:
        db.delete_album_records(collection_id)
        album_removed = True

    return {
        "deleted_tracks": deleted_tracks,
        "freed_bytes": freed,
        "album_removed": album_removed,
    }


def read_lyrics(raw_path: str) -> Dict[str, Optional[str]]:
    """Synced lyrics from the .lrc beside the track, else plain lyrics from the .lrc or the m4a tag."""
    path = _inside_music_dir(raw_path)
    lrc = path.with_suffix(".lrc")
    text: Optional[str] = None
    if lrc.is_file() and lrc.stat().st_size <= MAX_LYRICS_BYTES:
        text = lrc.read_text(encoding="utf-8", errors="replace")
    if text and _LRC_TIMESTAMP.search(text):
        return {"synced": text, "plain": None}
    if text and text.strip():
        return {"synced": None, "plain": text}
    try:
        from mutagen.mp4 import MP4
        tag = MP4(path).get("\xa9lyr")
    except Exception:
        tag = None
    plain = str(tag[0]) if tag else None
    if plain and _LRC_TIMESTAMP.search(plain):
        return {"synced": plain, "plain": None}
    return {"synced": None, "plain": plain}


def _write_lrc_atomic(lrc_path: Path, text: str) -> None:
    part = lrc_path.with_name(lrc_path.name + ".part")
    with open(part, "w", encoding="utf-8", newline="\n") as f:
        f.write(text.rstrip() + "\n")
    os.replace(part, lrc_path)


def save_lyrics(raw_path: str, text: str) -> Dict[str, Optional[str]]:
    """Saves user-supplied .lrc or plain lyrics beside a track inside the music folder."""
    path = _inside_music_dir(raw_path)
    if not isinstance(text, str):
        raise ValueError("Lyrics text must be a string.")
    cleaned = text.strip()
    if not cleaned:
        raise ValueError("That lyrics file is empty.")
    if len(cleaned.encode("utf-8")) > MAX_LYRICS_BYTES:
        raise ValueError("Lyrics file is too large.")
    _write_lrc_atomic(path.with_suffix(".lrc"), cleaned)
    return read_lyrics(str(path))


def save_lyrics_offset(raw_path: str, offset_ms: int) -> Dict[str, Optional[str]]:
    """Bakes the [offset:+/-ms] tag into the track's .lrc file (or removes it when 0)."""
    path = _inside_music_dir(raw_path)
    if isinstance(offset_ms, bool) or not isinstance(offset_ms, int) or not (-MAX_OFFSET_MS <= offset_ms <= MAX_OFFSET_MS):
        raise ValueError("Offset must be between -30000 and 30000 ms.")
    synced = read_lyrics(str(path))["synced"]
    if not synced:
        raise ValueError("This track has no synced lyrics to adjust.")
    body = _OFFSET_LINE_RE.sub("", synced).lstrip("\r\n")
    updated = f"[offset:{offset_ms:+d}]\n{body}" if offset_ms != 0 else body
    _write_lrc_atomic(path.with_suffix(".lrc"), updated)
    return read_lyrics(str(path))


def refetch_lyrics(raw_path: str) -> Dict[str, Optional[str]]:
    """Re-queries online lyrics providers for an existing downloaded track and saves if found."""
    path = _inside_music_dir(raw_path)
    artist = path.parent.parent.name
    album = path.parent.name
    title = _TRACK_PREFIX_RE.sub("", path.stem)
    duration_s: Optional[int] = None
    audio = None
    try:
        from mutagen.mp4 import MP4
        audio = MP4(path)
        title = str(audio.get("\xa9nam", [title])[0])
        artist = str(audio.get("\xa9ART", [artist])[0])
        album = str(audio.get("\xa9alb", [album])[0])
        if getattr(audio, "info", None) and getattr(audio.info, "length", None):
            duration_s = round(float(audio.info.length))
    except Exception:
        audio = None

    lyrics = fetch_lyrics(track_name=title, artist_name=artist, album_name=album, duration_s=duration_s)
    lrc_text = lyrics.synced_lyrics or lyrics.plain_lyrics
    if lrc_text:
        _write_lrc_atomic(path.with_suffix(".lrc"), lrc_text)
        tag_text = lyrics.plain_lyrics or lyrics.synced_lyrics
        if audio is not None and tag_text:
            try:
                audio["\xa9lyr"] = tag_text
                audio.save()
            except Exception:
                pass
    return read_lyrics(str(path))


GITHUB_REPO = "ilhamdsofyan/Mu-syr-ic"
GITHUB_RELEASES_API = f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest"
GITHUB_RELEASES_PAGE = f"https://github.com/{GITHUB_REPO}/releases"
UPDATE_CHECK_FAILED = "Could not check for updates. Check your internet connection and try again."


def _parse_version(raw: str) -> Tuple[int, ...]:
    cleaned = raw.strip().lstrip("vV").split("-", 1)[0].split("+", 1)[0]
    if not cleaned:
        return ()
    parts = cleaned.split(".")
    try:
        return tuple(int(p) for p in parts)
    except ValueError:
        return ()


def check_update(current_version: str) -> Dict[str, Any]:
    """Opt-in check against GitHub latest release without downloading or forcing installation."""
    try:
        resp = requests.get(
            GITHUB_RELEASES_API,
            headers={
                "Accept": "application/vnd.github+json",
                "User-Agent": f"Mu(syr)ic/{current_version}",
            },
            timeout=(4, 8),
        )
    except requests.RequestException as err:
        raise RuntimeError(UPDATE_CHECK_FAILED) from err

    if resp.status_code == 404:
        return {
            "current_version": current_version,
            "latest_version": current_version,
            "has_update": False,
            "release_url": GITHUB_RELEASES_PAGE,
            "download_url": None,
        }
    if resp.status_code != 200:
        raise RuntimeError(UPDATE_CHECK_FAILED)

    try:
        data = resp.json()
    except ValueError as err:
        raise RuntimeError(UPDATE_CHECK_FAILED) from err
    if not isinstance(data, dict):
        raise RuntimeError(UPDATE_CHECK_FAILED)

    tag = str(data.get("tag_name") or "").strip()
    latest = tag.lstrip("vV") or current_version

    cur_v = _parse_version(current_version)
    lat_v = _parse_version(latest)
    has_update = False
    if cur_v and lat_v:
        width = max(len(cur_v), len(lat_v))
        cur_padded = cur_v + (0,) * (width - len(cur_v))
        lat_padded = lat_v + (0,) * (width - len(lat_v))
        has_update = lat_padded > cur_padded

    raw_release_url = data.get("html_url")
    release_url = raw_release_url if isinstance(raw_release_url, str) and raw_release_url.startswith(GITHUB_RELEASES_PAGE) else GITHUB_RELEASES_PAGE

    download_url: Optional[str] = None
    assets = data.get("assets")
    if isinstance(assets, list):
        for asset in assets:
            if not isinstance(asset, dict):
                continue
            name = str(asset.get("name") or "")
            browser_url = asset.get("browser_download_url")
            if name.lower().endswith(".exe") and isinstance(browser_url, str) and browser_url.startswith(GITHUB_RELEASES_PAGE):
                download_url = browser_url
                break

    return {
        "current_version": current_version,
        "latest_version": latest,
        "has_update": has_update,
        "release_url": release_url,
        "download_url": download_url,
    }
