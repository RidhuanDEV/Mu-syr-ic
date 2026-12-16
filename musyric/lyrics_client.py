import os
import re
import urllib.parse
from dataclasses import dataclass
from typing import Optional

import requests

USER_AGENT = "Musyric/0.1.1 (https://github.com/ilhamdsofyan/Mu-syr-ic)"

@dataclass
class LyricsData:
    plain_lyrics: Optional[str] = None
    synced_lyrics: Optional[str] = None

# Synced lyrics are timed to one recording. LRCLIB's own /get matching allows about 2 s; a result
# further off is a different edit (radio, live, extended) whose timestamps will drift.
SYNC_TOLERANCE_S = 3
_LRC_TS_RE = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")


def _synced_span_fits(synced: str, duration_s: Optional[int]) -> bool:
    """Reject empty, truncated, or overlong LRC files whose timestamps mismatch the audio length."""
    times = [
        int(m.group(1)) * 60 + int(m.group(2)) + (float(f"0.{m.group(3)}") if m.group(3) else 0.0)
        for m in _LRC_TS_RE.finditer(synced)
    ]
    if not times:
        return False
    if not duration_s or duration_s < 60 or len(times) < 5:
        return True
    max_ts = max(times)
    if max_ts > duration_s + 15:
        return False
    if max_ts < duration_s * 0.65 and (duration_s - max_ts) > 45:
        return False
    return True


def _from_result(data: dict, duration_s: Optional[int]) -> Optional[LyricsData]:
    """LyricsData from one LRCLIB record, keeping synced lyrics only when its length fits the audio."""
    plain = data.get("plainLyrics")
    synced = data.get("syncedLyrics")
    length = data.get("duration")
    if synced and duration_s and isinstance(length, (int, float)) and abs(length - duration_s) > SYNC_TOLERANCE_S:
        synced = None
    if synced and not _synced_span_fits(synced, duration_s):
        synced = None
    if not plain and not synced:
        return None
    return LyricsData(plain_lyrics=plain, synced_lyrics=synced)


_EDITION_PAREN_RE = re.compile(
    r'[\(\[](?:'
    r'(?:feat|ft)\.?\s+.*?'
    r'|(?:\d{4}\s+)?remaster(?:ed)?(?:\s+version)?'
    r'|(?:\d{4}\s+)?remake(?:\s+version)?'
    r'|acoustic(?:\s+version)?'
    r'|radio\s+edit'
    r'|single\s+version'
    r'|album\s+version'
    r'|new\s+version'
    r'|original\s+version'
    r'|deluxe(?:\s+edition)?'
    r'|bonus\s+track'
    r'|official.*?'
    r'|explicit|clean|mono|stereo'
    r'|from\s+".*?"'
    r')[\)\]]',
    flags=re.IGNORECASE,
)
_EDITION_DASH_RE = re.compile(
    r'\s+-\s+.*?(?:remaster|remake|acoustic|radio\s+edit|single\s+version|album\s+version|bonus\s+track|version).*$',
    flags=re.IGNORECASE,
)


def clean_track_title(title: str) -> str:
    """Strip common noise and edition tags from track titles that may prevent lyrics lookup."""
    t = _EDITION_PAREN_RE.sub('', title)
    t = _EDITION_DASH_RE.sub('', t)
    return ' '.join(t.split()).strip(' .-_')


def _fetch_lyrics_ovh(track_name: str, artist_name: str) -> Optional[str]:
    """Plain-lyrics fallback via lyrics.ovh when LRCLIB has no match."""
    artist_q = urllib.parse.quote(artist_name.strip(), safe='')
    track_q = urllib.parse.quote(track_name.strip(), safe='')
    if not artist_q or not track_q:
        return None
    try:
        resp = requests.get(
            f"https://api.lyrics.ovh/v1/{artist_q}/{track_q}",
            headers={"User-Agent": USER_AGENT},
            timeout=5,
        )
        if resp.status_code == 200:
            text = resp.json().get("lyrics")
            if isinstance(text, str) and text.strip():
                return text.strip()
    except Exception:
        pass
    return None

