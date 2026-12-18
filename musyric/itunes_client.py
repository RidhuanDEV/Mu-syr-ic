import os
import time
import requests
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Dict, Iterator, Optional, List
from pathlib import Path
from urllib.parse import urlencode, urlsplit

@dataclass
class TrackInfo:
    title: str
    artist: str
    album: str
    track_number: int
    duration_ms: int
    year: str
    genre: str
    disc_number: int = 1
    preview_url: str = ""

class ItunesError(RuntimeError):
    pass

ITUNES_TIMEOUT = (4, 8)
# Connecting is retried: some networks (e.g. a VPS with no IPv6) sometimes fail to reach one of Apple's
# edge addresses, and the next attempt usually lands on a working one. A GET is safe to repeat.
ITUNES_CONNECT_ATTEMPTS = 3
ITUNES_RETRY_DELAYS = (0.4, 1.0)
ITUNES_NETWORK_ERROR = "Could not reach iTunes. Check your internet connection or DNS and try again."
ITUNES_TIMEOUT_ERROR = "iTunes took too long to respond. Try again."
ITUNES_RATE_LIMIT_ERROR = "iTunes is temporarily limiting requests. Wait a moment and try again."
ITUNES_SERVER_ERROR = "iTunes returned a temporary server error. Try again."

_DNS_FAILURE_MARKERS = ("getaddrinfo", "name or service not known", "name resolution", "nodename nor servname")


def _is_dns_failure(err: BaseException) -> bool:
    """True when the name could not be resolved: the device is most likely offline, so do not wait."""
    seen: List[BaseException] = []
    current: Optional[BaseException] = err
    while current is not None and current not in seen:
        seen.append(current)
        if type(current).__name__ == "NameResolutionError":
            return True
        reason = getattr(current, "reason", None)
        current = reason if isinstance(reason, BaseException) else (current.__cause__ or current.__context__)
    text = " ".join(str(e) for e in seen).lower()
    return any(marker in text for marker in _DNS_FAILURE_MARKERS)


# --- iTunes answers fetched by someone else -------------------------------------------------------------
# A server shares one IP between all its users, and Apple allows about 20 Search API calls per minute per IP.
# In server mode the phone asks iTunes itself and sends the answers along; the engine runs exactly the same
# search logic on them. When it needs an answer it was not given, it raises ItunesNeeded with the request's
# key, the phone fetches https://itunes.apple.com/<key>, and the request is repeated with that answer added.
# Without provided_responses() (desktop app, CLI) the engine asks iTunes itself, as before.

class ItunesNeeded(Exception):
    """The engine needs the iTunes answer for `key` (e.g. "search?entity=album&term=x")."""

    def __init__(self, key: str) -> None:
        super().__init__(f"iTunes answer needed: {key}")
        self.key = key


_provided: ContextVar[Optional[Dict[str, Any]]] = ContextVar("musyric_itunes_answers", default=None)
MAX_PROVIDED_TEXT = 500  # cap on any text field taken from a provided answer


def itunes_key(url: str, params: dict) -> str:
    """Stable key of an iTunes request: "<search|lookup>?<sorted query>"."""
    path = urlsplit(url).path.strip("/")
    return f"{path}?{urlencode(sorted((k, str(v)) for k, v in params.items()))}"


@contextmanager
def provided_responses(answers: Dict[str, Any]) -> Iterator[None]:
    """Serve iTunes requests from `answers` ({key: {"status": int, "body": object|null}}) in this context."""
    token = _provided.set(answers)
    try:
        yield
    finally:
        _provided.reset(token)


def _clean_item(item: Dict[str, Any]) -> Dict[str, Any]:
    return {k: (v[:MAX_PROVIDED_TEXT] if isinstance(v, str) else v) for k, v in item.items() if isinstance(k, str)}


