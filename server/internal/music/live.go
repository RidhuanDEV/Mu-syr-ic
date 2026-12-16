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
	"sync"
	"time"
)

// LivePool keeps one long-lived `python -m musyric.worker --serve` per active user, so quick requests
// (search, track lists, library, lyrics) skip Python's start-up. A process belongs to exactly one user: the
// engine keeps its folders in process-wide settings, so users never share one. Downloads do not use the pool;
// each runs in its own process so cancelling it can stop that process.
type LivePool struct {
	Engine      Engine
	IdleTimeout time.Duration // a user's process stops after this long without requests (default 5 min)
	MaxProcs    int           // at most this many processes; beyond it requests run one-shot (default 8)

	mu     sync.Mutex
	procs  map[string]*liveProc
	closed bool
	once   sync.Once
	stop   chan struct{}
}

// errLiveUnavailable means the request did not run in a live process (pool full, start failed, or the process
// died before answering); the caller runs it one-shot instead.
var errLiveUnavailable = errors.New("live music engine unavailable")

type liveProc struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	lines  chan []byte // answer lines; closed when the process's stdout ends
	stderr *tailBuffer
	turn   sync.Mutex // one request at a time per user
	nextID int64      // guarded by turn

	// guarded by LivePool.mu
	lastUsed time.Time
	inflight int
	dead     bool
}

const (
	defaultLiveIdle = 5 * time.Minute
	defaultLiveMax  = 8
)

func (p *LivePool) idle() time.Duration {
	if p.IdleTimeout > 0 {
		return p.IdleTimeout
	}
	return defaultLiveIdle
}

func (p *LivePool) max() int {
	if p.MaxProcs > 0 {
		return p.MaxProcs
	}
	return defaultLiveMax
}

// Call runs one quick request in the user's live process. A failure the engine reported is an *EngineError;
// errLiveUnavailable means "run it one-shot"; a cancelled ctx stops the process (it may be mid-request).
func (p *LivePool) Call(ctx context.Context, userID, method string, params any) (json.RawMessage, error) {
	proc, err := p.acquire(userID)
	if err != nil {
		return nil, err
	}
	defer p.release(userID, proc)

	proc.turn.Lock()
	defer proc.turn.Unlock()
	if p.isDead(proc) {
		return nil, errLiveUnavailable
	}
	proc.nextID++
	id := proc.nextID
	request, err := json.Marshal(map[string]any{"id": id, "method": method, "params": params})
	if err != nil {
		return nil, err
	}
	if _, err = proc.stdin.Write(append(request, '\n')); err != nil {
		p.kill(userID, proc)
		return nil, errLiveUnavailable
	}
	for {
		select {
		case <-ctx.Done():
			p.kill(userID, proc) // the answer would arrive for nobody; a fresh process is cheaper than resyncing
			return nil, ctx.Err()
		case line, ok := <-proc.lines:
			if !ok {
				p.kill(userID, proc)
				return nil, errLiveUnavailable
			}
			var answer struct {
				ID     *int64          `json:"id"`
				Result json.RawMessage `json:"result"`
				Error  *string         `json:"error"`
			}
			if json.Unmarshal(line, &answer) != nil || answer.ID == nil {
				continue // not an answer line
			}
			if *answer.ID != id {
				p.kill(userID, proc) // out of step with the worker: never risk handing over another answer
				return nil, errLiveUnavailable
			}
			if answer.Error != nil {
				return nil, &EngineError{Message: *answer.Error}
			}
			return answer.Result, nil
		}
	}
}

func (p *LivePool) acquire(userID string) (*liveProc, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil, errLiveUnavailable
	}
	if p.procs == nil {
		p.procs = map[string]*liveProc{}
		p.stop = make(chan struct{})
		go p.reap()
	}
	if proc, ok := p.procs[userID]; ok && !proc.dead {
		proc.inflight++
		return proc, nil
	}
	if len(p.procs) >= p.max() && !p.evictIdleLocked() {
		return nil, errLiveUnavailable
	}
	proc, err := p.start(userID)
	if err != nil {
		return nil, errLiveUnavailable
	}
	proc.inflight = 1
	p.procs[userID] = proc
	return proc, nil
}

