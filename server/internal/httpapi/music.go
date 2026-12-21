package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/musyricdb"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/music"
	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
)

type ArtistQuery struct {
	Artist string `query:"artist" required:"true" minLength:"1" maxLength:"200"`
}
type TracksInput struct {
	Body struct {
		Album  music.Album         `json:"album"`
		Itunes music.ItunesAnswers `json:"itunes,omitempty" doc:"iTunes answers the app fetched; the result may then be {itunes_needed: [key]}"`
	}
}
type AlbumSearchInput struct {
	Body struct {
		Artist string              `json:"artist" minLength:"1" maxLength:"200"`
		Itunes music.ItunesAnswers `json:"itunes" doc:"iTunes answers the app fetched so far (start with {}); the result is either the albums or {itunes_needed: [key]}"`
	}
}
type QuerySearchInput struct {
	Body struct {
		Query  string              `json:"query" minLength:"1" maxLength:"200"`
		Itunes music.ItunesAnswers `json:"itunes" doc:"iTunes answers the app fetched so far (start with {}); the result is either matches or {itunes_needed: [key]}"`
	}
}
type DownloadInput struct{ Body music.DownloadRequest }
type TrackPathQuery struct {
	Path string `query:"path" required:"true" minLength:"1" maxLength:"1000"`
}
type LyricsSaveInput struct {
	Body struct {
		Path string `json:"path" minLength:"1" maxLength:"1000"`
		Text string `json:"text" minLength:"1" maxLength:"60000"`
	}
}
type LyricsOffsetInput struct {
	Body struct {
		Path     string `json:"path" minLength:"1" maxLength:"1000"`
		OffsetMS int    `json:"offset_ms" minimum:"-30000" maximum:"30000"`
	}
}
type TrackPathInput struct {
	Body struct {
		Path string `json:"path" minLength:"1" maxLength:"1000"`
	}
}
type AlbumCollectionInput struct {
	CollectionID int64 `path:"collection_id" doc:"Album collection ID"`
}

// DownloadJob is the client view of a job: no request internals, lease or generation.
type DownloadJob struct {
	ID              string          `json:"id"`
	CollectionID    int64           `json:"collection_id"`
	Artist          string          `json:"artist"`
	Album           string          `json:"album"`
	Status          string          `json:"status" enum:"PENDING,PROCESSING,DONE,FAILED,CANCELLED"`
	CancelRequested bool            `json:"cancel_requested"`
	Attempts        int32           `json:"attempts"`
	Total           int             `json:"total" doc:"Number of tracks in the job"`
	Progress        json.RawMessage `json:"progress"`
	ActiveProgress  json.RawMessage `json:"active_progress,omitempty" doc:"Latest live byte/stage progress for a running job"`
	Summary         json.RawMessage `json:"summary,omitempty"`
	Error           *string         `json:"error,omitempty"`
	CreatedAt       *time.Time      `json:"created_at,omitempty"`
	FinishedAt      *time.Time      `json:"finished_at,omitempty"`
}

func publicJob(j musyricdb.DownloadJob, live json.RawMessage) DownloadJob {
	out := DownloadJob{ID: j.ID, CollectionID: j.CollectionID, Artist: j.Artist, Album: j.Album, Status: j.Status,
		CancelRequested: j.CancelRequested, Attempts: j.Attempts, Progress: j.Progress}
	if len(live) > 0 && j.Status == "PROCESSING" {
		out.ActiveProgress = live
	}
	var request music.DownloadRequest
	if json.Unmarshal(j.Request, &request) == nil {
		out.Total = len(request.Keys)
	}
	if len(out.Progress) == 0 {
		out.Progress = json.RawMessage("[]")
	}
	if len(j.Summary) > 0 {
		out.Summary = j.Summary
	}
	if j.Error.Valid {
		out.Error = &j.Error.String
	}
	if j.CreatedAt.Valid {
		t := j.CreatedAt.Time.UTC()
		out.CreatedAt = &t
	}
	if j.FinishedAt.Valid {
		t := j.FinishedAt.Time.UTC()
		out.FinishedAt = &t
	}
	return out
}

