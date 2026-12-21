"""Server worker: runs ONE request for ONE user, then exits.

The Go server starts `python -m musyric.worker` per request with MUSYRIC_DATA_DIR and MUSYRIC_MUSIC_DIR set to
that user's folders, writes one JSON line to stdin and reads JSON lines from stdout:

  Request:  {"method": "download", "params": {...}}
  Events:   {"event": "track", "data": {...}}            (download only, one per stage of a track)
  Final:    {"result": ...}  or  {"error": "message"}     (always the last line; exit code 0 or 1)

With --serve one long-lived worker serves every user for quick requests (everything except downloads):

  Request:  {"id": 7, "user": {"data_dir": "/data/<uid>/engine", "music_dir": "/data/<uid>/music"},
             "method": "albums", "params": {...}}
  Answer:   {"id": 7, "result": ...}  or  {"id": 7, "error": "message"}

Each request runs in a worker thread inside config.user_folders() for its user, so users never see each
other's folders; requests of different users run in parallel, one user's requests run in turn. Both folders
must lie inside MUSYRIC_USERS_ROOT (the server's data folder). It ends when stdin closes. Downloads keep their
own process: cancelling one is stopping that process.

Paths in requests and results are relative to the user's music folder (forward slashes), so the server never
handles absolute paths and a client cannot name a file outside its own folder. Cancelling a download is
stopping the process: partial files stay in .musyric-partial and the next run resumes them.
"""
import json
import logging
import os
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Dict, List, Optional

from . import config, db, service, sidecar
from .itunes_client import ItunesNeeded, get_tracks, provided_responses

log = logging.getLogger("musyric.worker")
PATH_KEYS = ("path", "cover", "folder", "folder_path", "file_path")


def _music_root() -> Path:
    forced = config.forced_music_dir()
    if forced is None:
        raise RuntimeError("MUSYRIC_MUSIC_DIR is not set")
    return forced


def to_relative(value: Optional[str], root: Path) -> Optional[str]:
    """Absolute path inside the music folder -> relative POSIX path; anything else -> None."""
    if not value:
        return None
    try:
        return Path(value).resolve().relative_to(root.resolve()).as_posix()
    except (OSError, ValueError):
        return None


def to_absolute(raw: Any, root: Path) -> str:
    """Relative path from the server -> absolute path; refuses absolute paths and '..' parts."""
    if not isinstance(raw, str) or not raw.strip() or len(raw) > 1000:
        raise ValueError("path must be a non-empty relative path")
    rel = PurePosixPath(raw.strip())
    if rel.is_absolute() or ".." in rel.parts or "\\" in raw or ":" in raw:
        raise ValueError("path must stay inside the music folder")
    return str(root.joinpath(*rel.parts))


def _relativize(data: Any, root: Path) -> Any:
    if isinstance(data, list):
        return [_relativize(item, root) for item in data]
    if isinstance(data, dict):
        out: Dict[str, Any] = {}
        for k, v in data.items():
            if k in PATH_KEYS and isinstance(v, str):
                out[k] = to_relative(v, root)
            elif k == "deleted_paths" and isinstance(v, list):
                rels = [to_relative(item, root) if isinstance(item, str) else None for item in v]
                out[k] = [r for r in rels if r is not None]
            else:
                out[k] = _relativize(v, root)
        return out
    return data


