"""Desktop sidecar: JSON-lines over stdin/stdout, driven by the Tauri shell.

Request  (one line):  {"id": 1, "method": "albums", "params": {"artist": "Coldplay"}}
Response (one line):  {"id": 1, "result": ...}   or   {"id": 1, "error": "message"}
Event    (one line):  {"event": "<name>", "data": {...}}
  track             one stage of one track in a job
  download_finished summary of a finished job
  queue             snapshot of every job (sent on each change)
  settings          current settings; the Rust shell also reads it to allow the music folder for playback

Methods: ping, albums(artist), tracks(album), download(album, keys, urls?), cancel(job_id?),
queue, history, settings, set_settings(music_dir?, quality?), library_tracks(collection_id), lyrics(path).
No network port is opened, so nothing else on the machine can drive the downloader.
"""
import json
import logging
import os
import queue
import sys
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

from . import config, db, service
from .itunes_client import AlbumInfo, get_tracks

_PROTO = sys.stdout


def _redirect_stdio() -> None:
    """Keep a private copy of real stdout for protocol lines and point fd 1 at stderr so
    library code and ffmpeg cannot corrupt the JSON-lines stream."""
    global _PROTO
    # newline="\n": no "\r\n" translation on Windows; the Tauri shell plugin also splits lines on "\r".
    _PROTO = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1, newline="\n")
    os.dup2(2, 1)
    sys.stdout = sys.stderr

log = logging.getLogger("musyric.sidecar")
_write_lock = threading.Lock()
_shutdown_event = threading.Event()
MAX_LINE = 1_000_000
MAX_QUEUED_JOBS = 50
YOUTUBE_HOSTS = {"www.youtube.com", "youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"}

Key = Tuple[int, int]


def _emit(message: Dict[str, Any]) -> None:
    line = json.dumps(message, ensure_ascii=False)
    with _write_lock:
        _PROTO.write(line + "\n")
        _PROTO.flush()


def _require_str(params: Dict[str, Any], name: str, max_len: int = 200) -> str:
    value = params.get(name)
    if not isinstance(value, str) or not value.strip() or len(value) > max_len:
        raise ValueError(f"{name} must be a non-empty string of at most {max_len} characters")
    return value.strip()


def _require_int(params: Dict[str, Any], name: str) -> int:
    value = params.get(name)
    if not isinstance(value, int) or isinstance(value, bool):
        raise ValueError(f"{name} must be an integer")
    return value


def _parse_keys(raw: Any) -> List[Key]:
    if not isinstance(raw, list) or not raw:
        raise ValueError("keys must be a non-empty list of [disc, track] pairs")
    keys = []
    for item in raw:
        if (not isinstance(item, list) or len(item) != 2
                or not all(isinstance(n, int) and not isinstance(n, bool) and n >= 0 for n in item)):
            raise ValueError("each key must be [disc, track] with non-negative integers")
        keys.append((item[0], item[1]))
    return keys


def validate_youtube_url(raw: Any) -> str:
    """Only https YouTube links reach yt-dlp, so a pasted link cannot point it at another site or a file."""
    if not isinstance(raw, str) or len(raw) > 300:
        raise ValueError("Paste a YouTube link.")
    url = raw.strip()
    parts = urlsplit(url)
    if parts.scheme != "https" or (parts.hostname or "").lower() not in YOUTUBE_HOSTS:
        raise ValueError("Paste a link that starts with https://www.youtube.com/ or https://youtu.be/.")
    return url


def _parse_urls(raw: Any, keys: List[Key]) -> Dict[Key, str]:
    """{"<disc>-<track>": "https://..."} for tracks the user matched by hand."""
    if raw is None:
        return {}
    if not isinstance(raw, dict) or len(raw) > len(keys):
        raise ValueError("urls must map selected tracks to YouTube links")
    urls: Dict[Key, str] = {}
    for name, value in raw.items():
        disc, _, track = str(name).partition("-")
        if not (disc.isdigit() and track.isdigit()) or (int(disc), int(track)) not in keys:
            raise ValueError("urls must only name selected tracks")
        urls[(int(disc), int(track))] = validate_youtube_url(value)
    return urls


@dataclass
class Job:
    job_id: int
    album: AlbumInfo
    keys: List[Key]
    urls: Dict[Key, str]
    state: str = "queued"  # queued -> running -> finished | cancelled
    finished: int = 0
    cancel: threading.Event = field(default_factory=threading.Event)

    def view(self) -> Dict[str, Any]:
        return {"job_id": self.job_id, "collection_id": self.album.collection_id, "album": self.album.album,
                "artist": self.album.artist, "total": len(self.keys), "finished": self.finished,
                "state": self.state}


