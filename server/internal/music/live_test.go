package music

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// fakeLiveWorker speaks both protocols of musyric/worker.py: one-shot (no --serve) and serving.
const fakeLiveWorker = `
import json, os, sys, time

def answer(req):
    m = req.get("method")
    if m == "pid":
        return {"result": os.getpid()}
    if m == "dirs":
        return {"result": [os.environ["MUSYRIC_MUSIC_DIR"], os.environ["MUSYRIC_DATA_DIR"]]}
    if m == "boom":
        return {"error": "iTunes said no"}
    if m == "crash":
        os._exit(3)
    if m == "slow":
        time.sleep(5)
        return {"result": "late"}
    if m == "secret":
        return {"result": sorted(k for k in os.environ if "SECRET" in k)}
    return {"error": "unknown method"}

if "--serve" in sys.argv:
    for line in sys.stdin:
        req = json.loads(line)
        out = answer(req)
        out["id"] = req["id"]
        print(json.dumps(out), flush=True)
else:
    out = answer(json.loads(sys.stdin.readline()))
    out["oneshot"] = True
    print(json.dumps(out), flush=True)
`

func livePool(t *testing.T, max int, idle time.Duration) *LivePool {
	t.Helper()
	python := pythonForTests(t)
	engineDir := t.TempDir()
	pkg := filepath.Join(engineDir, "musyric")
	if err := os.MkdirAll(pkg, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkg, "__init__.py"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkg, "worker.py"), []byte(fakeLiveWorker), 0o600); err != nil {
		t.Fatal(err)
	}
	pool := &LivePool{Engine: Engine{Python: python, EngineDir: engineDir, DataDir: t.TempDir()}, MaxProcs: max, IdleTimeout: idle}
	t.Cleanup(pool.Close)
	return pool
}

func pidOf(t *testing.T, pool *LivePool, user string) int {
	t.Helper()
	out, err := pool.Call(context.Background(), user, "pid", map[string]any{})
	if err != nil {
		t.Fatalf("pid for %s: %v", user, err)
	}
	var pid int
	if err = json.Unmarshal(out, &pid); err != nil {
		t.Fatal(err)
	}
	return pid
}

func TestLivePoolReusesOneProcessPerUserAndKeepsUsersApart(t *testing.T) {
	pool := livePool(t, 4, time.Minute)
	alice, bob := uuid.NewString(), uuid.NewString()
	a1, a2, b1 := pidOf(t, pool, alice), pidOf(t, pool, alice), pidOf(t, pool, bob)
	if a1 != a2 {
		t.Fatalf("alice got two processes: %d, %d", a1, a2)
	}
	if a1 == b1 {
		t.Fatal("alice and bob share a process")
	}
	out, err := pool.Call(context.Background(), bob, "dirs", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	var dirs []string
	if err = json.Unmarshal(out, &dirs); err != nil {
		t.Fatal(err)
	}
	if len(dirs) != 2 || !strings.Contains(dirs[0], bob) || strings.Contains(dirs[0], alice) || !strings.Contains(dirs[1], bob) {
		t.Fatalf("bob's process has the wrong folders: %v", dirs)
	}
	t.Setenv("JWT_SECRET", "must-not-leak")
	carol := uuid.NewString()
	out, err = pool.Call(context.Background(), carol, "secret", map[string]any{})
	if err != nil || string(out) != "[]" {
		t.Fatalf("server secrets reached the live engine: %s %v", out, err)
	}
}

func TestLivePoolEngineErrorKeepsTheProcess(t *testing.T) {
	pool := livePool(t, 4, time.Minute)
	user := uuid.NewString()
	before := pidOf(t, pool, user)
	_, err := pool.Call(context.Background(), user, "boom", map[string]any{})
	var engineErr *EngineError
	if !errors.As(err, &engineErr) || engineErr.Message != "iTunes said no" {
		t.Fatalf("want the engine's message, got %v", err)
	}
	if after := pidOf(t, pool, user); after != before {
		t.Fatal("an engine error restarted the process")
	}
}

func TestLivePoolCrashFallsBackOneShotAndRestarts(t *testing.T) {
	pool := livePool(t, 4, time.Minute)
	user := uuid.NewString()
	before := pidOf(t, pool, user)
	if _, err := pool.Call(context.Background(), user, "crash", map[string]any{}); !errors.Is(err, errLiveUnavailable) {
		t.Fatalf("a crash must ask for a one-shot retry, got %v", err)
	}
	svc := &Service{Engine: pool.Engine, Live: pool}
	out, err := svc.quick(context.Background(), user, "crash", map[string]any{})
	if err == nil {
		t.Fatalf("crash cannot succeed one-shot either, got %s", out)
	}
	if after := pidOf(t, pool, user); after == before {
		t.Fatal("the crashed process was reused")
	}
}

func TestLivePoolCancelStopsTheProcess(t *testing.T) {
	pool := livePool(t, 4, time.Minute)
	user := uuid.NewString()
	before := pidOf(t, pool, user)
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := pool.Call(ctx, user, "slow", map[string]any{}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("want the deadline, got %v", err)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatal("cancel waited for the slow answer")
	}
	if after := pidOf(t, pool, user); after == before {
		t.Fatal("a process with an abandoned request was reused (its late answer could reach the next caller)")
	}
}

func TestLivePoolLimitEvictsTheIdlestAndIdleProcessesStop(t *testing.T) {
	pool := livePool(t, 1, 400*time.Millisecond)
	alice, bob := uuid.NewString(), uuid.NewString()
	pidOf(t, pool, alice)
	pidOf(t, pool, bob)
	if n := pool.Size(); n != 1 {
		t.Fatalf("limit 1 but %d processes", n)
	}
	deadline := time.Now().Add(5 * time.Second)
	for pool.Size() != 0 {
		if time.Now().After(deadline) {
			t.Fatal("idle process was not stopped")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestServiceQuickUsesOneShotWhenPoolIsOff(t *testing.T) {
	pool := livePool(t, 4, time.Minute)
	svc := &Service{Engine: pool.Engine}
	out, err := svc.quick(context.Background(), uuid.NewString(), "pid", map[string]any{})
	if err != nil || len(out) == 0 {
		t.Fatalf("one-shot path failed: %s %v", out, err)
	}
}

func TestLivePoolParallelRequestsGetTheirOwnAnswers(t *testing.T) {
	pool := livePool(t, 2, time.Minute)
	users := []string{uuid.NewString(), uuid.NewString(), uuid.NewString()}
	type result struct {
		user string
		dirs []string
		err  error
	}
	results := make(chan result, 30)
	for i := 0; i < 30; i++ {
		user := users[i%len(users)]
		go func() {
			out, err := (&Service{Engine: pool.Engine, Live: pool}).quick(context.Background(), user, "dirs", map[string]any{})
			var dirs []string
			if err == nil {
				err = json.Unmarshal(out, &dirs)
			}
			results <- result{user, dirs, err}
		}()
	}
	for i := 0; i < 30; i++ {
		r := <-results
		if r.err != nil {
			t.Fatal(r.err)
		}
		if len(r.dirs) != 2 || !strings.Contains(r.dirs[0], r.user) {
			t.Fatalf("%s received someone else's answer: %v", r.user, r.dirs)
		}
	}
	if n := pool.Size(); n > 2 {
		t.Fatalf("limit 2 but %d processes", n)
	}
}