var fileTypes = map[string]string{".m4a": "audio/mp4", ".jpg": "image/jpeg", ".lrc": "text/plain; charset=utf-8"}

func (s *Server) mountMusic() {
	register[ArtistQuery, json.RawMessage](s, "music.albums", func(ctx context.Context, in *ArtistQuery, actor *Actor) (Success[json.RawMessage], error) {
		out, err := s.Music.Albums(ctx, actor.ID, in.Artist, nil)
		return ok(out), err
	})
	register[AlbumSearchInput, json.RawMessage](s, "music.albums.search", func(ctx context.Context, in *AlbumSearchInput, actor *Actor) (Success[json.RawMessage], error) {
		answers := in.Body.Itunes
		if answers == nil {
			answers = music.ItunesAnswers{}
		}
		out, err := s.Music.Albums(ctx, actor.ID, in.Body.Artist, answers)
		return ok(out), err
	})
	register[QuerySearchInput, json.RawMessage](s, "music.albums.searchByTitle", func(ctx context.Context, in *QuerySearchInput, actor *Actor) (Success[json.RawMessage], error) {
		answers := in.Body.Itunes
		if answers == nil {
			answers = music.ItunesAnswers{}
		}
		out, err := s.Music.SearchAlbumsByTitle(ctx, actor.ID, in.Body.Query, answers)
		return ok(out), err
	})
	register[QuerySearchInput, json.RawMessage](s, "music.songs.search", func(ctx context.Context, in *QuerySearchInput, actor *Actor) (Success[json.RawMessage], error) {
		answers := in.Body.Itunes
		if answers == nil {
			answers = music.ItunesAnswers{}
		}
		out, err := s.Music.SearchSongs(ctx, actor.ID, in.Body.Query, answers)
		return ok(out), err
	})
	register[TracksInput, json.RawMessage](s, "music.tracks", func(ctx context.Context, in *TracksInput, actor *Actor) (Success[json.RawMessage], error) {
		out, err := s.Music.Tracks(ctx, actor.ID, in.Body.Album, in.Body.Itunes)
		return ok(out), err
	})
	register[DownloadInput, DownloadJob](s, "music.download.create", func(ctx context.Context, in *DownloadInput, actor *Actor) (Success[DownloadJob], error) {
		job, err := s.Music.Enqueue(ctx, actor.ID, in.Body)
		return ok(publicJob(job, s.Music.LiveProgress(job.ID))), err
	})
	register[Empty, []DownloadJob](s, "music.download.list", func(ctx context.Context, _ *Empty, actor *Actor) (Success[[]DownloadJob], error) {
		jobs, err := s.Music.Jobs(ctx, actor.ID)
		out := make([]DownloadJob, 0, len(jobs))
		for _, j := range jobs {
			out = append(out, publicJob(j, s.Music.LiveProgress(j.ID)))
		}
		return ok(out), err
	})
	register[IDInput, DownloadJob](s, "music.download.get", func(ctx context.Context, in *IDInput, actor *Actor) (Success[DownloadJob], error) {
		job, err := s.Music.Job(ctx, actor.ID, in.ID)
		return ok(publicJob(job, s.Music.LiveProgress(job.ID))), err
	})
	register[IDInput, struct{}](s, "music.download.cancel", func(ctx context.Context, in *IDInput, actor *Actor) (Success[struct{}], error) {
		return Success[struct{}]{}, s.Music.Cancel(ctx, actor.ID, in.ID)
	})
	register[Empty, json.RawMessage](s, "music.library", func(ctx context.Context, _ *Empty, actor *Actor) (Success[json.RawMessage], error) {
		out, err := s.Music.Library(ctx, actor.ID)
		return ok(out), err
	})
	register[TrackPathQuery, json.RawMessage](s, "music.lyrics.get", func(ctx context.Context, in *TrackPathQuery, actor *Actor) (Success[json.RawMessage], error) {
		out, err := s.Music.Lyrics(ctx, actor.ID, "lyrics", in.Path, nil)
		return ok(out), err
	})
	register[LyricsSaveInput, json.RawMessage](s, "music.lyrics.save", func(ctx context.Context, in *LyricsSaveInput, actor *Actor) (Success[json.RawMessage], error) {
		out, err := s.Music.Lyrics(ctx, actor.ID, "save_lyrics", in.Body.Path, map[string]any{"text": in.Body.Text})
		return ok(out), err
	})
	register[LyricsOffsetInput, json.RawMessage](s, "music.lyrics.offset", func(ctx context.Context, in *LyricsOffsetInput, actor *Actor) (Success[json.RawMessage], error) {
		out, err := s.Music.Lyrics(ctx, actor.ID, "save_lyrics_offset", in.Body.Path, map[string]any{"offset_ms": in.Body.OffsetMS})
		return ok(out), err
	})
	register[TrackPathInput, json.RawMessage](s, "music.lyrics.refetch", func(ctx context.Context, in *TrackPathInput, actor *Actor) (Success[json.RawMessage], error) {
		out, err := s.Music.Lyrics(ctx, actor.ID, "refetch_lyrics", in.Body.Path, nil)
		return ok(out), err
	})
	register[TrackPathQuery, json.RawMessage](s, "music.track.delete", func(ctx context.Context, in *TrackPathQuery, actor *Actor) (Success[json.RawMessage], error) {
		out, err := s.Music.DeleteTrack(ctx, actor.ID, in.Path)
		return ok(out), err
	})
	register[AlbumCollectionInput, json.RawMessage](s, "music.album.delete", func(ctx context.Context, in *AlbumCollectionInput, actor *Actor) (Success[json.RawMessage], error) {
		out, err := s.Music.DeleteAlbum(ctx, actor.ID, in.CollectionID)
		return ok(out), err
	})
	s.mountMusicFile()
}