def _download(params: Dict[str, Any]) -> Dict[str, Any]:
    album_dict = params.get("album")
    if not isinstance(album_dict, dict):
        raise ValueError("album must be an object")
    album = service.album_from_dict(album_dict)
    keys = sidecar._parse_keys(params.get("keys"))
    urls = sidecar._parse_urls(params.get("urls"), keys)
    tracks = get_tracks(album.collection_id)
    if not tracks:
        raise RuntimeError("iTunes returned no tracks for this album")
    wanted = set(keys)
    selected = [t for t in tracks if (t.disc_number, t.track_number) in wanted]
    layout = service.prepare_album(album, tracks)
    summary: Dict[str, Any] = {"done": 0, "skipped": 0, "not_found": 0, "failed": 0}
    consecutive_failed = 0
    for index, track in enumerate(selected):
        key = (track.disc_number, track.track_number)
        base = {"disc": key[0], "track": key[1], "title": track.title, "index": index, "total": len(selected)}

        def on_stage(stage: str, detail: Optional[str] = None, base: Dict[str, Any] = base) -> None:
            sidecar._emit({"event": "track", "data": {**base, "stage": stage, "detail": detail}})

        def on_progress(progress: Dict[str, Any], base: Dict[str, Any] = base) -> None:
            sidecar._emit({"event": "track", "data": {**base, "stage": "downloading", "detail": None, "progress": progress}})

        outcome = service.download_track(layout, track, on_stage, url=urls.get(key), on_progress=on_progress)
        summary[outcome] += 1
        if outcome == "failed":
            consecutive_failed += 1
            if consecutive_failed >= 2 and summary["done"] == 0 and summary["skipped"] == 0:
                raise RuntimeError(
                    "Downloads failed consecutively (YouTube may be blocking this server's IP or asking for cookies). Stopped early."
                )
        else:
            consecutive_failed = 0
    summary["folder"] = str(layout.album_dir)
    return summary


def _set_quality(params: Dict[str, Any]) -> Dict[str, Any]:
    quality = params.get("quality")
    if not isinstance(quality, str):
        raise ValueError("quality must be a string")
    config.save_settings(quality=quality)
    return service.settings_dict()


def _methods(root: Path) -> Dict[str, Callable[[Dict[str, Any]], Any]]:
    def path_param(p: Dict[str, Any]) -> str:
        return to_absolute(p.get("path"), root)

    return {
        "albums": lambda p: service.list_albums(sidecar._require_str(p, "artist")),
        "search_albums": lambda p: service.list_albums_by_title(sidecar._require_str(p, "query")),
        "search_songs": lambda p: service.list_songs_by_query(sidecar._require_str(p, "query")),
        "tracks": sidecar._tracks,
        "download": _download,
        "history": lambda _p: service.library_albums(),
        "library_tracks": lambda p: service.library_tracks(sidecar._require_int(p, "collection_id")),
        "library_all_tracks": lambda _p: service.library_all_tracks(),
        "library_snapshot": lambda _p: service.library_snapshot(),
        "lyrics": lambda p: service.read_lyrics(path_param(p)),
        "save_lyrics": lambda p: service.save_lyrics(path_param(p), sidecar._require_str(p, "text", max_len=60_000)),
        "save_lyrics_offset": lambda p: service.save_lyrics_offset(path_param(p), sidecar._require_int(p, "offset_ms")),
        "refetch_lyrics": lambda p: service.refetch_lyrics(path_param(p)),
        "delete_track": lambda p: service.delete_track(path_param(p)),
        "delete_album": lambda p: service.delete_album(sidecar._require_int(p, "collection_id")),
        "settings": lambda _p: service.settings_dict(),
        "set_quality": _set_quality,
    }


MAX_ITUNES_ANSWERS = 40


def _call_with_itunes(name: Any, method: Callable[[Dict[str, Any]], Any], params: Dict[str, Any]) -> Any:
    """Runs `method`; with params["itunes"] (answers the phone fetched) the engine asks no one else, and a
    missing answer comes back as {"itunes_needed": [key]} so the phone can fetch it and ask again."""
    answers = params.get("itunes")
    if answers is None:
        return method(params)
    if not isinstance(answers, dict) or len(answers) > MAX_ITUNES_ANSWERS or not all(isinstance(k, str) for k in answers):
        raise ValueError("itunes must be an object of at most 40 answers")
    try:
        with provided_responses(answers):
            return method(params)
    except ItunesNeeded as need:
        if name == "download":
            raise RuntimeError("The album's track list from iTunes is missing. Open the album again.") from need
        return {"itunes_needed": [need.key]}


