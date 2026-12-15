package app

import (
	"time"

	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/auth"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/config"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/sqlc"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/permission"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/role"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/user"
	"log/slog"
)

type Services struct {
	Auth        *auth.Service
	Users       *user.Service
	Roles       *role.Service
	Permissions *permission.Service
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
	}
}

func days(n int) time.Duration { return time.Duration(n) * 24 * time.Hour }
