package music

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/musyricdb"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/fault"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// fakeWorker stands in for musyric.worker. The album name picks the behaviour.
const fakeWorker = `import json, sys, time
req = json.loads(sys.stdin.readline())
album = req["params"]["album"]["album"]
def out(obj):
    sys.stdout.write(json.dumps(obj) + "\n"); sys.stdout.flush()
if album == "crash":
    sys.exit(3)
if album == "fail":
    out({"error": "iTunes returned no tracks for this album"}); sys.exit(1)
if album == "slow":
    out({"event": "track", "data": {"stage": "searching"}})
    time.sleep(60)
for stage in ("searching", "done"):
    out({"event": "track", "data": {"disc": 1, "track": 1, "stage": stage}})
out({"result": {"done": 1, "skipped": 0, "not_found": 0, "failed": 0, "folder": "A/B"}})
`

type harness struct {
	pool    *pgxpool.Pool
	queries musyricdb.Querier
	svc     *Service
	engine  Engine
}

func pythonForTests(t *testing.T) string {
	if p := os.Getenv("MUSIC_TEST_PYTHON"); p != "" {
		return p
	}
	for _, name := range []string{"python3", "python"} {
		// LookPath alone is not enough: Windows has store aliases named python3.exe that do not run.
		if p, err := exec.LookPath(name); err == nil && exec.Command(p, "-c", "pass").Run() == nil {
			return p
		}
	}
	t.Skip("python is not installed")
	return ""
}

func newHarness(t *testing.T) *harness {
	connection := os.Getenv("DATABASE_URL")
	if connection == "" {
		t.Skip("DATABASE_URL is not set")
	}
	python := pythonForTests(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	admin, err := db.Connect(ctx, connection)
	if err != nil {
		t.Fatal(err)
	}
	name := "music_runner_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	identifier := pgx.Identifier{name}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE DATABASE "+identifier); err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(connection)
	if err != nil {
		t.Fatal(err)
	}
	parsed.Path = "/" + name
	if err = db.Migrate(parsed.String()); err != nil {
		t.Fatal(err)
	}
	pool, err := db.Connect(ctx, parsed.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		pool.Close()
		cleanup, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		if _, e := admin.Exec(cleanup, "DROP DATABASE "+identifier+" WITH (FORCE)"); e != nil {
			t.Error(e)
		}
		admin.Close()
	})
	engineDir := t.TempDir()
	pkg := filepath.Join(engineDir, "musyric")
	if err = os.MkdirAll(pkg, 0o750); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(pkg, "__init__.py"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(pkg, "worker.py"), []byte(fakeWorker), 0o600); err != nil {
		t.Fatal(err)
	}
	engine := Engine{Python: python, EngineDir: engineDir, DataDir: t.TempDir()}
	q := musyricdb.New(pool)
	return &harness{pool: pool, queries: q, svc: &Service{Queries: q, Engine: engine}, engine: engine}
}

