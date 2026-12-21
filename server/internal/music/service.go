package music

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/musyricdb"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/fault"
	"github.com/jackc/pgx/v5"
)

// MaxOpenJobs caps queued + running albums per user.
const MaxOpenJobs = 10

// Album is the iTunes album the client picked (from a catalog search). Every field is checked again here:
// the client is not trusted.
type Album struct {
	CollectionID int64  `json:"collection_id" minimum:"1"`
	Artist       string `json:"artist" minLength:"1" maxLength:"200"`
	Album        string `json:"album" minLength:"1" maxLength:"200"`
	CoverURLHQ   string `json:"cover_url_hq" maxLength:"500"`
	TrackCount   int    `json:"track_count" minimum:"0" maximum:"1000"`
	Year         string `json:"year" maxLength:"10"`
}

// DownloadRequest is stored as the job's request and passed to the worker unchanged.
type DownloadRequest struct {
	Album  Album             `json:"album"`
	Keys   [][2]int          `json:"keys" minItems:"1" maxItems:"300"`
	URLs   map[string]string `json:"urls,omitempty"`
	Itunes ItunesAnswers     `json:"itunes,omitempty" doc:"iTunes answers the app fetched (the album's track lookup)"`
}

// ItunesAnswers are iTunes Search API answers a phone fetched itself, keyed like "search?term=x" or
// "lookup?id=1&entity=song" (see musyric/itunes_client.py). Apple allows about 20 calls per minute per IP;
// the server's one IP would hit that for everyone, so phones ask iTunes and the engine only reads the answers.
// They are untrusted: the engine checks their shape and caps text, and they only shape the sender's own library.
type ItunesAnswers map[string]json.RawMessage

// MaxItunesAnswers bounds one request's answers (a search takes 1-6).
const MaxItunesAnswers = 40

// Validate checks the keys; the engine checks each answer's shape.
func (a ItunesAnswers) Validate() error {
	if len(a) > MaxItunesAnswers {
		return invalid(fmt.Sprintf("itunes may hold at most %d answers", MaxItunesAnswers))
	}
	for key := range a {
		if len(key) > 500 || !(strings.HasPrefix(key, "search?") || strings.HasPrefix(key, "lookup?")) {
			return invalid("itunes keys must be iTunes search or lookup requests")
		}
	}
	return nil
}

// withItunes adds the answers to worker params; nil answers mean "the server asks iTunes itself".
func withItunes(params map[string]any, answers ItunesAnswers) map[string]any {
	if answers != nil {
		params["itunes"] = answers
	}
	return params
}

func (d DownloadRequest) workerParams() map[string]any {
	keys := make([][]int, len(d.Keys))
	for i, k := range d.Keys {
		keys[i] = []int{k[0], k[1]}
	}
	params := map[string]any{"album": d.Album, "keys": keys}
	if len(d.URLs) > 0 {
		params["urls"] = d.URLs
	}
	return withItunes(params, d.Itunes)
}

var youtubeHosts = map[string]bool{
	"www.youtube.com": true, "youtube.com": true, "m.youtube.com": true, "music.youtube.com": true, "youtu.be": true,
}

func invalid(message string) error { return fault.New(fault.Invalid, message) }

// Validate mirrors the engine's own checks (musyric/sidecar.py, musyric/itunes_client.py) so a bad request
// fails before it is queued.
func (d DownloadRequest) Validate() error {
	a := d.Album
	if a.CollectionID < 1 {
		return invalid("album.collection_id must be positive")
	}
	for name, value := range map[string]string{"artist": a.Artist, "album": a.Album} {
		if strings.TrimSpace(value) == "" || utf8.RuneCountInString(value) > 200 {
			return invalid("album." + name + " must be 1-200 characters")
		}
	}
	if a.CoverURLHQ != "" && !IsArtworkURL(a.CoverURLHQ) {
		return invalid("album.cover_url_hq must be an iTunes artwork link")
	}
	if err := d.Itunes.Validate(); err != nil {
		return err
	}
	if len(d.Keys) == 0 || len(d.Keys) > 300 {
		return invalid("keys must list 1-300 tracks")
	}
	seen := make(map[[2]int]bool, len(d.Keys))
	for _, k := range d.Keys {
		if k[0] < 0 || k[1] < 0 || k[0] > 99 || k[1] > 999 {
			return invalid("each key must be [disc, track] with small non-negative numbers")
		}
		seen[k] = true
	}
	if len(d.URLs) > len(d.Keys) {
		return invalid("urls must only name selected tracks")
	}
	for name, link := range d.URLs {
		disc, track, found := strings.Cut(name, "-")
		dn, errDisc := strconv.Atoi(disc)
		tn, errTrack := strconv.Atoi(track)
		if !found || errDisc != nil || errTrack != nil || !seen[[2]int{dn, tn}] {
			return invalid("urls must only name selected tracks")
		}
		if !IsYouTubeURL(link) {
			return invalid("Paste a link that starts with https://www.youtube.com/ or https://youtu.be/.")
		}
	}
	return nil
}

