package music

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/musyricdb"
	"github.com/jackc/pgx/v5"
)

// LiveProgressStore tracks the most recent byte/stage event for active jobs in memory,
// keeping high-frequency transfer speed updates out of Postgres JSONB columns.
type LiveProgressStore struct {
	mu   sync.RWMutex
	last map[string]json.RawMessage
}

func NewLiveProgressStore() *LiveProgressStore {
	return &LiveProgressStore{last: map[string]json.RawMessage{}}
}

func (l *LiveProgressStore) Set(jobID string, event json.RawMessage) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.last[jobID] = append(json.RawMessage(nil), event...)
}

func (l *LiveProgressStore) Get(jobID string) json.RawMessage {
	if l == nil {
		return nil
	}
	l.mu.RLock()
	defer l.mu.RUnlock()
	v := l.last[jobID]
	if len(v) == 0 {
		return nil
	}
	return append(json.RawMessage(nil), v...)
}

func (l *LiveProgressStore) Delete(jobID string) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.last, jobID)
}

// isByteProgressEvent reports whether an event carries intermediate yt-dlp byte transfer metrics
// (stored only in memory so the persisted stage log stays compact).
func isByteProgressEvent(raw json.RawMessage) bool {
	var peek struct {
		Stage    string          `json:"stage"`
		Progress json.RawMessage `json:"progress"`
	}
	if json.Unmarshal(raw, &peek) != nil {
		return false
	}
	return peek.Stage == "downloading" && len(peek.Progress) > 0 && string(peek.Progress) != "null"
}

// Runner processes download jobs inside the API process. Delivery is at-least-once: a job whose runner dies
// is claimed again after its lease expires. That is safe because the engine skips tracks already on disk.
type Runner struct {
	Queries     musyricdb.Querier
	Engine      Engine
	Logger      *slog.Logger
	Live        *LiveProgressStore
	Store       *ObjectStore
	Concurrency int
	Lease       time.Duration // how long a claim lasts without renewal
	Renew       time.Duration // how often a running job renews its lease and saves progress
	Poll        time.Duration // idle wait between empty claims
	JobTimeout  time.Duration // hard limit for one album
	Retention   time.Duration // finished jobs older than this are deleted
}

func (r *Runner) defaults() {
	if r.Lease == 0 {
		r.Lease = 2 * time.Minute
	}
	if r.Renew == 0 {
		r.Renew = 20 * time.Second
	}
	if r.Poll == 0 {
		r.Poll = 3 * time.Second
	}
	if r.JobTimeout == 0 {
		r.JobTimeout = 2 * time.Hour
	}
	if r.Retention == 0 {
		r.Retention = 30 * 24 * time.Hour
	}
	if r.Concurrency < 1 {
		r.Concurrency = 1
	}
}

// Run claims and processes jobs until ctx is cancelled, then waits for running jobs to hand back their claim.
func (r *Runner) Run(ctx context.Context) {
	r.defaults()
	slots := make(chan struct{}, r.Concurrency)
	var running sync.WaitGroup
	defer running.Wait()
	nextCleanup := time.Now()
	for ctx.Err() == nil {
		if time.Now().After(nextCleanup) {
			r.cleanup(ctx)
			nextCleanup = time.Now().Add(time.Hour)
		}
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			return
		}
		job, err := r.Queries.ClaimJob(ctx, int32(r.Lease/time.Second))
		if err != nil {
			<-slots
			if !errors.Is(err, pgx.ErrNoRows) && ctx.Err() == nil {
				r.Logger.Error("claim download job", "error", err)
			}
			sleep(ctx, r.Poll)
			continue
		}
		running.Add(1)
		go func() {
			defer running.Done()
			defer func() { <-slots }()
			r.process(ctx, job)
		}()
	}
}