def _from_provided(value: Any) -> Optional[dict]:
    """Same outcomes as a live request, from an answer the caller fetched (untrusted: shape is checked)."""
    if not isinstance(value, dict) or not isinstance(value.get("status"), int) or isinstance(value.get("status"), bool):
        raise ItunesError(ITUNES_SERVER_ERROR)
    status = value["status"]
    if status == 0:
        raise ItunesError(ITUNES_NETWORK_ERROR)
    if status in (403, 429):
        raise ItunesError(ITUNES_RATE_LIMIT_ERROR)
    if status >= 500:
        raise ItunesError(ITUNES_SERVER_ERROR)
    if status != 200:
        return None
    body = value.get("body")
    if not isinstance(body, dict):
        raise ItunesError(ITUNES_SERVER_ERROR)
    results = body.get("results")
    items = [_clean_item(r) for r in results if isinstance(r, dict)] if isinstance(results, list) else []
    return {"resultCount": len(items), "results": items}


def _itunes_get(url: str, params: dict) -> Optional[dict]:
    provided = _provided.get()
    if provided is not None:
        key = itunes_key(url, params)
        if key not in provided:
            raise ItunesNeeded(key)
        return _from_provided(provided[key])
    return _itunes_fetch(url, params)


def _itunes_fetch(url: str, params: dict) -> Optional[dict]:
    """Performs an iTunes API GET request. A failed connection to a resolved address is retried a few
    times; DNS failures (offline), rate limits, server errors and slow answers fail fast."""
    response = None
    for attempt in range(ITUNES_CONNECT_ATTEMPTS):
        try:
            response = requests.get(url, params=params, timeout=ITUNES_TIMEOUT)
            break
        except (requests.ConnectionError, requests.ConnectTimeout) as err:
            if attempt + 1 < ITUNES_CONNECT_ATTEMPTS and not _is_dns_failure(err):
                time.sleep(ITUNES_RETRY_DELAYS[min(attempt, len(ITUNES_RETRY_DELAYS) - 1)])
                continue
            message = ITUNES_TIMEOUT_ERROR if isinstance(err, requests.Timeout) else ITUNES_NETWORK_ERROR
            raise ItunesError(message) from err
        except requests.Timeout as err:
            raise ItunesError(ITUNES_TIMEOUT_ERROR) from err
        except requests.RequestException as err:
            raise ItunesError(ITUNES_NETWORK_ERROR) from err
    if response is None:
        raise ItunesError(ITUNES_NETWORK_ERROR)

    if response.status_code in (403, 429):
        raise ItunesError(ITUNES_RATE_LIMIT_ERROR)
    if response.status_code >= 500:
        raise ItunesError(ITUNES_SERVER_ERROR)
    if response.status_code != 200:
        return None

    try:
        return response.json()
    except ValueError as err:
        raise ItunesError(ITUNES_SERVER_ERROR) from err

@dataclass
class AlbumInfo:
    collection_id: int
    artist: str
    album: str
    cover_url_hq: str
    track_count: int
    year: str = ""


@dataclass
class SongSearchHit:
    collection_id: int
    artist: str
    album: str
    cover_url_hq: str
    track_count: int
    year: str
    title: str
    track_number: int
    disc_number: int
    duration_ms: int
    preview_url: str = ""

from thefuzz import fuzz

def get_artist_albums(artist: str) -> List[AlbumInfo]:
    """Fetches all albums by an artist from iTunes with storefront fallbacks (ID, US, default)."""
    url = "https://itunes.apple.com/search"
    
    for country in ["ID", "US", None]:
        artist_params = {
            "term": artist,
            "entity": "musicArtist",
            "limit": 10
        }
        if country:
            artist_params["country"] = country

        artist_data = _itunes_get(url, artist_params)
        if not artist_data:
            continue

        results = artist_data.get("results", [])
        if not results:
            continue

        # Find best matching artists using fuzzy ratio
        best_artists = []
        clean_artist = artist.lower().strip('. ')
        for a in results:
            aname = a.get("artistName", "").lower()
            clean_aname = aname.strip('. ')
            ratio = max(fuzz.ratio(artist.lower(), aname), fuzz.ratio(clean_artist, clean_aname))
            if ratio >= 80:
                best_artists.append((ratio, a.get("artistId")))

        best_artists.sort(key=lambda x: x[0], reverse=True)
        if not best_artists:
            best_artists = [(100, results[0].get("artistId"))]

        # Take artists matching the highest tier score
        max_score = best_artists[0][0]
        top_artist_ids = [aid for score, aid in best_artists if score >= max(80, max_score - 10)]

        albums = []
        seen_ids = set()
        for aid in top_artist_ids:
            lookup_url = "https://itunes.apple.com/lookup"
            lookup_params = {"id": aid, "entity": "album", "limit": 100}
            if country:
                lookup_params["country"] = country
            lookup_data = _itunes_get(lookup_url, lookup_params)
            if lookup_data:
                for item in lookup_data.get("results", []):
                    if item.get("wrapperType") == "collection":
                        cid = item.get("collectionId")
                        if cid and cid not in seen_ids:
                            seen_ids.add(cid)
                            albums.append(_parse_album_result(item))

        if albums:
            # Sort albums by year descending (newest first)
            albums.sort(key=lambda a: a.year, reverse=True)
            return albums

    return []