class DownloadQueue:
    """Runs jobs one at a time on a single worker thread, in the order they were added."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._jobs: List[Job] = []
        self._pending: "queue.Queue[Job]" = queue.Queue()
        self._next_id = 1
        self._worker: Optional[threading.Thread] = None

    def snapshot(self) -> List[Dict[str, Any]]:
        with self._lock:
            return [j.view() for j in self._jobs]

    def _publish(self) -> None:
        _emit({"event": "queue", "data": self.snapshot()})

    def busy(self) -> bool:
        with self._lock:
            return any(j.state in ("queued", "running") for j in self._jobs)

    def has_active_album(self, collection_id: int) -> bool:
        with self._lock:
            return any(
                j.state in ("queued", "running") and j.album.collection_id == collection_id
                for j in self._jobs
            )

    busy_collection = has_active_album

    def add(self, album: AlbumInfo, keys: List[Key], urls: Dict[Key, str]) -> Dict[str, Any]:
        with self._lock:
            active = [j for j in self._jobs if j.state in ("queued", "running")]
            if len(active) >= MAX_QUEUED_JOBS:
                raise RuntimeError("The download queue is full. Wait for some albums to finish.")
            # Keep finished jobs visible, but only the most recent ones.
            self._jobs = active + [j for j in self._jobs if j not in active][-20:]
            job = Job(self._next_id, album, keys, urls)
            self._next_id += 1
            self._jobs.append(job)
            position = len(active)
            if self._worker is None or not self._worker.is_alive():
                self._worker = threading.Thread(target=self._run, daemon=True)
                self._worker.start()
        self._pending.put(job)
        self._publish()
        return {"job_id": job.job_id, "position": position}

    def cancel(self, job_id: Optional[int]) -> Dict[str, Any]:
        with self._lock:
            targets = [j for j in self._jobs if j.state in ("queued", "running")
                       and (job_id is None or j.job_id == job_id)]
            for job in targets:
                job.cancel.set()
                if job.state == "queued":
                    job.state = "cancelled"
        self._publish()
        return {"cancelling": [j.job_id for j in targets]}

    def _run(self) -> None:
        while True:
            job = self._pending.get()
            with self._lock:
                if job.state == "cancelled":
                    continue
                job.state = "running"
            self._publish()
            _run_job(job)
            with self._lock:
                job.state = "cancelled" if job.cancel.is_set() else "finished"
            self._publish()


def _run_job(job: Job) -> None:
    album = job.album
    summary: Dict[str, Any] = {"job_id": job.job_id, "collection_id": album.collection_id, "done": 0,
                               "skipped": 0, "not_found": 0, "failed": 0, "cancelled": False, "error": None}
    try:
        tracks = get_tracks(album.collection_id)
        if not tracks:
            raise RuntimeError("iTunes returned no tracks for this album")
        wanted = set(job.keys)
        selected = [t for t in tracks if (t.disc_number, t.track_number) in wanted]
        layout = service.prepare_album(album, tracks)
        for index, track in enumerate(selected):
            if job.cancel.is_set():
                summary["cancelled"] = True
                break
            key = (track.disc_number, track.track_number)
            base = {"job_id": job.job_id, "collection_id": album.collection_id, "disc": key[0],
                    "track": key[1], "title": track.title, "index": index, "total": len(selected)}

            def on_stage(stage: str, detail: Optional[str] = None, base: Dict[str, Any] = base) -> None:
                _emit({"event": "track", "data": {**base, "stage": stage, "detail": detail}})

            def on_progress(progress: Dict[str, Any], base: Dict[str, Any] = base) -> None:
                _emit({"event": "track", "data": {**base, "stage": "downloading", "detail": None, "progress": progress}})

            outcome = service.download_track(layout, track, on_stage, url=job.urls.get(key), on_progress=on_progress)
            summary[outcome] += 1
            job.finished += 1
            QUEUE._publish()
        summary["folder"] = str(layout.album_dir)
    except Exception as err:  # report every failure to the UI instead of dying silently
        log.exception("download failed")
        summary["error"] = str(err)
    finally:
        _emit({"event": "download_finished", "data": summary})


QUEUE = DownloadQueue()


def _download(params: Dict[str, Any]) -> Dict[str, Any]:
    album_dict = params.get("album")
    if not isinstance(album_dict, dict):
        raise ValueError("album must be an object")
    album = service.album_from_dict(album_dict)
    keys = _parse_keys(params.get("keys"))
    return QUEUE.add(album, keys, _parse_urls(params.get("urls"), keys))


def _tracks(params: Dict[str, Any]) -> Any:
    album = params.get("album")
    if not isinstance(album, dict):
        raise ValueError("album must be an object")
    return service.list_tracks(service.album_from_dict(album))


def _cancel(params: Dict[str, Any]) -> Dict[str, Any]:
    job_id = params.get("job_id")
    if job_id is not None and (not isinstance(job_id, int) or isinstance(job_id, bool)):
        raise ValueError("job_id must be an integer")
    return QUEUE.cancel(job_id)


def _publish_settings() -> Dict[str, Any]:
    data = service.settings_dict()
    try:
        Path(data["music_dir"]).mkdir(parents=True, exist_ok=True)
    except OSError as err:
        log.warning("could not create music folder %s: %s", data["music_dir"], err)
    _emit({"event": "settings", "data": data})
    return data


def _set_settings(params: Dict[str, Any]) -> Dict[str, Any]:
    music_dir = params.get("music_dir")
    quality = params.get("quality")
    if music_dir is not None and not isinstance(music_dir, str):
        raise ValueError("music_dir must be a string")
    if quality is not None and not isinstance(quality, str):
        raise ValueError("quality must be a string")
    if music_dir is not None and QUEUE.busy():
        raise RuntimeError("Wait for the downloads to finish before changing the music folder.")
    config.save_settings(music_dir=music_dir, quality=quality)
    return _publish_settings()


def _shutdown(_params: Dict[str, Any]) -> Dict[str, Any]:
    QUEUE.cancel(None)
    _shutdown_event.set()
    return {"shutting_down": True}


METHODS: Dict[str, Callable[[Dict[str, Any]], Any]] = {
    "ping": lambda _p: {"pong": True},
    "shutdown": _shutdown,
    "albums": lambda p: service.list_albums(_require_str(p, "artist")),
    "search_albums": lambda p: service.list_albums_by_title(_require_str(p, "query")),
    "search_songs": lambda p: service.list_songs_by_query(_require_str(p, "query")),
    "tracks": _tracks,
    "download": _download,
    "cancel": _cancel,
    "queue": lambda _p: QUEUE.snapshot(),
    "history": lambda _p: service.library_albums(),
    "settings": lambda _p: _publish_settings(),
    "set_settings": _set_settings,
    "library_tracks": lambda p: service.library_tracks(_require_int(p, "collection_id")),
    "library_all_tracks": lambda _p: service.library_all_tracks(),
    "library_snapshot": lambda _p: service.library_snapshot(),
    "lyrics": lambda p: service.read_lyrics(_require_str(p, "path", max_len=1000)),
    "save_lyrics": lambda p: service.save_lyrics(_require_str(p, "path", max_len=1000), _require_str(p, "text", max_len=60_000)),
    "save_lyrics_offset": lambda p: service.save_lyrics_offset(_require_str(p, "path", max_len=1000), _require_int(p, "offset_ms")),
    "refetch_lyrics": lambda p: service.refetch_lyrics(_require_str(p, "path", max_len=1000)),
    "delete_track": lambda p: service.delete_track(_require_str(p, "path", max_len=1000), is_album_busy=QUEUE.has_active_album),
    "delete_album": lambda p: service.delete_album(_require_int(p, "collection_id"), is_album_busy=QUEUE.has_active_album),
    "check_update": lambda p: service.check_update(_require_str(p, "current_version", max_len=40)),
}


def _handle(line: str) -> None:
    request_id: Any = None
    try:
        if len(line) > MAX_LINE:
            raise ValueError("request too large")
        request = json.loads(line)
        if not isinstance(request, dict):
            raise ValueError("request must be an object")
        request_id = request.get("id")
        method = METHODS.get(request.get("method"))
        if method is None:
            raise ValueError("unknown method")
        params = request.get("params") or {}
        if not isinstance(params, dict):
            raise ValueError("params must be an object")
        _emit({"id": request_id, "result": method(params)})
    except Exception as err:
        log.warning("request failed: %s", err)
        _emit({"id": request_id, "error": str(err)})


def main() -> None:
    _redirect_stdio()
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    logging.basicConfig(stream=sys.stderr, level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    db.init_db()
    _publish_settings()  # before "ready", so the shell allows the music folder before the UI plays anything
    _emit({"event": "ready", "data": {}})
    # Each request runs on its own thread so a slow iTunes lookup never blocks "cancel".
    for raw in sys.stdin:
        line = raw.strip()
        if line:
            threading.Thread(target=_handle, args=(line,), daemon=True).start()
            if '"shutdown"' in line:
                _shutdown_event.wait(timeout=0.5)
                break
        if _shutdown_event.is_set():
            break
    if _shutdown_event.is_set():
        worker = QUEUE._worker
        if worker is not None and worker.is_alive():
            worker.join(timeout=0.5)


if __name__ == "__main__":
    main()