// IsArtworkURL accepts https links on *.mzstatic.com (iTunes artwork) only.
func IsArtworkURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || (u.Port() != "" && u.Port() != "443") {
		return false
	}
	return strings.HasSuffix(strings.ToLower(u.Hostname()), ".mzstatic.com")
}

// IsYouTubeURL accepts https YouTube links only, so yt-dlp is never pointed at another site.
func IsYouTubeURL(raw string) bool {
	if len(raw) > 300 {
		return false
	}
	u, err := url.Parse(strings.TrimSpace(raw))
	return err == nil && u.Scheme == "https" && youtubeHosts[strings.ToLower(u.Hostname())]
}

// Service holds the use cases behind the music endpoints. Every method takes the user id from the verified
// token; nothing selects another user's jobs or files.
type Service struct {
	Queries musyricdb.Querier
	Engine  Engine
	Shared  *SharedEngine // optional: one warm engine process for every user's quick requests
	Live    *LiveProgressStore
	Store   *ObjectStore // optional: R2/S3 relay storage for stateless deployments
}

// LiveProgress returns the latest in-memory track progress event for an active download job, if any.
func (s *Service) LiveProgress(jobID string) json.RawMessage {
	if s == nil || s.Live == nil {
		return nil
	}
	return s.Live.Get(jobID)
}

// quick runs a short request in the shared engine, or one-shot when it is off or could not answer.
// Downloads never come here.
func (s *Service) quick(ctx context.Context, userID, method string, params any) (json.RawMessage, error) {
	if s.Store != nil {
		if _, dataDir, err := s.Engine.UserDirs(userID); err == nil {
			if err := s.Store.RestoreEngine(ctx, userID, dataDir); err != nil {
				return nil, err
			}
		}
	}
	if s.Shared != nil {
		out, err := s.Shared.Call(ctx, userID, method, params)
		if !errors.Is(err, errLiveUnavailable) {
			return out, err
		}
	}
	return s.Engine.Call(ctx, userID, method, params, nil)
}

func (s *Service) ready() error {
	if s.Queries == nil {
		return fault.New(fault.Unavailable, "Music downloads are not available")
	}
	return nil
}

func engineFault(err error) error {
	var engineErr *EngineError
	if errors.As(err, &engineErr) {
		return fault.New(fault.Invalid, engineErr.Message)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return fault.New(fault.Unavailable, "The music service took too long. Try again.")
	}
	return &fault.Error{Kind: fault.Unavailable, Message: "The music service is not available right now.", Cause: err}
}

// Albums searches iTunes for an artist's albums (with this user's download state).
// With answers (server mode apps) the result may be {"itunes_needed": [key]}: the app fetches that iTunes
// request and asks again with it added.
func (s *Service) Albums(ctx context.Context, userID, artist string, answers ItunesAnswers) (json.RawMessage, error) {
	artist = strings.TrimSpace(artist)
	if artist == "" || utf8.RuneCountInString(artist) > 200 {
		return nil, invalid("artist must be 1-200 characters")
	}
	if err := answers.Validate(); err != nil {
		return nil, err
	}
	out, err := s.quick(ctx, userID, "albums", withItunes(map[string]any{"artist": artist}, answers))
	if err != nil {
		return nil, engineFault(err)
	}
	return out, nil
}

// SearchAlbumsByTitle searches iTunes albums directly by album title.
func (s *Service) SearchAlbumsByTitle(ctx context.Context, userID, query string, answers ItunesAnswers) (json.RawMessage, error) {
	query = strings.TrimSpace(query)
	if query == "" || utf8.RuneCountInString(query) > 200 {
		return nil, invalid("query must be 1-200 characters")
	}
	if err := answers.Validate(); err != nil {
		return nil, err
	}
	out, err := s.quick(ctx, userID, "search_albums", withItunes(map[string]any{"query": query}, answers))
	if err != nil {
		return nil, engineFault(err)
	}
	return out, nil
}