func (h *harness) user(t *testing.T) string {
	ctx := t.Context()
	var roleID string
	err := h.pool.QueryRow(ctx, `INSERT INTO roles(name) VALUES($1) ON CONFLICT (name) DO UPDATE SET name = excluded.name RETURNING id`, "user").Scan(&roleID)
	if err != nil {
		t.Fatal(err)
	}
	var id string
	err = h.pool.QueryRow(ctx, `INSERT INTO users(email, password, role_id) VALUES($1, 'x', $2) RETURNING id`,
		strings.ToLower(uuid.NewString())+"@example.test", roleID).Scan(&id)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func (h *harness) enqueue(t *testing.T, userID, album string) musyricdb.DownloadJob {
	r := validRequest()
	r.Album.Album = album
	job, err := h.svc.Enqueue(t.Context(), userID, r)
	if err != nil {
		t.Fatal(err)
	}
	return job
}

func (h *harness) runner() *Runner {
	return &Runner{Queries: h.queries, Engine: h.engine, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Concurrency: 2, Lease: 5 * time.Second, Renew: 200 * time.Millisecond, Poll: 100 * time.Millisecond, JobTimeout: time.Minute}
}

// waitFor runs the runner until the job reaches one of the wanted states.
func (h *harness) waitFor(t *testing.T, userID, jobID string, want ...string) musyricdb.DownloadJob {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		job, err := h.svc.Job(t.Context(), userID, jobID)
		if err != nil {
			t.Fatal(err)
		}
		for _, w := range want {
			if job.Status == w {
				return job
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("job %s did not reach %v", jobID, want)
	return musyricdb.DownloadJob{}
}

func startRunner(t *testing.T, r *Runner) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); r.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
}

func TestRunnerFinishesJobWithProgressAndSummary(t *testing.T) {
	h := newHarness(t)
	alice := h.user(t)
	job := h.enqueue(t, alice, "ok")
	startRunner(t, h.runner())
	done := h.waitFor(t, alice, job.ID, "DONE", "FAILED")
	if done.Status != "DONE" {
		t.Fatalf("status %s, error %v", done.Status, done.Error)
	}
	var events []map[string]any
	if err := json.Unmarshal(done.Progress, &events); err != nil || len(events) != 2 {
		t.Fatalf("progress %s (%v)", done.Progress, err)
	}
	if !strings.Contains(string(done.Summary), `"done": 1`) && !strings.Contains(string(done.Summary), `"done":1`) {
		t.Fatalf("summary %s", done.Summary)
	}
}

func TestEngineErrorFailsWithoutRetry(t *testing.T) {
	h := newHarness(t)
	alice := h.user(t)
	job := h.enqueue(t, alice, "fail")
	startRunner(t, h.runner())
	failed := h.waitFor(t, alice, job.ID, "FAILED", "DONE")
	if failed.Status != "FAILED" || failed.Attempts != 1 || failed.Error.String != "iTunes returned no tracks for this album" {
		t.Fatalf("got %s after %d attempts: %q", failed.Status, failed.Attempts, failed.Error.String)
	}
}

func TestCrashIsRetriedThenFails(t *testing.T) {
	h := newHarness(t)
	alice := h.user(t)
	job := h.enqueue(t, alice, "crash")
	startRunner(t, h.runner())
	failed := h.waitFor(t, alice, job.ID, "FAILED", "DONE")
	if failed.Status != "FAILED" || failed.Attempts != failed.MaxAttempts {
		t.Fatalf("got %s after %d/%d attempts", failed.Status, failed.Attempts, failed.MaxAttempts)
	}
}

func TestCancelStopsARunningJob(t *testing.T) {
	h := newHarness(t)
	alice := h.user(t)
	job := h.enqueue(t, alice, "slow")
	startRunner(t, h.runner())
	h.waitFor(t, alice, job.ID, "PROCESSING")
	started := time.Now()
	if err := h.svc.Cancel(t.Context(), alice, job.ID); err != nil {
		t.Fatal(err)
	}
	h.waitFor(t, alice, job.ID, "CANCELLED")
	if elapsed := time.Since(started); elapsed > 20*time.Second {
		t.Fatalf("cancel took %s", elapsed)
	}
}

func TestCancelPendingJobAndOwnership(t *testing.T) {
	h := newHarness(t)
	alice, bob := h.user(t), h.user(t)
	job := h.enqueue(t, alice, "ok") // no runner: stays PENDING
	var fe *fault.Error
	if _, err := h.svc.Job(t.Context(), bob, job.ID); !errors.As(err, &fe) || fe.Kind != fault.Missing {
		t.Fatalf("bob must not see alice's job: %v", err)
	}
	if err := h.svc.Cancel(t.Context(), bob, job.ID); !errors.As(err, &fe) || fe.Kind != fault.Missing {
		t.Fatalf("bob must not cancel alice's job: %v", err)
	}
	if jobs, err := h.svc.Jobs(t.Context(), bob); err != nil || len(jobs) != 0 {
		t.Fatalf("bob's list must be empty: %v %d", err, len(jobs))
	}
	if err := h.svc.Cancel(t.Context(), alice, job.ID); err != nil {
		t.Fatal(err)
	}
	if got, _ := h.svc.Job(t.Context(), alice, job.ID); got.Status != "CANCELLED" {
		t.Fatalf("status %s", got.Status)
	}
}

func TestExpiredLeaseIsReclaimedAndStaleWriterIsFenced(t *testing.T) {
	h := newHarness(t)
	alice := h.user(t)
	h.enqueue(t, alice, "ok")
	ctx := t.Context()
	first, err := h.queries.ClaimJob(ctx, 1) // a runner that then "dies"
	if err != nil {
		t.Fatal(err)
	}
	if _, err = h.queries.ClaimJob(ctx, 60); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("a live lease must not be claimed twice: %v", err)
	}
	time.Sleep(1500 * time.Millisecond)
	second, err := h.queries.ClaimJob(ctx, 60)
	if err != nil {
		t.Fatal(err)
	}
	if second.ID != first.ID || second.Generation != first.Generation+1 {
		t.Fatalf("reclaim got %s gen %d after %s gen %d", second.ID, second.Generation, first.ID, first.Generation)
	}
	n, err := h.queries.FinishJob(ctx, musyricdb.FinishJobParams{Status: "DONE", Progress: []byte("[]"), ID: first.ID, Generation: first.Generation})
	if err != nil || n != 0 {
		t.Fatalf("the stale runner must not finish the job: rows=%d err=%v", n, err)
	}
	if _, err = h.queries.RenewJob(ctx, musyricdb.RenewJobParams{LeaseSeconds: 60, Progress: []byte("[]"), ID: first.ID, Generation: first.Generation}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("the stale runner must lose its renewal: %v", err)
	}
}

func TestOneRunningJobPerUser(t *testing.T) {
	h := newHarness(t)
	alice, bob := h.user(t), h.user(t)
	h.enqueue(t, alice, "a1")
	h.enqueue(t, alice, "a2")
	bobJob := h.enqueue(t, bob, "b1")
	ctx := t.Context()
	first, err := h.queries.ClaimJob(ctx, 60)
	if err != nil || first.UserID != alice {
		t.Fatalf("first claim: %v", err)
	}
	second, err := h.queries.ClaimJob(ctx, 60)
	if err != nil || second.ID != bobJob.ID {
		t.Fatalf("second claim must skip alice's queued album and take bob's: %+v %v", second, err)
	}
	if _, err = h.queries.ClaimJob(ctx, 60); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("alice's second album must wait: %v", err)
	}
}

func TestOpenJobLimit(t *testing.T) {
	h := newHarness(t)
	alice := h.user(t)
	for i := 0; i < MaxOpenJobs; i++ {
		h.enqueue(t, alice, "ok")
	}
	r := validRequest()
	if _, err := h.svc.Enqueue(t.Context(), alice, r); err == nil {
		t.Fatal("the limit must stop the next album")
	}
}