def search_albums_by_title(query: str, limit: int = 25) -> List[AlbumInfo]:
    """Searches iTunes albums directly by album title with storefront fallbacks (ID, US, default)."""
    url = "https://itunes.apple.com/search"
    for country in ["ID", "US", None]:
        params: Dict[str, Any] = {
            "term": query,
            "entity": "album",
            "attribute": "albumTerm",
            "limit": limit,
        }
        if country:
            params["country"] = country
        data = _itunes_get(url, params)
        if not data:
            continue
        albums: List[AlbumInfo] = []
        seen_ids = set()
        for item in data.get("results", []):
            if item.get("wrapperType") != "collection":
                continue
            cid = item.get("collectionId")
            if cid and cid not in seen_ids:
                seen_ids.add(cid)
                albums.append(_parse_album_result(item))
        if albums:
            return albums
    return []


def search_songs(query: str, limit: int = 25) -> List[SongSearchHit]:
    """Searches iTunes songs directly by title (or artist + title) with storefront fallbacks."""
    url = "https://itunes.apple.com/search"
    for country in ["ID", "US", None]:
        params: Dict[str, Any] = {
            "term": query,
            "entity": "song",
            "limit": limit,
        }
        if country:
            params["country"] = country
        data = _itunes_get(url, params)
        if not data:
            continue
        hits: List[SongSearchHit] = []
        seen_keys = set()
        for item in data.get("results", []):
            if item.get("wrapperType") != "track" or item.get("kind") != "song":
                continue
            cid = item.get("collectionId")
            title = item.get("trackName")
            artist = item.get("artistName")
            album = item.get("collectionName")
            track_no = item.get("trackNumber") or 0
            disc_no = item.get("discNumber") or 1
            if not cid or not title or not artist or not album or track_no <= 0:
                continue
            dedup = (int(cid), int(disc_no), int(track_no))
            if dedup in seen_keys:
                continue
            seen_keys.add(dedup)
            raw_art = item.get("artworkUrl100") or item.get("artworkUrl60") or ""
            cover_hq = raw_art.replace("100x100bb", "600x600bb").replace("60x60bb", "600x600bb") if raw_art else ""
            release_date = str(item.get("releaseDate") or "")
            year = release_date[:4] if len(release_date) >= 4 else ""
            preview = item.get("previewUrl") or ""
            hits.append(SongSearchHit(
                collection_id=int(cid),
                artist=str(artist),
                album=str(album),
                cover_url_hq=cover_hq,
                track_count=int(item.get("trackCount") or 1),
                year=year,
                title=str(title),
                track_number=int(track_no),
                disc_number=int(disc_no),
                duration_ms=int(item.get("trackTimeMillis") or 0),
                preview_url=str(preview) if isinstance(preview, str) and preview.startswith("https://") else "",
            ))
        if hits:
            return hits
    return []