func (p *LivePool) release(userID string, proc *liveProc) {
	p.mu.Lock()
	defer p.mu.Unlock()
	proc.inflight--
	proc.lastUsed = time.Now()
	if proc.dead && p.procs[userID] == proc {
		delete(p.procs, userID)
	}
}

func (p *LivePool) isDead(proc *liveProc) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return proc.dead
}

// start launches the user's serving worker with the same restricted environment as one-shot requests.
func (p *LivePool) start(userID string) (*liveProc, error) {
	env, home, err := p.Engine.environment(userID)
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(home, 0o750); err != nil {
		return nil, err
	}
	cmd := exec.Command(p.Engine.Python, "-m", "musyric.worker", "--serve")
	cmd.Env = env
	cmd.Dir = home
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
		return nil, fmt.Errorf("start live music engine: %w", err)
	}
	proc := &liveProc{cmd: cmd, stdin: stdin, lines: make(chan []byte, 4), stderr: stderr, lastUsed: time.Now()}
	go func() {
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 64<<10), maxLine)
		for scanner.Scan() {
			proc.lines <- append([]byte(nil), scanner.Bytes()...)
		}
		close(proc.lines)
		_ = cmd.Wait()
	}()
	return proc, nil
}

// kill stops a process now and forgets it; the next request starts a fresh one.
func (p *LivePool) kill(userID string, proc *liveProc) {
	p.mu.Lock()
	proc.dead = true
	if p.procs[userID] == proc {
		delete(p.procs, userID)
	}
	p.mu.Unlock()
	_ = proc.stdin.Close()
	if proc.cmd.Process != nil {
		_ = proc.cmd.Process.Kill()
	}
	go drain(proc.lines) // let the reader goroutine reach Wait
}

// retire ends an idle process politely: closing stdin ends the serve loop; it is killed if it lingers.
func retire(proc *liveProc) {
	_ = proc.stdin.Close()
	go func() {
		timer := time.NewTimer(10 * time.Second)
		defer timer.Stop()
		for {
			select {
			case _, ok := <-proc.lines:
				if !ok {
					return
				}
			case <-timer.C:
				if proc.cmd.Process != nil {
					_ = proc.cmd.Process.Kill()
				}
				drain(proc.lines)
				return
			}
		}
	}()
}

func drain(lines <-chan []byte) {
	for range lines {
	}
}

// evictIdleLocked retires the least recently used process with no request in flight. Caller holds p.mu.
func (p *LivePool) evictIdleLocked() bool {
	var oldestID string
	var oldest *liveProc
	for id, proc := range p.procs {
		if proc.inflight == 0 && (oldest == nil || proc.lastUsed.Before(oldest.lastUsed)) {
			oldestID, oldest = id, proc
		}
	}
	if oldest == nil {
		return false
	}
	oldest.dead = true
	delete(p.procs, oldestID)
	retire(oldest)
	return true
}

func (p *LivePool) reap() {
	every := p.idle() / 2
	if every > 30*time.Second {
		every = 30 * time.Second
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-p.stop:
			return
		case now := <-ticker.C:
			p.mu.Lock()
			for id, proc := range p.procs {
				if proc.inflight == 0 && now.Sub(proc.lastUsed) >= p.idle() {
					proc.dead = true
					delete(p.procs, id)
					retire(proc)
				}
			}
			p.mu.Unlock()
		}
	}
}

// Size reports how many live processes are running (for tests and logs).
func (p *LivePool) Size() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.procs)
}

// Close stops every live process; later calls run one-shot.
func (p *LivePool) Close() {
	p.mu.Lock()
	p.closed = true
	procs := p.procs
	p.procs = nil
	p.mu.Unlock()
	p.once.Do(func() {
		if p.stop != nil {
			close(p.stop)
		}
	})
	for _, proc := range procs {
		retire(proc)
	}
}
