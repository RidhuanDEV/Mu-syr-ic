from pathlib import Path
from mutagen.mp4 import MP4, MP4Cover
from typing import Optional
from .itunes_client import TrackInfo

def embed_metadata(
    file_path: Path, 
    track: TrackInfo, 
    cover_path: Optional[Path] = None, 
    total_tracks: int = 0,
    total_discs: int = 1,
    plain_lyrics: Optional[str] = None,
    synced_lyrics: Optional[str] = None,
    album_artist: Optional[str] = None,
) -> bool:
    """Embeds ID3/MP4 metadata, cover art, and lyrics into the audio file."""
    if not file_path.exists():
        return False
        
    try:
        audio = MP4(file_path)
        
        # Standard MP4 tags
        audio["\xa9nam"] = track.title
        audio["\xa9ART"] = track.artist
        audio["aART"] = album_artist or track.artist
        audio["\xa9alb"] = track.album
        audio["\xa9day"] = track.year
        audio["\xa9gen"] = track.genre
        
        # Embed Lyrics into M4A tag
        if plain_lyrics:
            audio["\xa9lyr"] = plain_lyrics
        elif synced_lyrics:
            audio["\xa9lyr"] = synced_lyrics
        
        # Track number is a tuple (track_number, total_tracks)
        audio["trkn"] = [(track.track_number, total_tracks)]
        audio["disk"] = [(track.disc_number, total_discs)]
        
        # Embed cover art if available
        if cover_path and cover_path.exists():
            with open(cover_path, "rb") as f:
                cover_data = f.read()
                # Use JPEG format for cover art
                audio["covr"] = [MP4Cover(cover_data, imageformat=MP4Cover.FORMAT_JPEG)]
                
        audio.save()
        
        # Save .lrc file alongside the track for players like AIMP, Harmonoid, Moosync
        # If synced_lyrics is available, save timestamped LRC.
        # If only plain_lyrics is available, save plain text LRC so player doesn't show blank lyrics.
        if synced_lyrics:
            lrc_path = file_path.with_suffix(".lrc")
            with open(lrc_path, "w", encoding="utf-8") as f:
                f.write(synced_lyrics)
        elif plain_lyrics:
            lrc_path = file_path.with_suffix(".lrc")
            with open(lrc_path, "w", encoding="utf-8") as f:
                f.write(plain_lyrics)
                
        return True
    except Exception as e:
        print(f"Error embedding metadata: {e}")
        return False
