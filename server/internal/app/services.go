package app

import (
	"time"

	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/auth"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/config"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/musyricdb"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/sqlc"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/music"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/permission"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/role"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/updates"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/user"
	"log/slog"
)

type Services struct {
	Auth        *auth.Service
	Users       *user.Service
	Roles       *role.Service
	Permissions *permission.Service
	Music       *music.Service
	Updates     *updates.Service
}

// MusicEngine builds the engine from configuration; cmd/api also hands it to the job runner.
func MusicEngine(c config.Config) music.Engine {
	return music.Engine{Python: c.MusicPython, EngineDir: c.MusicEngineDir, DataDir: c.MusicDataDir}
}

func New(
	c config.Config,
	pool db.Connection,
	logger *slog.Logger,
) Services {
	_, _, _ = c, pool, logger
	var q sqlc.Querier = sqlc.New(nil)
	if pool != nil {
		q = pool.Queries()
	}
	var mq musyricdb.Querier
	if pool != nil {
		if musicQueries, err := pool.Musyric(); err == nil {
			mq = musicQueries
		} else if logger != nil {
			logger.Warn("music downloads disabled", "error", err)
		}
	}
	r := &role.Service{
		Pool:    pool,
		Queries: q,
	}
	return Services{
		Auth: &auth.Service{
			Pool:            pool,
			Queries:         q,
			Secret:          []byte(c.JWTSecret),
			Issuer:          c.JWTIssuer,
			Audience:        c.JWTAudience,
			RefreshIdle:     days(c.RefreshIdleDays),
			RefreshAbsolute: days(c.RefreshAbsoluteDays),
		},
		Users: &user.Service{
			Pool:    pool,
			Queries: q,
			Roles:   r,
		},
		Roles: r,
		Permissions: &permission.Service{
			Pool:    pool,
			Queries: q,
		},
		Music: &music.Service{Queries: mq, Engine: MusicEngine(c), Shared: musicShared(c), Live: music.NewLiveProgressStore()},
		Updates: &updates.Service{
			DesktopRepo: c.UpdatesDesktopRepo,
			AndroidRepo: c.UpdatesAndroidRepo,
			GitHubToken: c.UpdatesGitHubToken,
			CacheTTL:    time.Duration(c.UpdatesCacheTTLSeconds) * time.Second,
		},
	}
}

// musicShared keeps one engine process warm for every user's quick requests; nil (off) when MUSIC_ENGINE_THREADS=0.
func musicShared(c config.Config) *music.SharedEngine {
	if c.MusicEngineThreads == 0 {
		return nil
	}
	return &music.SharedEngine{Engine: MusicEngine(c), Threads: c.MusicEngineThreads}
}

func days(n int) time.Duration { return time.Duration(n) * 24 * time.Hour }
