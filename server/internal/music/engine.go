// Package music runs the Musyric download engine (Python, in the repository's musyric package) for one user
// at a time and keeps each user's files in their own folder.
package music

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Engine starts `python -m musyric.worker` once per request. The process gets only the environment it needs:
// server secrets such as JWT_SECRET and DATABASE_URL never reach Python, yt-dlp or FFmpeg.
type Engine struct {
	Python      string // interpreter, e.g. python3
	EngineDir   string // folder that contains the musyric package
	DataDir     string // per-user folders live in DataDir/<user id>/
	RemoteMedia bool   // true when media lives in R2/S3 (sets MUSYRIC_REMOTE_MEDIA=1)
}

// EngineError is a failure the worker reported itself (bad input, no tracks, YouTube refused). It is final:
// running the same request again gives the same answer.
type EngineError struct{ Message string }

func (e *EngineError) Error() string { return e.Message }

// maxLine bounds one JSON line from the worker (lyrics and track lists stay far below it).
const maxLine = 4 << 20

var passEnv = []string{"PATH", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "SYSTEMROOT", "TEMP", "TMP", "MUSYRIC_COOKIES"}

// UserDirs returns the user's music folder and engine data folder. The user id must be a UUID, so it can
// never contain path separators or "..".
func (e Engine) UserDirs(userID string) (musicDir, dataDir string, err error) {
	if _, err = uuid.Parse(userID); err != nil {
		return "", "", errors.New("invalid user id")
	}
	base, err := filepath.Abs(filepath.Join(e.DataDir, userID))
	if err != nil {
		return "", "", err
	}
	return filepath.Join(base, "music"), filepath.Join(base, "engine"), nil
}

// baseEnvironment is what every engine process gets: the allowlisted variables and the engine's package path.
func (e Engine) baseEnvironment() ([]string, error) {
	engineDir, err := filepath.Abs(e.EngineDir)
	if err != nil {
		return nil, err
	}
	env := make([]string, 0, len(passEnv)+8)
	for _, key := range passEnv {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	env = append(env, "PYTHONPATH="+engineDir, "PYTHONUNBUFFERED=1", "PYTHONIOENCODING=utf-8")
	if e.RemoteMedia {
		env = append(env, "MUSYRIC_REMOTE_MEDIA=1")
	}
	return env, nil
}

// environment returns a one-shot worker's environment and its home folder (the user's base folder).
func (e Engine) environment(userID string) ([]string, string, error) {
	musicDir, dataDir, err := e.UserDirs(userID)
	if err != nil {
		return nil, "", err
	}
	env, err := e.baseEnvironment()
	if err != nil {
		return nil, "", err
	}
	home := filepath.Dir(dataDir)
	return append(env,
		"HOME="+home, // yt-dlp keeps its cache under HOME
		"MUSYRIC_DATA_DIR="+dataDir,
		"MUSYRIC_MUSIC_DIR="+musicDir,
	), home, nil
}

// interrupt asks the worker to stop (Python raises KeyboardInterrupt); where signals are unsupported it kills.
func interrupt(p *os.Process) error {
	if err := p.Signal(os.Interrupt); err != nil {
		return p.Kill()
	}
	return nil
}

type workerLine struct {
	Event  string          `json:"event"`
	Data   json.RawMessage `json:"data"`
	Result json.RawMessage `json:"result"`
	Error  *string         `json:"error"`
}

// Call runs one worker request and returns its result. onEvent (may be nil) receives each event's data in
// order. Cancelling ctx stops the process: first an interrupt, then a kill after a grace period.
func (e Engine) Call(ctx context.Context, userID, method string, params any, onEvent func(json.RawMessage)) (json.RawMessage, error) {
	env, home, err := e.environment(userID)
	if err != nil {
		return nil, err
	}
	request, err := json.Marshal(map[string]any{"method": method, "params": params})
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, e.Python, "-m", "musyric.worker")
	cmd.Env = env
	cmd.Dir = home
	if err = os.MkdirAll(home, 0o750); err != nil {
		return nil, fmt.Errorf("user folder: %w", err)
	}
	cmd.Stdin = bytes.NewReader(append(request, '\n'))
	cmd.Cancel = func() error { return interrupt(cmd.Process) }
	cmd.WaitDelay = 15 * time.Second
	var stderr tailBuffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, fmt.Errorf("start music engine: %w", err)
	}
	var final *workerLine
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64<<10), maxLine)
	for scanner.Scan() {
		var line workerLine
		if json.Unmarshal(scanner.Bytes(), &line) != nil {
			continue // the worker keeps stdout for protocol lines; skip anything else defensively
		}
		switch {
		case line.Event != "":
			if onEvent != nil {
				onEvent(line.Data)
			}
		case line.Error != nil || line.Result != nil:
			final = &line
		}
	}
	scanErr := scanner.Err()
	waitErr := cmd.Wait()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if final != nil && final.Error != nil {
		return nil, &EngineError{Message: *final.Error}
	}
	if final != nil && waitErr == nil {
		return final.Result, nil
	}
	if scanErr != nil {
		return nil, fmt.Errorf("music engine output: %w", scanErr)
	}
	return nil, fmt.Errorf("music engine stopped without an answer (%v): %s", waitErr, stderr.String())
}

// tailBuffer keeps the last few KiB of stderr for error messages in the server log.
type tailBuffer struct{ data []byte }

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.data = append(t.data, p...)
	if len(t.data) > 4096 {
		t.data = t.data[len(t.data)-4096:]
	}
	return len(p), nil
}

func (t *tailBuffer) String() string { return strings.TrimSpace(string(t.data)) }