func (r *Runner) cleanup(ctx context.Context) {
	if n, err := r.Queries.FailAbandonedJobs(ctx); err != nil {
		r.Logger.Error("close abandoned jobs", "error", err)
	} else if n > 0 {
		r.Logger.Warn("closed abandoned download jobs", "count", n)
	}
	cutoff := sql.NullTime{Time: time.Now().Add(-r.Retention), Valid: true}
	if _, err := r.Queries.DeleteFinishedJobsBefore(ctx, cutoff); err != nil {
		r.Logger.Error("delete old jobs", "error", err)
	}
}

// progressLog collects the worker's track events; the renew loop saves it with the lease.
type progressLog struct {
	mu     sync.Mutex
	events []json.RawMessage
}

func (p *progressLog) add(event json.RawMessage) {
	p.mu.Lock()
	defer p.mu.Unlock()
	const maxEvents = 2000 // 200 tracks x ~7 stages, with room
	if len(p.events) < maxEvents {
		p.events = append(p.events, append(json.RawMessage(nil), event...))
	}
}

func (p *progressLog) json() []byte {
	p.mu.Lock()
	defer p.mu.Unlock()
	data, err := json.Marshal(p.events)
	if err != nil || p.events == nil {
		return []byte("[]")
	}
	return data
}

type jobOutcome int

const (
	outcomeDone jobOutcome = iota
	outcomeFailed
	outcomeRetry
	outcomeCancelled
	outcomeLost // another runner owns the job now: write nothing
)

