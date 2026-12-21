from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
import json
import os
from typing import Iterator, Optional

# Default output directory: ~/Music
DEFAULT_MUSIC_DIR = Path.home() / "Music"
DEFAULT_DATA_DIR = Path.home() / ".musyric"

# The server runs the engine for many users. Their folders come either from the environment of a per-user
# process (MUSYRIC_DATA_DIR / MUSYRIC_MUSIC_DIR) or, in a shared process, from user_folders() below, which
# scopes them to the current thread or task. A forced music folder wins over the saved setting, so a user
# cannot point the engine at another user's files. With neither set (desktop app) nothing changes.
_ENV_DATA_DIR = os.getenv("MUSYRIC_DATA_DIR", "").strip()
if _ENV_DATA_DIR:
    DEFAULT_DATA_DIR = Path(_ENV_DATA_DIR)


@dataclass(frozen=True)
class UserFolders:
    data_dir: Path   # history database, settings, cookies
    music_dir: Path  # downloaded albums


_user_folders: ContextVar[Optional[UserFolders]] = ContextVar("musyric_user_folders", default=None)


@contextmanager
def user_folders(data_dir: Path, music_dir: Path) -> Iterator[UserFolders]:
    """Runs the enclosed engine calls for one user (thread- and task-local; both paths must be absolute)."""
    if not data_dir.is_absolute() or not music_dir.is_absolute():
        raise ValueError("user folders must be absolute paths")
    folders = UserFolders(data_dir=data_dir, music_dir=music_dir)
    token = _user_folders.set(folders)
    try:
        yield folders
    finally:
        _user_folders.reset(token)


def data_dir() -> Path:
    """Folder for the history database, settings and cookies of the current user."""
    scoped = _user_folders.get()
    return scoped.data_dir if scoped is not None else DEFAULT_DATA_DIR


def forced_music_dir() -> Optional[Path]:
    scoped = _user_folders.get()
    if scoped is not None:
        return scoped.music_dir
    raw = os.getenv("MUSYRIC_MUSIC_DIR", "").strip()
    if not raw:
        return None
    path = Path(raw)
    if not path.is_absolute():
        raise ValueError("MUSYRIC_MUSIC_DIR must be an absolute path")
    return path

# File format settings
AUDIO_FORMAT = "m4a"
AUDIO_BITRATE = "256k"

# Naming template for tracks
TRACK_NAMING_TEMPLATE = "{track_number:02d} - {title}.{ext}"

# Settings chosen in the desktop app, stored next to the history database.
SETTINGS_FILE_NAME = "settings.json"
QUALITIES = ("128", "192", "256")  # AAC kbps passed to ffmpeg
DEFAULT_QUALITY = "256"


@dataclass(frozen=True)
class Settings:
    music_dir: Path
    quality: str


def _settings_path() -> Path:
    return data_dir() / SETTINGS_FILE_NAME


def validate_music_dir(raw: str) -> Path:
    """Accepts an existing, absolute folder that is not a drive root or the home folder itself."""
    if not raw.strip() or len(raw) > 400:
        raise ValueError("Choose a music folder.")
    path = Path(raw.strip())
    if not path.is_absolute():
        raise ValueError("The music folder must be a full path.")
    resolved = path.resolve()
    if resolved.parent == resolved:
        raise ValueError("Choose a folder inside a drive, not the drive itself.")
    if resolved == Path.home().resolve():
        raise ValueError("Choose a folder inside your home folder, not the home folder itself.")
    if not resolved.is_dir():
        raise ValueError("That folder does not exist.")
    return resolved


def load_settings() -> Settings:
    """Saved settings, falling back to the defaults for anything missing or invalid."""
    music_dir, quality = DEFAULT_MUSIC_DIR, DEFAULT_QUALITY
    try:
        data = json.loads(_settings_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    if isinstance(data, dict):
        if isinstance(data.get("music_dir"), str):
            try:
                music_dir = validate_music_dir(data["music_dir"])
            except ValueError:
                pass
        if data.get("quality") in QUALITIES:
            quality = data["quality"]
    forced = forced_music_dir()
    return Settings(music_dir=forced or music_dir, quality=quality)


def save_settings(music_dir: Optional[str] = None, quality: Optional[str] = None) -> Settings:
    current = load_settings()
    if music_dir is not None and forced_music_dir() is not None:
        raise ValueError("The music folder is managed by the server.")
    new_dir = validate_music_dir(music_dir) if music_dir is not None else current.music_dir
    if quality is not None and quality not in QUALITIES:
        raise ValueError(f"Quality must be one of {', '.join(QUALITIES)} kbps.")
    settings = Settings(music_dir=new_dir, quality=quality or current.quality)
    data_dir().mkdir(parents=True, exist_ok=True)
    part = _settings_path().with_suffix(".json.part")
    part.write_text(json.dumps({"music_dir": str(settings.music_dir), "quality": settings.quality}),
                    encoding="utf-8")
    os.replace(part, _settings_path())
    return settings


def get_output_dir() -> Path:
    """Returns the base output directory for downloaded music."""
    return load_settings().music_dir


def get_audio_quality() -> str:
    return load_settings().quality

def get_db_path() -> Path:
    """Returns the SQLite database path."""
    folder = data_dir()
    folder.mkdir(parents=True, exist_ok=True)
    return folder / "history.db"


REMOTE_MEDIA_FILE_NAME = "remote_media.json"


def remote_media_enabled() -> bool:
    """True on stateless server deployments where media files live in object storage (R2/S3)."""
    return os.getenv("MUSYRIC_REMOTE_MEDIA", "").strip() == "1"


def remote_media_path() -> Path:
    return data_dir() / REMOTE_MEDIA_FILE_NAME


def load_remote_media() -> dict:
    """Reads cached media metadata (size_bytes, has_cover, has_lyrics) keyed by POSIX relative path."""
    try:
        raw = json.loads(remote_media_path().read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (OSError, ValueError):
        return {}


def save_remote_media(entries: dict) -> None:
    folder = data_dir()
    folder.mkdir(parents=True, exist_ok=True)
    target = remote_media_path()
    part = target.with_suffix(".json.part")
    part.write_text(json.dumps(entries, separators=(",", ":"), sort_keys=True), encoding="utf-8")
    os.replace(part, target)

def get_cookies_path() -> Optional[Path]:
    """Returns path to a Netscape cookies.txt file if configured or present in the user's data folder."""
    env_path = os.getenv("MUSYRIC_COOKIES")
    if env_path:
        p = Path(env_path.strip())
        if p.is_file():
            return p

    default_cookies = data_dir() / "cookies.txt"
    if default_cookies.is_file():
        return default_cookies

    return None

def get_cookies_browser() -> Optional[str]:
    """Returns configured browser name for yt-dlp --cookies-from-browser if set."""
    browser = os.getenv("MUSYRIC_COOKIES_BROWSER")
    if browser and browser.strip():
        return browser.strip().lower()
    return None

def get_ffmpeg_location() -> Optional[Path]:
    """Folder holding a bundled ffmpeg (set by the desktop app). None means: use ffmpeg from PATH."""
    env_dir = os.getenv("MUSYRIC_FFMPEG_DIR")
    if env_dir:
        p = Path(env_dir.strip())
        if p.is_dir():
            return p
    return None
