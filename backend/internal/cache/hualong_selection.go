package cache

import (
	"context"
	"errors"
	"time"

	"github.com/redis/go-redis/v9"
)

// HualongSelectionStore 只在 Redis 保存短期选择；Redis 未启用时拒绝授权。
type HualongSelectionStore struct {
	rdb *redis.Client
}

// NewHualongSelectionStore 创建待选存储，不使用进程内降级以免多实例重放。
func NewHualongSelectionStore(rdb *redis.Client) *HualongSelectionStore {
	return &HualongSelectionStore{rdb: rdb}
}

// Save 保存待选数据，有效期由 service 限制为主站剩余有效时间且不超过五分钟。
func (s *HualongSelectionStore) Save(ctx context.Context, id, value string, ttl time.Duration) error {
	if s.rdb == nil {
		return errors.New("未启用 Redis")
	}
	return s.rdb.Set(ctx, "hualong:selection:"+id, value, ttl).Err()
}

// Load 读取选项但不消费；不存在时返回空串。
func (s *HualongSelectionStore) Load(ctx context.Context, id string) (string, error) {
	if s.rdb == nil {
		return "", errors.New("未启用 Redis")
	}
	value, err := s.rdb.Get(ctx, "hualong:selection:"+id).Result()
	if errors.Is(err, redis.Nil) {
		return "", nil
	}
	return value, err
}

// Take 原子 GETDEL 领取待选数据；只有一个并发确认能成功，不存在返回空串。
func (s *HualongSelectionStore) Take(ctx context.Context, id string) (string, error) {
	if s.rdb == nil {
		return "", errors.New("未启用 Redis")
	}
	value, err := s.rdb.GetDel(ctx, "hualong:selection:"+id).Result()
	if errors.Is(err, redis.Nil) {
		return "", nil
	}
	return value, err
}