// SearchSongs searches iTunes songs directly by title (or artist + title).
func (s *Service) SearchSongs(ctx context.Context, userID, query string, answers ItunesAnswers) (json.RawMessage, error) {
	query = strings.TrimSpace(query)
	if query == "" || utf8.RuneCountInString(query) > 200 {
		return nil, invalid("query must be 1-200 characters")
	}
	if err := answers.Validate(); err != nil {
		return nil, err
	}
	out, err := s.quick(ctx, userID, "search_songs", withItunes(map[string]any{"query": query}, answers))
	if err != nil {
		return nil, engineFault(err)
	}
	return out, nil
}

// Tracks lists an album's tracks (with this user's download state).
func (s *Service) Tracks(ctx context.Context, userID string, album Album, answers ItunesAnswers) (json.RawMessage, error) {
	if err := (DownloadRequest{Album: album, Keys: [][2]int{{1, 1}}, Itunes: answers}).Validate(); err != nil {
		return nil, err
	}
	out, err := s.quick(ctx, userID, "tracks", withItunes(map[string]any{"album": album}, answers))
	if err != nil {
		return nil, engineFault(err)
	}
	return out, nil
}

// Library lists every playable track in the user's folder; paths are relative to it.
func (s *Service) Library(ctx context.Context, userID string) (json.RawMessage, error) {
	out, err := s.quick(ctx, userID, "library_all_tracks", map[string]any{})
	if err != nil {
		return nil, engineFault(err)
	}
	return out, nil
}

// Lyrics runs one of the engine's lyrics methods on a track in the user's folder.
func (s *Service) Lyrics(ctx context.Context, userID, method, trackPath string, extra map[string]any) (json.RawMessage, error) {
	clean, err := CleanTrackPath(trackPath, ".m4a")
	if err != nil {
		return nil, err
	}
	var musicDir, dataDir, lrcRel, lrcLocal string
	if s.Store != nil {
		var dirErr error
		musicDir, dataDir, dirErr = s.Engine.UserDirs(userID)
		if dirErr != nil {
			return nil, fault.New(fault.Forbidden, "Forbidden")
		}
		if err := s.Store.RestoreEngine(ctx, userID, dataDir); err != nil {
			return nil, engineFault(err)
		}
		lrcRel = strings.TrimSuffix(clean, path.Ext(clean)) + ".lrc"
		lrcLocal = filepath.Join(musicDir, filepath.FromSlash(lrcRel))
		if _, statErr := os.Stat(lrcLocal); errors.Is(statErr, os.ErrNotExist) {
			if dlErr := s.Store.DownloadMediaFile(ctx, userID, lrcRel, lrcLocal); dlErr != nil && !isNotFoundError(dlErr) {
				return nil, engineFault(dlErr)
			}
		}
	}
	params := map[string]any{"path": clean}
	for k, v := range extra {
		params[k] = v
	}
	out, err := s.quick(ctx, userID, method, params)
	if err != nil {
		return nil, engineFault(err)
	}
	if s.Store != nil {
		mutates := method == "save_lyrics" || method == "save_lyrics_offset" || method == "refetch_lyrics"
		if mutates {
			hasLyrics := false
			if _, statErr := os.Stat(lrcLocal); statErr == nil {
				if upErr := s.Store.UploadMediaFile(ctx, userID, lrcRel, lrcLocal); upErr != nil {
					return nil, engineFault(upErr)
				}
				hasLyrics = true
			}
			_ = s.Store.UpdateRemoteLyricsMeta(dataDir, clean, hasLyrics)
			if saveErr := s.Store.SaveEngine(ctx, userID, dataDir); saveErr != nil {
				return nil, engineFault(saveErr)
			}
		}
		_ = os.Remove(lrcLocal)
		pruneEmptyDirs(musicDir)
	}
	return out, nil
}