func (r *Runner) process(parent context.Context, job musyricdb.DownloadJob) {
	log := r.Logger.With("job_id", job.ID, "user_id", job.UserID, "attempt", job.Attempts)
	var request DownloadRequest
	if err := json.Unmarshal(job.Request, &request); err != nil {
		r.finish(job, "FAILED", nil, nil, "The download request is invalid.", log)
		return
	}
	ctx, stop := context.WithTimeout(parent, r.JobTimeout)
	defer stop()
	defer r.Live.Delete(job.ID)
	progress := &progressLog{}
	onEvent := func(event json.RawMessage) {
		r.Live.Set(job.ID, event)
		if !isByteProgressEvent(event) {
			progress.add(event)
		}
	}
	type result struct {
		summary json.RawMessage
		err     error
	}
	done := make(chan result, 1)
	go func() {
		if r.Store != nil {
			if _, dataDir, err := r.Engine.UserDirs(job.UserID); err == nil {
				if err := r.Store.RestoreEngine(ctx, job.UserID, dataDir); err != nil {
					done <- result{nil, err}
					return
				}
			}
		}
		summary, err := r.Engine.Call(ctx, job.UserID, "download", request.workerParams(), onEvent)
		done <- result{summary, err}
	}()

	ticker := time.NewTicker(r.Renew)
	defer ticker.Stop()
	outcome := outcomeDone
	var final result
	for waiting := true; waiting; {
		select {
		case final = <-done:
			waiting = false
		case <-ticker.C:
			cancelRequested, err := r.Queries.RenewJob(context.WithoutCancel(parent), musyricdb.RenewJobParams{
				LeaseSeconds: int32(r.Lease / time.Second), Progress: progress.json(), ID: job.ID, Generation: job.Generation,
			})
			if r.Store != nil && outcome != outcomeLost {
		if musicDir, dataDir, err := r.Engine.UserDirs(job.UserID); err == nil {
			uploadCtx, cancelUpload := context.WithTimeout(context.Background(), 5*time.Minute)
			uploadErr := r.Store.UploadAndEvictMedia(uploadCtx, job.UserID, musicDir, dataDir)
			cancelUpload()
			if uploadErr != nil {
				log.Error("upload downloaded media to object storage", "error", uploadErr)
				if final.err == nil && outcome == outcomeDone {
					r.finish(job, "FAILED", progress.json(), nil, "Could not upload downloaded songs to storage. Try again.", log)
					return
				}
			}
		}
	}

	switch {
			case errors.Is(err, pgx.ErrNoRows):
				outcome = outcomeLost
				stop()
			case err != nil:
				log.Warn("renew download job", "error", err) // keep going; the lease still has time
			case cancelRequested:
				outcome = outcomeCancelled
				stop()
			}
		}
	}

	if r.Store != nil && outcome != outcomeLost {
		if musicDir, dataDir, err := r.Engine.UserDirs(job.UserID); err == nil {
			uploadCtx, cancelUpload := context.WithTimeout(context.Background(), 5*time.Minute)
			uploadErr := r.Store.UploadAndEvictMedia(uploadCtx, job.UserID, musicDir, dataDir)
			cancelUpload()
			if uploadErr != nil {
				log.Error("upload downloaded media to object storage", "error", uploadErr)
				if final.err == nil && outcome == outcomeDone {
					r.finish(job, "FAILED", progress.json(), nil, "Could not upload downloaded songs to storage. Try again.", log)
					return
				}
			}
		}
	}

	switch {
	case outcome == outcomeLost:
		log.Warn("download job lease lost; another runner owns it")
		return
	case outcome == outcomeCancelled:
		r.finish(job, "CANCELLED", progress.json(), nil, "", log)
		return
	case final.err == nil:
		r.finish(job, "DONE", progress.json(), final.summary, "", log)
		return
	}
	var engineErr *EngineError
	if r.Store != nil && outcome != outcomeLost {
		if musicDir, dataDir, err := r.Engine.UserDirs(job.UserID); err == nil {
			uploadCtx, cancelUpload := context.WithTimeout(context.Background(), 5*time.Minute)
			uploadErr := r.Store.UploadAndEvictMedia(uploadCtx, job.UserID, musicDir, dataDir)
			cancelUpload()
			if uploadErr != nil {
				log.Error("upload downloaded media to object storage", "error", uploadErr)
				if final.err == nil && outcome == outcomeDone {
					r.finish(job, "FAILED", progress.json(), nil, "Could not upload downloaded songs to storage. Try again.", log)
					return
				}
			}
		}
	}

	switch {
	case errors.As(final.err, &engineErr):
		r.finish(job, "FAILED", progress.json(), nil, engineErr.Message, log)
	case parent.Err() != nil:
		// Server shutting down: hand the job back so the next start resumes it.
		r.release(job, "The server restarted during the download; it will continue.", log)
	case errors.Is(final.err, context.DeadlineExceeded):
		r.finish(job, "FAILED", progress.json(), nil, "The download took too long and was stopped.", log)
	default:
		log.Error("music engine failed", "error", final.err)
		if job.Attempts >= job.MaxAttempts {
			r.finish(job, "FAILED", progress.json(), nil, "The download stopped unexpectedly. Try again.", log)
		} else {
			r.release(job, "Retrying after an unexpected stop.", log)
		}
	}
}

func (r *Runner) finish(job musyricdb.DownloadJob, status string, progress, summary []byte, message string, log *slog.Logger) {
	if progress == nil {
		progress = []byte("[]")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	n, err := r.Queries.FinishJob(ctx, musyricdb.FinishJobParams{
		Status: status, Progress: progress, Summary: summary,
		Error: sql.NullString{String: message, Valid: message != ""}, ID: job.ID, Generation: job.Generation,
	})
	if err != nil || n == 0 {
		log.Warn("could not record download result", "status", status, "error", err, "rows", n)
		return
	}
	log.Info("download job finished", "status", status)
}

func (r *Runner) release(job musyricdb.DownloadJob, message string, log *slog.Logger) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := r.Queries.ReleaseJob(ctx, musyricdb.ReleaseJobParams{
		Error: sql.NullString{String: message, Valid: true}, ID: job.ID, Generation: job.Generation,
	}); err != nil {
		log.Warn("could not release download job", "error", err)
	}
}

func sleep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
	case <-ctx.Done():
	}
}
