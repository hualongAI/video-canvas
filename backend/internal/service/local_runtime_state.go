package service

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strings"
	"time"

	"video-canvas/internal/model"
)

func (s *LocalRuntimeService) persistTask(ctx context.Context, task *localRuntimeTask) {
	if ctx == nil || ctx.Err() != nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(localRuntimePrivateContext(), localRuntimePersistFallbackTimeout)
		defer cancel()
	}
	task.mu.Lock()
	row := &model.LocalRuntimeTaskReceipt{
		ID: task.ID, UserID: task.UserID, IdempotencyKey: task.IdempotencyKey,
		ModelKey: task.ModelKey, Status: task.Status, GenerationStatus: task.GenerationStatus,
		MemoryStatus: task.MemoryStatus, ProviderTaskID: task.ProviderTaskID,
		Recoverable: task.Recoverable, ErrorCode: task.ErrorCode, ErrorMessage: task.ErrorMessage,
		Version: task.Version, CreatedAt: task.CreatedAt, UpdatedAt: task.UpdatedAt,
	}
	task.mu.Unlock()
	_ = s.repo.Update(ctx, row)
}

func (s *LocalRuntimeService) cleanupTasksLocked(now time.Time) {
	for id, task := range s.tasks {
		task.mu.Lock()
		expired := !now.Before(task.ExpiresAt)
		cancel := task.cancel
		key := localRuntimeTaskKey(task.UserID, task.IdempotencyKey)
		task.mu.Unlock()
		if !expired {
			continue
		}
		if cancel != nil {
			cancel()
		}
		delete(s.tasks, id)
		delete(s.taskByKey, key)
	}
}

func (s *LocalRuntimeService) activeTasksForUserLocked(userID uint64) int {
	count := 0
	for _, task := range s.tasks {
		task.mu.Lock()
		active := task.UserID == userID && !model.IsTerminalStatus(task.Status) && task.Status != model.LocalRuntimeTaskUnknown
		task.mu.Unlock()
		if active {
			count++
		}
	}
	return count
}

func localRuntimeTaskKey(userID uint64, key string) string {
	return fmt.Sprintf("%d:%s", userID, key)
}

func newLocalRuntimeIdempotencyKey() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return "local-" + hex.EncodeToString(raw[:]), nil
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func cloneIntPtr(value *int) *int {
	if value == nil {
		return nil
	}
	copied := *value
	return &copied
}

func cloneTimePtr(value *time.Time) *time.Time {
	if value == nil {
		return nil
	}
	copied := *value
	return &copied
}

func timePtr(value time.Time) *time.Time { return &value }