// Enqueue validates and queues an album download for the user.
func (s *Service) Enqueue(ctx context.Context, userID string, request DownloadRequest) (musyricdb.DownloadJob, error) {
	if err := s.ready(); err != nil {
		return musyricdb.DownloadJob{}, err
	}
	if err := request.Validate(); err != nil {
		return musyricdb.DownloadJob{}, err
	}
	open, err := s.Queries.CountOpenJobsForUser(ctx, userID)
	if err != nil {
		return musyricdb.DownloadJob{}, fault.DB(err)
	}
	if open >= MaxOpenJobs {
		return musyricdb.DownloadJob{}, fault.New(fault.Invalid, fmt.Sprintf("You already have %d albums waiting. Wait for some to finish.", open))
	}
	body, err := json.Marshal(request)
	if err != nil {
		return musyricdb.DownloadJob{}, err
	}
	job, err := s.Queries.CreateJob(ctx, musyricdb.CreateJobParams{
		UserID: userID, CollectionID: request.Album.CollectionID, Artist: request.Album.Artist,
		Album: request.Album.Album, Request: body,
	})
	return job, fault.DB(err)
}

func (s *Service) Jobs(ctx context.Context, userID string) ([]musyricdb.DownloadJob, error) {
	if err := s.ready(); err != nil {
		return nil, err
	}
	jobs, err := s.Queries.ListJobsForUser(ctx, musyricdb.ListJobsForUserParams{UserID: userID, RowLimit: 50})
	return jobs, fault.DB(err)
}

func (s *Service) Job(ctx context.Context, userID, jobID string) (musyricdb.DownloadJob, error) {
	if err := s.ready(); err != nil {
		return musyricdb.DownloadJob{}, err
	}
	job, err := s.Queries.GetJobForUser(ctx, musyricdb.GetJobForUserParams{ID: jobID, UserID: userID})
	if errors.Is(err, pgx.ErrNoRows) {
		return job, fault.New(fault.Missing, "Download not found")
	}
	return job, fault.DB(err)
}

// Cancel stops a queued job at once, or asks the runner to stop a running one (it checks within seconds).
func (s *Service) Cancel(ctx context.Context, userID, jobID string) error {
	if err := s.ready(); err != nil {
		return err
	}
	n, err := s.Queries.CancelPendingJob(ctx, musyricdb.CancelPendingJobParams{ID: jobID, UserID: userID})
	if err != nil || n > 0 {
		return fault.DB(err)
	}
	n, err = s.Queries.RequestCancel(ctx, musyricdb.RequestCancelParams{ID: jobID, UserID: userID})
	if err != nil {
		return fault.DB(err)
	}
	if n == 0 {
		if _, err = s.Job(ctx, userID, jobID); err != nil {
			return err
		}
	}
	return nil // already finished: nothing to cancel
}

// CleanTrackPath checks a client-supplied path relative to the user's music folder.
func CleanTrackPath(raw string, allowed ...string) (string, error) {
	if raw == "" || len(raw) > 1000 || strings.ContainsAny(raw, "\\:\x00") {
		return "", invalid("path must be a file inside your library")
	}
	clean := path.Clean(raw)
	if clean != raw || path.IsAbs(clean) || clean == "." || strings.HasPrefix(clean, "../") || clean == ".." {
		return "", invalid("path must be a file inside your library")
	}
	ext := strings.ToLower(path.Ext(clean))
	for _, a := range allowed {
		if ext == a {
			return clean, nil
		}
	}
	return "", invalid("That file type is not available")
}

// OpenFile opens a file inside the user's music folder. os.Root refuses any path (or symlink) that leaves the
// folder, so one user can never read another user's files.
func (s *Service) OpenFile(userID, rel string) (*os.File, error) {
	clean, err := CleanTrackPath(rel, ".m4a", ".jpg", ".lrc")
	if err != nil {
		return nil, err
	}
	musicDir, _, err := s.Engine.UserDirs(userID)
	if err != nil {
		return nil, fault.New(fault.Forbidden, "Forbidden")
	}
	root, err := os.OpenRoot(musicDir)
	if err != nil {
		return nil, fault.New(fault.Missing, "File not found")
	}
	defer root.Close()
	f, err := root.Open(clean)
	if err != nil {
		return nil, fault.New(fault.Missing, "File not found")
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, fault.New(fault.Missing, "File not found")
	}
	return f, nil
}