def _answer(line: str, allow_download: bool) -> Dict[str, Any]:
    """Runs one request line; returns {"result": ...} or {"error": ...} (plus the request's id, if any)."""
    request_id: Any = None
    try:
        if len(line) > sidecar.MAX_LINE:
            raise ValueError("request too large")
        request = json.loads(line)
        if not isinstance(request, dict):
            raise ValueError("request must be an object")
        request_id = request.get("id")
        root = _music_root()
        root.mkdir(parents=True, exist_ok=True)
        name = request.get("method")
        if name == "download" and not allow_download:
            raise ValueError("downloads run in their own process")
        method = _methods(root).get(name)
        if method is None:
            raise ValueError("unknown method")
        params = request.get("params") or {}
        if not isinstance(params, dict):
            raise ValueError("params must be an object")
        result = _relativize(_call_with_itunes(name, method, params), root)
        if isinstance(result, dict) and "music_dir" in result:
            result = {k: v for k, v in result.items() if k != "music_dir"}
        answer: Dict[str, Any] = {"result": result}
    except Exception as err:  # the server shows this text to the user, so keep it short and path-free
        log.warning("request failed: %s", err)
        answer = {"error": " ".join(str(err).split())[:300] or type(err).__name__}
    if request_id is not None:
        answer["id"] = request_id
    return answer


def run(line: str) -> int:
    answer = _answer(line, allow_download=True)
    sidecar._emit(answer)
    return 0 if "result" in answer else 1


class _UserLocks:
    """One lock per user: a user's requests run in turn (they share a database and a settings file)."""

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._locks: Dict[Path, threading.Lock] = {}

    def of(self, data_dir: Path) -> threading.Lock:
        with self._guard:
            return self._locks.setdefault(data_dir, threading.Lock())


def _users_root() -> Path:
    raw = os.getenv("MUSYRIC_USERS_ROOT", "").strip()
    if not raw or not Path(raw).is_absolute():
        raise RuntimeError("MUSYRIC_USERS_ROOT must be an absolute path")
    return Path(raw).resolve()


def _folders_of(request: Dict[str, Any], users_root: Path) -> config.UserFolders:
    """The request's user folders: absolute, siblings, named engine/music, inside the users root."""
    user = request.get("user")
    if not isinstance(user, dict):
        raise ValueError("user folders are required")
    data_raw, music_raw = user.get("data_dir"), user.get("music_dir")
    if not isinstance(data_raw, str) or not isinstance(music_raw, str):
        raise ValueError("user folders are required")
    data, music = Path(data_raw), Path(music_raw)
    if not data.is_absolute() or not music.is_absolute() or ".." in data.parts or ".." in music.parts:
        raise ValueError("user folders must be absolute")
    base = data.parent.resolve()
    if base.parent != users_root or music.parent.resolve() != base or data.name != "engine" or music.name != "music":
        raise ValueError("user folders are outside the server's data folder")
    return config.UserFolders(data_dir=base / "engine", music_dir=base / "music")


def _serve_one(line: str, users_root: Path, locks: _UserLocks) -> None:
    request_id: Any = None
    try:
        request = json.loads(line)
        if not isinstance(request, dict):
            raise ValueError("request must be an object")
        request_id = request.get("id")
        folders = _folders_of(request, users_root)
    except Exception as err:
        log.warning("request refused: %s", err)
        answer: Dict[str, Any] = {"error": " ".join(str(err).split())[:300] or type(err).__name__}
        if request_id is not None:
            answer["id"] = request_id
        sidecar._emit(answer)
        return
    with locks.of(folders.data_dir), config.user_folders(folders.data_dir, folders.music_dir):
        try:
            db.init_db()
        except Exception as err:  # reported with the request's id below
            log.warning("database not ready: %s", err)
        sidecar._emit(_answer(line, allow_download=False))


def serve(threads: int = 8) -> None:
    """Shared mode: answers request lines for every user until stdin closes."""
    users_root = _users_root()
    locks = _UserLocks()
    with ThreadPoolExecutor(max_workers=threads, thread_name_prefix="musyric") as pool:
        for raw in sys.stdin:
            line = raw.strip()
            if line:
                pool.submit(_serve_one, line, users_root, locks)


def main() -> None:
    sidecar._redirect_stdio()
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    logging.basicConfig(stream=sys.stderr, level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    if "--serve" in sys.argv[1:]:
        serve(int(os.getenv("MUSYRIC_SERVE_THREADS", "8") or 8))
        return
    db.init_db()
    sys.exit(run(sys.stdin.readline().strip()))


if __name__ == "__main__":
    main()