def fetch_lyrics(track_name: str, artist_name: str, album_name: Optional[str] = None, duration_s: Optional[int] = None) -> LyricsData:
    """
    Fetches plain and synced lyrics from LRCLIB using multi-tiered fallback.
    App credentials are optional and read only from the environment, never from source code.
    """
    base_url = "https://lrclib.net/api"
    headers = {"User-Agent": USER_AGENT}
    app_id = os.getenv("LRCLIB_APP_ID")
    api_key = os.getenv("LRCLIB_API_KEY")
    if app_id and api_key:
        headers["Lrclib-App-Id"] = app_id
        headers["Lrclib-Api-Key"] = api_key

    cleaned_title = clean_track_title(track_name)
    titles_to_try = [track_name]
    if cleaned_title and cleaned_title.lower() != track_name.lower():
        titles_to_try.append(cleaned_title)

    best_plain: Optional[LyricsData] = None

    # 1. Try exact /api/get
    # 1a. With album & duration
    for t in titles_to_try:
        params = {"track_name": t, "artist_name": artist_name}
        if album_name:
            params["album_name"] = album_name
        if duration_s:
            params["duration"] = str(duration_s)
        try:
            resp = requests.get(f"{base_url}/get", params=params, headers=headers, timeout=5)
            if resp.status_code == 200:
                found = _from_result(resp.json(), duration_s)
                if found:
                    if found.synced_lyrics:
                        return found
                    best_plain = best_plain or found
        except Exception:
            pass

    # 1b. Without album restriction
    for t in titles_to_try:
        params = {"track_name": t, "artist_name": artist_name}
        if duration_s:
            params["duration"] = str(duration_s)
        try:
            resp = requests.get(f"{base_url}/get", params=params, headers=headers, timeout=5)
            if resp.status_code == 200:
                found = _from_result(resp.json(), duration_s)
                if found:
                    if found.synced_lyrics:
                        return found
                    best_plain = best_plain or found
        except Exception:
            pass

    # 1c. Without duration or album restriction (pure track + artist)
    for t in titles_to_try:
        params = {"track_name": t, "artist_name": artist_name}
        try:
            resp = requests.get(f"{base_url}/get", params=params, headers=headers, timeout=5)
            if resp.status_code == 200:
                found = _from_result(resp.json(), duration_s)
                if found:
                    if found.synced_lyrics:
                        return found
                    best_plain = best_plain or found
        except Exception:
            pass

    # 2. Try /api/search with specific fields & query
    search_queries = [
        {"track_name": cleaned_title, "artist_name": artist_name},
        {"q": f"{artist_name} {cleaned_title}"},
    ]
    if cleaned_title.lower() != track_name.lower():
        search_queries.append({"q": f"{artist_name} {track_name}"})

    for s_params in search_queries:
        try:
            resp = requests.get(f"{base_url}/search", params=s_params, headers=headers, timeout=5)
            if resp.status_code == 200:
                results = resp.json()
                if results and isinstance(results, list):
                    # Sort candidates: prefer valid syncedLyrics, then duration proximity
                    def sort_key(item):
                        usable = _from_result(item, duration_s)
                        has_synced = 1 if usable and usable.synced_lyrics else 0
                        has_plain = 1 if item.get("plainLyrics") else 0
                        length = item.get("duration")
                        dur_diff = abs(length - duration_s) if duration_s and isinstance(length, (int, float)) else 0
                        return (has_synced, has_plain, -dur_diff)

                    results.sort(key=sort_key, reverse=True)
                    for res in results:
                        found = _from_result(res, duration_s)
                        if found:
                            if found.synced_lyrics:
                                return found
                            best_plain = best_plain or found
        except Exception:
            pass

    if best_plain:
        return best_plain

    # 3. Plain-lyrics fallback via lyrics.ovh
    for t in titles_to_try:
        plain = _fetch_lyrics_ovh(t, artist_name)
        if plain:
            return LyricsData(plain_lyrics=plain)

    return LyricsData()
