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

// fakeSharedWorker speaks musyric/worker.py's shared --serve protocol (threads, ids, per-request folders) and
// its one-shot protocol.
const fakeSharedWorker = `
import json, os, sys, threading, time
from concurrent.futures import ThreadPoolExecutor

lock = threading.Lock()
def emit(obj):
    with lock:
        print(json.dumps(obj), flush=True)

def answer(req, music_dir):
    m = req.get("method")
    if m == "pid":
        return {"result": os.getpid()}
    if m == "dirs":
        time.sleep(0.02)
        return {"result": music_dir}
    if m == "boom":
        return {"error": "iTunes said no"}
    if m == "crash":
        os._exit(3)
    if m == "slow":
        time.sleep(3)
        return {"result": "late"}
    if m == "secret":
        return {"result": sorted(k for k in os.environ if "SECRET" in k)}
    return {"error": "unknown method"}

def handle(line):
    req = json.loads(line)
    root = os.environ["MUSYRIC_USERS_ROOT"]
    music = req["user"]["music_dir"]
    if not music.startswith(root):
        emit({"id": req["id"], "error": "outside"})
        return
    out = answer(req, music)
    out["id"] = req["id"]
    emit(out)

if "--serve" in sys.argv:
    with ThreadPoolExecutor(max_workers=int(os.environ.get("MUSYRIC_SERVE_THREADS", "8"))) as pool:
        for line in sys.stdin:
            if line.strip():
                pool.submit(handle, line)
else:
    req = json.loads(sys.stdin.readline())
    out = answer(req, os.environ["MUSYRIC_MUSIC_DIR"])
    print(json.dumps(out), flush=True)
`

func sharedEngine(t *testing.T) *SharedEngine {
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
	if err := os.WriteFile(filepath.Join(pkg, "worker.py"), []byte(fakeSharedWorker), 0o600); err != nil {
		t.Fatal(err)
	}
	shared := &SharedEngine{Engine: Engine{Python: python, EngineDir: engineDir, DataDir: t.TempDir()}, Threads: 4}
	t.Cleanup(shared.Close)
	return shared
}

func call(t *testing.T, s *SharedEngine, user, method string) (json.RawMessage, error) {
	t.Helper()
	return s.Call(context.Background(), user, method, map[string]any{})
}

func TestSharedEngineServesEveryUserFromOneProcess(t *testing.T) {
	s := sharedEngine(t)
	alice, bob := uuid.NewString(), uuid.NewString()
	a, err := call(t, s, alice, "pid")
	if err != nil {
		t.Fatal(err)
	}
	b, err := call(t, s, bob, "pid")
	if err != nil {
		t.Fatal(err)
	}
	if string(a) != string(b) {
		t.Fatalf("expected one shared process, got pids %s and %s", a, b)
	}
	out, err := call(t, s, bob, "dirs")
	if err != nil || !strings.Contains(string(out), bob) || strings.Contains(string(out), alice) {
		t.Fatalf("bob's request ran with the wrong folder: %s %v", out, err)
	}
	t.Setenv("JWT_SECRET", "must-not-leak")
	s.Close() // restart with the secret in the server's environment
	s2 := &SharedEngine{Engine: s.Engine, Threads: 2}
	defer s2.Close()
	if out, err = s2.Call(context.Background(), alice, "secret", map[string]any{}); err != nil || string(out) != "[]" {
		t.Fatalf("server secrets reached the engine: %s %v", out, err)
	}
}

func TestSharedEngineParallelUsersGetTheirOwnAnswers(t *testing.T) {
	s := sharedEngine(t)
	users := []string{uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()}
	type result struct {
		user string
		out  string
		err  error
	}
	results := make(chan result, 40)
	for i := 0; i < 40; i++ {
		user := users[i%len(users)]
		go func() {
			out, err := (&Service{Engine: s.Engine, Shared: s}).quick(context.Background(), user, "dirs", map[string]any{})
			results <- result{user, string(out), err}
		}()
	}
	for i := 0; i < 40; i++ {
		r := <-results
		if r.err != nil {
			t.Fatal(r.err)
		}
		if !strings.Contains(r.out, r.user) {
			t.Fatalf("%s received someone else's answer: %s", r.user, r.out)
		}
	}
}

func TestSharedEngineCancelLeavesOtherUsersAlone(t *testing.T) {
	s := sharedEngine(t)
	alice, bob := uuid.NewString(), uuid.NewString()
	before, err := call(t, s, alice, "pid")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, err = s.Call(ctx, alice, "slow", map[string]any{}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("want the deadline, got %v", err)
	}
	out, err := call(t, s, bob, "dirs")
	if err != nil || !strings.Contains(string(out), bob) {
		t.Fatalf("bob was affected by alice's cancelled request: %s %v", out, err)
	}
	after, err := call(t, s, bob, "pid")
	if err != nil || string(after) != string(before) {
		t.Fatalf("cancelling one request restarted the shared process: %s -> %s (%v)", before, after, err)
	}
}

func TestSharedEngineErrorAndCrashRecovery(t *testing.T) {
	s := sharedEngine(t)
	user := uuid.NewString()
	_, err := call(t, s, user, "boom")
	var engineErr *EngineError
	if !errors.As(err, &engineErr) || engineErr.Message != "iTunes said no" {
		t.Fatalf("want the engine's message, got %v", err)
	}
	before, err := call(t, s, user, "pid")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = call(t, s, user, "crash"); !errors.Is(err, errLiveUnavailable) {
		t.Fatalf("a crash must ask for a one-shot retry, got %v", err)
	}
	after, err := call(t, s, user, "pid")
	if err != nil || string(after) == string(before) {
		t.Fatalf("the crashed process was not replaced: %s -> %s (%v)", before, after, err)
	}
}

func TestServiceQuickFallsBackWhenSharedEngineIsOff(t *testing.T) {
	s := sharedEngine(t)
	user := uuid.NewString()
	out, err := (&Service{Engine: s.Engine}).quick(context.Background(), user, "dirs", map[string]any{})
	if err != nil || !strings.Contains(string(out), user) {
		t.Fatalf("one-shot path failed: %s %v", out, err)
	}
	s.Close()
	out, err = (&Service{Engine: s.Engine, Shared: s}).quick(context.Background(), user, "dirs", map[string]any{})
	if err != nil || !strings.Contains(string(out), user) {
		t.Fatalf("a closed shared engine must fall back to one-shot: %s %v", out, err)
	}
}