def search_album(artist: str, album: str) -> Optional[AlbumInfo]:
    """Searches for an album on iTunes with fallback to fuzzy matching via artist and storefronts."""
    url = "https://itunes.apple.com/search"
    
    # Attempt 1: Direct Search with country fallbacks
    for country in ["ID", "US", None]:
        params = {
            "term": f"{artist} {album}",
            "entity": "album",
            "limit": 5
        }
        if country:
            params["country"] = country
            
        try:
            response = requests.get(url, params=params, timeout=10)
            if response.status_code == 200:
                data = response.json()
                if data.get("resultCount", 0) > 0:
                    result = data["results"][0]
                    return _parse_album_result(result)
        except Exception:
            continue
            
    # Attempt 2: Fallback to Artist Search -> Albums -> Fuzzy Match
    all_albums = get_artist_albums(artist)
    if not all_albums:
        return None
        
    # Fuzzy match the requested album name with found albums
    best_match = None
    highest_ratio = -1
    
    for alb in all_albums:
        title = alb.album
        ratio = fuzz.token_set_ratio(album.lower(), title.lower())
        if ratio > highest_ratio:
            highest_ratio = ratio
            best_match = alb
            
    if best_match and highest_ratio > 60: # Threshold
        return best_match
        
    return None

def _parse_album_result(result: dict) -> AlbumInfo:
    """Helper to parse raw iTunes API result to AlbumInfo."""
    cover_url = result.get("artworkUrl100", "")
    cover_url_hq = cover_url.replace("100x100bb", "600x600bb")
    release_date = result.get("releaseDate", "")
    year = release_date[:4] if release_date else ""
    
    return AlbumInfo(
        collection_id=result["collectionId"],
        artist=result["artistName"],
        album=result["collectionName"],
        cover_url_hq=cover_url_hq,
        track_count=result["trackCount"],
        year=year
    )

def get_tracks(collection_id: int) -> List[TrackInfo]:
    """Gets tracks for a specific album collection ID with storefront fallbacks (ID, US, default)."""
    url = "https://itunes.apple.com/lookup"
    
    for country in ["ID", "US", None]:
        params = {
            "id": collection_id,
            "entity": "song"
        }
        if country:
            params["country"] = country

        data = _itunes_get(url, params)
        if not data:
            continue

        tracks = []
        for item in data.get("results", []):
            if item.get("wrapperType") == "track" and item.get("kind") == "song":
                release_date = item.get("releaseDate", "")
                year = release_date[:4] if release_date else ""
                raw_preview = item.get("previewUrl")
                preview_url = raw_preview if isinstance(raw_preview, str) and raw_preview.startswith("https://") else ""

                track = TrackInfo(
                    title=item.get("trackName", "Unknown Title"),
                    artist=item.get("artistName", "Unknown Artist"),
                    album=item.get("collectionName", "Unknown Album"),
                    track_number=item.get("trackNumber", 0),
                    duration_ms=item.get("trackTimeMillis", 0),
                    year=year,
                    genre=item.get("primaryGenreName", "Unknown Genre"),
                    disc_number=item.get("discNumber") or 1,
                    preview_url=preview_url,
                )
                tracks.append(track)

        if tracks:
            # Track numbers restart on every disc, so order by disc first
            tracks.sort(key=lambda t: (t.disc_number, t.track_number))
            return tracks

    return []

MAX_COVER_BYTES = 10 * 1024 * 1024


def is_artwork_url(url: str) -> bool:
    """iTunes artwork is served over https from *.mzstatic.com. The album (and so this URL) can come from a
    client of the server, so anything else is refused: the engine must not fetch internal or arbitrary URLs."""
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    return parts.scheme == "https" and parts.port in (None, 443) and host.endswith(".mzstatic.com")


def download_cover_art(url: str, output_path: Path) -> bool:
    """Downloads the cover art to the specified path."""
    if not url or not is_artwork_url(url):
        return False

    # Write to a side file and rename at the end: a cut-off download must not leave a broken
    # cover.jpg behind, because the caller skips the download whenever cover.jpg exists.
    part_path = output_path.with_name(output_path.name + ".part")
    try:
        with requests.get(url, stream=True, timeout=(10, 30), allow_redirects=False) as response:
            response.raise_for_status()
            written = 0
            with open(part_path, 'wb') as f:
                for chunk in response.iter_content(chunk_size=8192):
                    written += len(chunk)
                    if written > MAX_COVER_BYTES:
                        raise OSError("cover art is too large")
                    f.write(chunk)
        os.replace(part_path, output_path)
        return True
    except (requests.RequestException, OSError):
        part_path.unlink(missing_ok=True)
        return False
