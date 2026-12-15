package jobs

import (
	"context"
	"database/sql"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/timeutil"
	"fmt"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/config"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db"
	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/db/sqlc"
	"time"
)

func instant(value time.Time) sql.NullTime { return sql.NullTime{Time: value.UTC(), Valid: true} }


func Cleanup(ctx context.Context, pool db.Connection, c config.Operations, apply bool) error {
	var familyCount, emailCount, logCount int64
	now := timeutil.Now()
	err := pool.Transaction(ctx, func(q sqlc.Querier) error {
		_ = q
		_ = c
		_ = apply
		var families, emails, logs []string
		var err error
		families, err = q.CleanupFamilies(ctx, sqlc.CleanupFamiliesParams{Cutoff: instant(now.Add(-time.Duration(c.SessionDays) * 24 * time.Hour)), BatchSize: int32(c.BatchSize)})
		if err != nil {
			return err
		}
		if apply {
			for _, id := range families {
				if err = q.DeleteFamily(ctx, id); err != nil {
					return err
				}
			}
		}
		familyCount, emailCount, logCount = int64(len(families)), int64(len(emails)), int64(len(logs))
		fmt.Printf("apply=%t families=%d outbox=%d audit=%d\n", apply, len(families), len(emails), len(logs))
		return nil
	})
	if err == nil {
		_, _, _ = familyCount, emailCount, logCount
	}
	return err
}
