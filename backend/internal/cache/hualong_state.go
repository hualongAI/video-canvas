package cache

import (
	"context"
	"errors"
	"time"

	"github.com/redis/go-redis/v9"
)

// HualongStateStore 在 Redis 保存一次性 OAuth state，HTTP 层不直接访问 Redis。
type HualongStateStore struct{ rdb *redis.Client }

// NewHualongStateStore 创建授权状态存储；未启用 Redis 时拒绝写入。
func NewHualongStateStore(rdb *redis.Client) *HualongStateStore { return &HualongStateStore{rdb: rdb} }

// Set 保存 state 并设置有效期；Redis 未启用时失败，不能降级绕过浏览器校验。
func (s *HualongStateStore) Set(ctx context.Context, key, value string, ttl time.Duration) error {
	if s.rdb == nil {
		return errors.New("未启用 Redis")
	}
	return s.rdb.Set(ctx, key, value, ttl).Err()
}

// GetDel 原子消费一次性 state，不存在时返回 redis.Nil。
func (s *HualongStateStore) GetDel(ctx context.Context, key string) (string, error) {
	if s.rdb == nil {
		return "", errors.New("未启用 Redis")
	}
	return s.rdb.GetDel(ctx, key).Result()
}
