package music

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"time"
)

// SharedEngine keeps ONE long-lived `python -m musyric.worker --serve` for every user, so quick requests
// (search, track lists, library, lyrics) skip Python's start-up and share one interpreter's memory. Each
// request carries its user's folders; the worker runs it in a thread scoped to those folders
// (config.user_folders), requests of different users in parallel, one user's in turn. Answers are matched by
// id, so a cancelled request is simply forgotten: the process keeps serving everyone else. Downloads do not
// come here; each runs in its own process so cancelling it can stop that process.
type SharedEngine struct {
	Engine  Engine
	Threads int // worker threads in the process, and the cap on requests in flight (default 8)

	mu       sync.Mutex
	proc     *sharedProc
	slots    chan struct{}
	closed   bool
	failedAt time.Time // last failed start; retried after startBackoff
}

// errLiveUnavailable means the request did not run in the shared process (it could not start, or it stopped
// before answering); the caller runs it one-shot instead.
var errLiveUnavailable = errors.New("shared music engine unavailable")

const (
	defaultSharedThreads = 8
	startBackoff         = 10 * time.Second
)

type sharedAnswer struct {
	Result json.RawMessage `json:"result"`
	Error  *string         `json:"error"`
}

type sharedProc struct {
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	writeMu sync.Mutex
	done    chan struct{} // closed when the process's stdout ends

	mu      sync.Mutex
	nextID  int64
	pending map[int64]chan sharedAnswer
}

func (s *SharedEngine) threads() int {
	if s.Threads > 0 {
		return s.Threads
	}
	return defaultSharedThreads
}

// Call runs one quick request for userID. A failure the engine reported is an *EngineError;
// errLiveUnavailable means "run it one-shot".
func (s *SharedEngine) Call(ctx context.Context, userID, method string, params any) (json.RawMessage, error) {
	musicDir, dataDir, err := s.Engine.UserDirs(userID)
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(filepath.Dir(dataDir), 0o750); err != nil {
		return nil, fmt.Errorf("user folder: %w", err)
	}
	proc, slots, err := s.running()
	if err != nil {
		return nil, err
	}
	select { // bound the requests in flight to the worker's threads, so its queue never grows unbounded
	case slots <- struct{}{}:
		defer func() { <-slots }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	id, answers := proc.register()
	defer proc.forget(id)
	line, err := json.Marshal(map[string]any{
		"id":     id,
		"user":   map[string]string{"data_dir": dataDir, "music_dir": musicDir},
		"method": method,
		"params": params,
	})
	if err != nil {
		return nil, err
	}
	proc.writeMu.Lock()
	_, err = proc.stdin.Write(append(line, '\n'))
	proc.writeMu.Unlock()
	if err != nil {
		s.drop(proc)
		return nil, errLiveUnavailable
	}
	select {
	case answer := <-answers:
		if answer.Error != nil {
			return nil, &EngineError{Message: *answer.Error}
		}
		return answer.Result, nil
	case <-proc.done:
		return nil, errLiveUnavailable
	case <-ctx.Done():
		return nil, ctx.Err() // the late answer finds no waiter and is dropped; other users are unaffected
	}
}

// running returns the live process, starting it when needed (not more often than startBackoff after a failure).
func (s *SharedEngine) running() (*sharedProc, chan struct{}, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, nil, errLiveUnavailable
	}
	if s.slots == nil {
		s.slots = make(chan struct{}, s.threads())
	}
	if s.proc != nil {
		select {
		case <-s.proc.done:
			s.proc = nil
		default:
			return s.proc, s.slots, nil
		}
	}
	if !s.failedAt.IsZero() && time.Since(s.failedAt) < startBackoff {
		return nil, nil, errLiveUnavailable
	}
	proc, err := s.start()
	if err != nil {
		s.failedAt = time.Now()
		return nil, nil, errLiveUnavailable
	}
	s.failedAt = time.Time{}
	s.proc = proc
	return proc, s.slots, nil
}

func (s *SharedEngine) start() (*sharedProc, error) {
	env, err := s.Engine.baseEnvironment()
	if err != nil {
		return nil, err
	}
	usersRoot, err := filepath.Abs(s.Engine.DataDir)
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(usersRoot, 0o750); err != nil {
		return nil, err
	}
	cmd := exec.Command(s.Engine.Python, "-m", "musyric.worker", "--serve")
	cmd.Env = append(env,
		"HOME="+usersRoot,
		"MUSYRIC_USERS_ROOT="+usersRoot,
		"MUSYRIC_SERVE_THREADS="+strconv.Itoa(s.threads()),
	)
	cmd.Dir = usersRoot
	stderr := &tailBuffer{}
	cmd.Stderr = stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, fmt.Errorf("start shared music engine: %w", err)
	}
	proc := &sharedProc{cmd: cmd, stdin: stdin, done: make(chan struct{}), pending: map[int64]chan sharedAnswer{}}
	go proc.read(stdout)
	return proc, nil
}

// read hands each answer line to the request waiting for its id; it ends when the process's stdout ends.
func (p *sharedProc) read(stdout io.Reader) {
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64<<10), maxLine)
	for scanner.Scan() {
		var line struct {
			ID *int64 `json:"id"`
			sharedAnswer
		}
		if json.Unmarshal(scanner.Bytes(), &line) != nil || line.ID == nil {
			continue
		}
		p.mu.Lock()
		waiter, ok := p.pending[*line.ID]
		delete(p.pending, *line.ID)
		p.mu.Unlock()
		if ok {
			waiter <- line.sharedAnswer // buffered: never blocks the reader
		}
	}
	close(p.done)
	_ = p.cmd.Wait()
}

func (p *sharedProc) register() (int64, chan sharedAnswer) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.nextID++
	answers := make(chan sharedAnswer, 1)
	p.pending[p.nextID] = answers
	return p.nextID, answers
}

func (p *sharedProc) forget(id int64) {
	p.mu.Lock()
	delete(p.pending, id)
	p.mu.Unlock()
}

// drop stops a process that can no longer take requests; the next call starts a fresh one.
func (s *SharedEngine) drop(proc *sharedProc) {
	s.mu.Lock()
	if s.proc == proc {
		s.proc = nil
	}
	s.mu.Unlock()
	_ = proc.stdin.Close()
	if proc.cmd.Process != nil {
		_ = proc.cmd.Process.Kill()
	}
}

// Close ends the shared process (closing stdin lets it finish its current requests); later calls run one-shot.
func (s *SharedEngine) Close() {
	s.mu.Lock()
	s.closed = true
	proc := s.proc
	s.proc = nil
	s.mu.Unlock()
	if proc == nil {
		return
	}
	_ = proc.stdin.Close()
	select {
	case <-proc.done:
	case <-time.After(10 * time.Second):
		if proc.cmd.Process != nil {
			_ = proc.cmd.Process.Kill()
		}
	}
}

// PID of the running shared process, or 0 (for tests and logs).
func (s *SharedEngine) PID() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.proc == nil || s.proc.cmd.Process == nil {
		return 0
	}
	return s.proc.cmd.Process.Pid
}