// PresignFile returns a short-lived object-storage GET URL for a file owned by userID.
func (s *Service) PresignFile(ctx context.Context, userID, rel string) (string, error) {
	clean, err := CleanTrackPath(rel, ".m4a", ".jpg", ".lrc")
	if err != nil {
		return "", err
	}
	if _, _, err := s.Engine.UserDirs(userID); err != nil {
		return "", fault.New(fault.Forbidden, "Forbidden")
	}
	url, err := s.Store.PresignMediaGet(ctx, userID, clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", fault.New(fault.Missing, "File not found")
		}
		return "", &fault.Error{Kind: fault.Unavailable, Message: "Storage service is not available right now.", Cause: err}
	}
	return url, nil
}

func sanitizeFolderPart(name string) string {
	var b strings.Builder
	for _, r := range name {
		switch r {
		case '\\', '/', ':', '*', '?', '"', '<', '>', '|':
		default:
			b.WriteRune(r)
		}
	}
	cleaned := strings.Trim(strings.TrimSpace(b.String()), ".")
	if cleaned == "" {
		return "Unknown"
	}
	return cleaned
}

func (s *Service) checkNoActiveJob(ctx context.Context, userID string, collectionID int64, relPath string) error {
	if s.Queries == nil {
		return nil
	}
	jobs, err := s.Queries.ListJobsForUser(ctx, musyricdb.ListJobsForUserParams{UserID: userID, RowLimit: 50})
	if err != nil {
		return fault.DB(err)
	}
	var artistPart, albumPart string
	if relPath != "" {
		parts := strings.Split(relPath, "/")
		if len(parts) >= 2 {
			artistPart, albumPart = parts[0], parts[1]
		}
	}
	for _, j := range jobs {
		if j.Status != "PENDING" && j.Status != "PROCESSING" {
			continue
		}
		if collectionID != 0 && j.CollectionID == collectionID {
			return invalid("Wait for this album's download to finish before deleting it.")
		}
		if artistPart != "" && strings.EqualFold(sanitizeFolderPart(j.Artist), artistPart) && strings.EqualFold(sanitizeFolderPart(j.Album), albumPart) {
			return invalid("Wait for this album's download to finish before deleting it.")
		}
	}
	return nil
}

// DeleteTrack permanently removes one track (and its .lrc + empty folders) from the user's folder.
func (s *Service) DeleteTrack(ctx context.Context, userID, trackPath string) (json.RawMessage, error) {
	clean, err := CleanTrackPath(trackPath, ".m4a")
	if err != nil {
		return nil, err
	}
	if err := s.checkNoActiveJob(ctx, userID, 0, clean); err != nil {
		return nil, err
	}
	out, err := s.quick(ctx, userID, "delete_track", map[string]any{"path": clean})
	if err != nil {
		return nil, engineFault(err)
	}
	if s.Store != nil {
		s.syncDeletedToStore(ctx, userID, out)
	}
	return out, nil
}

// DeleteAlbum permanently removes every track of an album owned by the caller.
func (s *Service) DeleteAlbum(ctx context.Context, userID string, collectionID int64) (json.RawMessage, error) {
	if collectionID == 0 {
		return nil, invalid("That album is not in your library.")
	}
	if err := s.checkNoActiveJob(ctx, userID, collectionID, ""); err != nil {
		return nil, err
	}
	out, err := s.quick(ctx, userID, "delete_album", map[string]any{"collection_id": collectionID})
	if err != nil {
		return nil, engineFault(err)
	}
	if s.Store != nil {
		s.syncDeletedToStore(ctx, userID, out)
	}
	return out, nil
}

func (s *Service) syncDeletedToStore(ctx context.Context, userID string, out json.RawMessage) {
	var parsed struct {
		DeletedPaths []string `json:"deleted_paths"`
		DeletedAlbum bool     `json:"deleted_album"`
	}
	if json.Unmarshal(out, &parsed) != nil {
		return
	}
	var keys []string
	coverDirs := map[string]struct{}{}
	for _, p := range parsed.DeletedPaths {
		clean, err := CleanTrackPath(p, ".m4a")
		if err != nil {
			continue
		}
		keys = append(keys, clean, strings.TrimSuffix(clean, ".m4a")+".lrc")
		if parsed.DeletedAlbum {
			dir := path.Dir(clean)
			if _, seen := coverDirs[dir]; !seen {
				coverDirs[dir] = struct{}{}
				keys = append(keys, path.Join(dir, "cover.jpg"))
			}
		}
	}
	_ = s.Store.DeleteMedia(ctx, userID, keys)
	if _, dataDir, err := s.Engine.UserDirs(userID); err == nil {
		_ = s.Store.SaveEngine(ctx, userID, dataDir)
	}
}
