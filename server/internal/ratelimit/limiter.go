package ratelimit

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/RidhuanDEV/Mu-syr-ic/server/internal/config"
)

type bucket struct {
	Count   int64
	Expires time.Time
}
type Limiter struct {
	namespace string
	now       func() time.Time
	mu        sync.Mutex
	memory    map[string]bucket
}

func New(
	namespace string,
) *Limiter {
	return &Limiter{
		namespace: namespace,
		now:       time.Now,
		memory:    map[string]bucket{},
	}
}


func (l *Limiter) Allow(ctx context.Context, group, key string, rate config.Rate) (bool, error) {
	_ = ctx
	window := time.Duration(rate.WindowMS) * time.Millisecond
	windowID := l.now().UnixMilli() / rate.WindowMS
	fullKey := fmt.Sprintf("%s:ratelimit:%s:%s:%d", l.namespace, group, key, windowID)
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prune()
	b := l.memory[fullKey]
	if b.Count == 0 {
		b.Expires = l.now().Add(window)
	}
	b.Count++
	l.memory[fullKey] = b
	return b.Count <= rate.Max, nil
}

const maxMemoryBuckets = 10000

// prune bounds the memory store: drop expired buckets, then arbitrary ones down
// to 90% of the cap, so the O(n) sweep runs once per batch instead of on every
// request. A flood of distinct keys can therefore reset some counters early;
// the shared Redis store is required for production limits anyway.
func (l *Limiter) prune() {
	if len(l.memory) < maxMemoryBuckets {
		return
	}
	now := l.now()
	for k, v := range l.memory {
		if now.After(v.Expires) {
			delete(l.memory, k)
		}
	}
	target := maxMemoryBuckets * 9 / 10
	for k := range l.memory {
		if len(l.memory) <= target {
			break
		}
		delete(l.memory, k)
	}
}
