"""Server worker: runs ONE request for ONE user, then exits.

The Go server starts `python -m musyric.worker` per request with MUSYRIC_DATA_DIR and MUSYRIC_MUSIC_DIR set to
that user's folders, writes one JSON line to stdin and reads JSON lines from stdout:

  Request:  {"method": "download", "params": {...}}
  Events:   {"event": "track", "data": {...}}            (download only, one per stage of a track)
  Final:    {"result": ...}  or  {"error": "message"}     (always the last line; exit code 0 or 1)

With --serve the worker stays up for quick requests (everything except downloads), one per line:

  Request:  {"id": 7, "method": "albums", "params": {...}}
  Answer:   {"id": 7, "result": ...}  or  {"id": 7, "error": "message"}

It ends when stdin closes. One serving worker belongs to one user (the folders come from its environment), so
users never share a process. Downloads keep their own process: cancelling one is stopping that process.

Paths in requests and results are relative to the user's music folder (forward slashes), so the server never
handles absolute paths and a client cannot name a file outside its own folder. Cancelling a download is
stopping the process: partial files stay in .musyric-partial and the next run resumes them.
"""
import json
import logging
import sys
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Dict, List, Optional

from . import config, db, service, sidecar
from .itunes_client import get_tracks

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
        return {k: (to_relative(v, root) if k in PATH_KEYS and isinstance(v, str) else _relativize(v, root))
                for k, v in data.items()}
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
    for index, track in enumerate(selected):
        key = (track.disc_number, track.track_number)
        base = {"disc": key[0], "track": key[1], "title": track.title, "index": index, "total": len(selected)}

        def on_stage(stage: str, detail: Optional[str] = None, base: Dict[str, Any] = base) -> None:
            sidecar._emit({"event": "track", "data": {**base, "stage": stage, "detail": detail}})

        outcome = service.download_track(layout, track, on_stage, url=urls.get(key))
        summary[outcome] += 1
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
        "settings": lambda _p: service.settings_dict(),
        "set_quality": _set_quality,
    }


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
        result = _relativize(method(params), root)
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


def serve() -> None:
    """Answers request lines until stdin closes (the server closes it when the user has been idle)."""
    for raw in sys.stdin:
        line = raw.strip()
        if line:
            sidecar._emit(_answer(line, allow_download=False))


def main() -> None:
    sidecar._redirect_stdio()
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    logging.basicConfig(stream=sys.stderr, level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    db.init_db()
    if "--serve" in sys.argv[1:]:
        serve()
        return
    sys.exit(run(sys.stdin.readline().strip()))


if __name__ == "__main__":
    main()
