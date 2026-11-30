package cache_test

import (
	"context"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"video-canvas/internal/cache"
)

func TestHualongSelectionRedisAtomicallyConsumes(t *testing.T) {
	addr := os.Getenv("TEST_REDIS_ADDR")
	if addr == "" {
		t.Skip("设置 TEST_REDIS_ADDR 验证真实 Redis GETDEL")
	}
	rdb := redis.NewClient(&redis.Options{Addr: addr})
	defer rdb.Close()
	store := cache.NewHualongSelectionStore(rdb)
	ctx := context.Background()
	id := uniq("selection")
	if err := store.Save(ctx, id, "test-pending-json", 300*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if ttl := rdb.PTTL(ctx, "hualong:selection:"+id).Val(); ttl <= 0 || ttl > 300*time.Millisecond {
		t.Fatal("Redis TTL 没有正确设置")
	}
	if got, err := store.Load(ctx, id); err != nil || got != "test-pending-json" {
		t.Fatal("获取选项不应消费pending")
	}
	var success atomic.Int32
	var wg sync.WaitGroup
	for range 16 {
		wg.Go(func() {
			got, err := store.Take(ctx, id)
			if err != nil {
				t.Error(err)
			}
			if got != "" {
				success.Add(1)
			}
		})
	}
	wg.Wait()
	if success.Load() != 1 {
		t.Fatal("真实 Redis 并发 GETDEL 必须只有一个消费者")
	}
	if err := store.Save(ctx, id, "test-expiring", 30*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(time.Second)
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		got, err := store.Load(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if got == "" {
			break
		}
		select {
		case <-tick.C:
		case <-deadline:
			t.Fatal("Redis pending 未过期")
		}
	}
}