// mountMusicFile streams a file from the caller's folder with Range support, so phones can resume downloads
// and seek. The server's 30 s write timeout is extended for this response only.
func (s *Server) mountMusicFile() {
	huma.Register(s.Docs, s.operation("music.file"), func(ctx context.Context, in *TrackPathQuery) (*huma.StreamResponse, error) {
		actor, _ := ctx.Value(actorKey{}).(*Actor)
		if actor == nil {
			return nil, apiError(&APIError{Status: 401, Message: "Unauthorized", Errors: []string{}})
		}
		if s.Music.Store != nil {
			target, err := s.Music.PresignFile(ctx, actor.ID, in.Path)
			if err != nil {
				return nil, apiError(err)
			}
			return &huma.StreamResponse{Body: func(hctx huma.Context) {
				r, w := humachi.Unwrap(hctx)
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("X-Content-Type-Options", "nosniff")
				http.Redirect(w, r, target, http.StatusFound)
			}}, nil
		}
		f, err := s.Music.OpenFile(actor.ID, in.Path)
		if err != nil {
			return nil, apiError(err)
		}
		return &huma.StreamResponse{Body: func(hctx huma.Context) {
			defer f.Close()
			r, w := humachi.Unwrap(hctx)
			info, err := f.Stat()
			if err != nil {
				http.Error(w, "File not found", http.StatusNotFound)
				return
			}
			_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(30 * time.Minute))
			w.Header().Set("Content-Type", fileTypes[strings.ToLower(path.Ext(in.Path))])
			w.Header().Set("Cache-Control", "private, max-age=86400")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			http.ServeContent(w, r, "", info.ModTime(), f)
		}}, nil
	})
}
