package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"video-canvas/internal/llmgateway"
	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
)

const (
	localAgentReceiptRunning        = "running"
	localAgentReceiptSucceeded      = "succeeded"
	localAgentReceiptFailed         = "failed"
	localAgentReceiptResultExpired  = "agent_result_expired"
	localAgentReceiptRuntimeRestart = "agent_runtime_restarted"
	localAgentReceiptInterrupted    = "agent_call_interrupted"
	localAgentReceiptOutputTooLarge = "agent_output_too_large"
	localAgentReceiptMemoryBudget   = "agent_memory_budget_exceeded"
	localAgentReceiptActionFailed   = "agent_action_failed"
	localAgentExpiredMessage        = "同一幂等键的服务器临时结果已过期；为避免重复扣费不会重新执行，请确认后使用新的幂等键明确重试"
	localAgentRestartedMessage      = "服务已重启，同一幂等键的结果无法恢复；为避免重复扣费不会重新执行，请确认后使用新的幂等键明确重试"
	localAgentInterruptedMessage    = "模型调用已中断，是否已产生费用无法仅凭本地状态确定；同一幂等键不会重试，请先核对账户后使用新键"
	localAgentOutputTooLargeMessage = "模型已返回结果，但结果超过服务器临时内存上限；为避免重复扣费不会重新执行，请确认后使用新的幂等键"
	localAgentMemoryBudgetMessage   = "模型已返回结果，但服务器整体临时内存预算不足；为避免重复扣费不会重新执行，请确认后使用新的幂等键"
)

var errLocalAgentOutputLimit = errors.New("本地 Agent 输出超过内存限制")

type localAgentExecutionError struct {
	public *errcode.Error
	cause  error
}

func (e *localAgentExecutionError) Error() string   { return e.public.Error() }
func (e *localAgentExecutionError) Unwrap() []error { return []error{e.public, e.cause} }

func localAgentPublicError(public *errcode.Error, cause error) error {
	if cause == nil {
		return public
	}
	return &localAgentExecutionError{public: public, cause: cause}
}

func localAgentPositive(value, fallback int64) int64 {
	if value <= 0 {
		return fallback
	}
	return value
}

func localAgentPositiveInt(value, fallback int) int {
	if value <= 0 {
		return fallback
	}
	return value
}

func localAgentPositiveDuration(value, fallback time.Duration) time.Duration {
	if value <= 0 {
		return fallback
	}
	return value
}

// MaxRequestBodyBytes 返回本地 Agent JSON 请求体的硬上限。
func (s *LocalAgentService) MaxRequestBodyBytes() int64 { return s.maxRequestBytes }

// Close 停止缓存清理并取消仍在执行的本地 Agent 调用。
func (s *LocalAgentService) Close() {
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		for _, entry := range s.cache {
			if entry.cancel != nil {
				entry.cancel()
			}
		}
		s.mu.Unlock()
		if s.cleanupCancel != nil {
			s.cleanupCancel()
		}
	})
	if s.cleanupDone != nil {
		<-s.cleanupDone
	}
	s.activeWG.Wait()
}

func (s *LocalAgentService) startCleanupLoop() {
	ctx, cancel := context.WithCancel(localRuntimePrivateContext())
	s.cleanupCancel = cancel
	s.cleanupDone = make(chan struct{})
	go func() {
		defer close(s.cleanupDone)
		ticker := time.NewTicker(s.cleanupInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.expireCache(s.now())
			}
		}
	}()
}

func localAgentRequestBytes(req *model.LocalAgentExecuteReq) (int64, error) {
	raw, err := json.Marshal(req)
	if err != nil {
		return 0, err
	}
	return int64(len(raw)), nil
}

func (s *LocalAgentService) reserveEntry(cacheKey string, userID uint64, requestBytes int64) (*localAgentCacheEntry, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, false, errcode.ErrAgentUnavailable.WithMsg("本地 Agent 服务正在关闭")
	}
	if entry := s.cache[cacheKey]; entry != nil {
		return entry, false, nil
	}
	if len(s.cache) >= s.maxCache || s.active >= s.maxConcurrent ||
		s.activeByUser[userID] >= s.maxConcurrentPerUser {
		return nil, false, errcode.ErrTooManyReqs.WithMsg("本地 Agent 计算请求过多，请稍后重试")
	}
	if s.cacheBytes+requestBytes > s.maxMemoryBytes {
		return nil, false, errcode.ErrTooManyReqs.WithMsg("本地 Agent 临时内存预算已满，请稍后重试")
	}
	entry := &localAgentCacheEntry{userID: userID, done: make(chan struct{}), bytes: requestBytes}
	s.cache[cacheKey] = entry
	s.cacheBytes += requestBytes
	s.active++
	s.activeByUser[userID]++
	s.activeWG.Add(1)
	return entry, true, nil
}

func waitLocalAgentEntry(ctx context.Context, entry *localAgentCacheEntry) (*model.LocalAgentExecuteResp, error) {
	select {
	case <-entry.done:
		return entry.response, entry.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *LocalAgentService) finishEntry(cacheKey string, entry *localAgentCacheEntry, response *model.LocalAgentExecuteResp, err error, resultBytes int64, keep bool) (bool, error) {
	s.mu.Lock()
	oldBytes := entry.bytes
	if keep && resultBytes+int64(len(cacheKey)) > s.maxResultBytes {
		keep = false
		response, err = nil, localAgentRecoveryError(localAgentReceiptOutputTooLarge)
	}
	if keep && s.cacheBytes-oldBytes+resultBytes+int64(len(cacheKey)) > s.maxMemoryBytes {
		keep = false
		response, err = nil, localAgentRecoveryError(localAgentReceiptMemoryBudget)
	}
	entry.response, entry.err = response, err
	if keep {
		entry.expiresAt = s.now().Add(s.ttl)
		entry.bytes = resultBytes + int64(len(cacheKey))
		s.cacheBytes += entry.bytes - oldBytes
	} else {
		s.cacheBytes -= oldBytes
		delete(s.cache, cacheKey)
	}
	entry.cancel = nil
	s.active--
	s.activeByUser[entry.userID]--
	if s.activeByUser[entry.userID] <= 0 {
		delete(s.activeByUser, entry.userID)
	}
	close(entry.done)
	s.mu.Unlock()
	s.activeWG.Done()
	return keep, err
}

func (s *LocalAgentService) executeOwner(ctx context.Context, userID uint64, rawKey, cacheKey, credentialRef string, entry *localAgentCacheEntry, req *model.LocalAgentExecuteReq) (*model.LocalAgentExecuteResp, error) {
	action := strings.TrimSpace(req.Action)
	row, inserted, err := s.newAgentReceipt(ctx, userID, rawKey, action)
	if err != nil {
		_, _ = s.finishEntry(cacheKey, entry, nil, err, 0, false)
		return nil, err
	}
	s.mu.Lock()
	entry.receiptID, entry.receiptVersionValue = row.ID, row.Version
	entry.receiptGeneration = row.GenerationStatus
	s.mu.Unlock()
	if !inserted {
		code := localAgentReceiptRuntimeRestart
		if row.MemoryStatus == model.LocalRuntimeMemoryReady {
			code = localAgentReceiptResultExpired
		}
		s.markReceiptUnknown(ctx, row, code)
		publicErr := localAgentRecoveryError(code)
		_, _ = s.finishEntry(cacheKey, entry, nil, publicErr, 0, true)
		return nil, publicErr
	}

	response, executeErr := s.runOwnedCall(ctx, userID, credentialRef, entry, req)
	if executeErr != nil {
		return s.finishExecutionError(ctx, cacheKey, entry, action, executeErr)
	}
	resultBytes, sizeErr := localAgentResultBytes(response)
	if sizeErr != nil {
		publicErr := localAgentPublicError(errcode.ErrAgentUnavailable, sizeErr)
		s.completeReceipt(ctx, entry, model.TaskFailed, model.TaskFailed, model.LocalRuntimeMemoryFailed, localAgentReceiptActionFailed)
		_, _ = s.finishEntry(cacheKey, entry, nil, publicErr, 0, true)
		return nil, publicErr
	}
	if resultBytes > s.maxResultBytes || resultBytes+int64(len(cacheKey)) > s.maxMemoryBytes {
		publicErr := localAgentRecoveryError(localAgentReceiptOutputTooLarge)
		s.completeReceipt(ctx, entry, model.LocalRuntimeTaskUnknown, model.LocalRuntimeGenerationSucceeded,
			model.LocalRuntimeMemoryFailed, localAgentReceiptOutputTooLarge)
		_, _ = s.finishEntry(cacheKey, entry, nil, publicErr, 0, true)
		return nil, publicErr
	}

	s.completeReceipt(ctx, entry, model.TaskSucceeded, model.LocalRuntimeGenerationSucceeded,
		model.LocalRuntimeMemoryReady, "")
	stored, finalErr := s.finishEntry(cacheKey, entry, response, nil, resultBytes, true)
	if !stored {
		s.completeReceipt(ctx, entry, model.LocalRuntimeTaskUnknown, model.LocalRuntimeGenerationSucceeded,
			model.LocalRuntimeMemoryFailed, localAgentReceiptMemoryBudget)
		return nil, finalErr
	}
	return response, nil
}

func (s *LocalAgentService) runOwnedCall(ctx context.Context, userID uint64, credentialRef string, entry *localAgentCacheEntry, req *model.LocalAgentExecuteReq) (*model.LocalAgentExecuteResp, error) {
	callCtx, cancel := context.WithTimeout(ctx, s.callTimeout)
	s.mu.Lock()
	entry.cancel = cancel
	responseID := localAgentResponseID(entry.receiptID)
	s.mu.Unlock()
	defer cancel()

	response, err := s.executeOwned(callCtx, userID, responseID, credentialRef, req)
	s.mu.Lock()
	if entry.cancel != nil {
		entry.cancel = nil
	}
	s.mu.Unlock()
	return response, err
}

func (s *LocalAgentService) finishExecutionError(ctx context.Context, cacheKey string, entry *localAgentCacheEntry, action string, err error) (*model.LocalAgentExecuteResp, error) {
	if errors.Is(err, errLocalAgentOutputLimit) {
		publicErr := localAgentRecoveryError(localAgentReceiptOutputTooLarge)
		s.completeReceipt(ctx, entry, model.LocalRuntimeTaskUnknown, model.LocalRuntimeTaskUnknown,
			model.LocalRuntimeMemoryFailed, localAgentReceiptOutputTooLarge)
		_, _ = s.finishEntry(cacheKey, entry, nil, publicErr, 0, true)
		return nil, publicErr
	}
	publicErr := localAgentPublicFailure(err)
	if localAgentActionUsesModel(action) && localAgentAmbiguousFailure(err) {
		code := localAgentReceiptInterrupted
		publicErr = localAgentRecoveryError(code)
		s.completeReceipt(ctx, entry, model.LocalRuntimeTaskUnknown, model.LocalRuntimeTaskUnknown,
			model.LocalRuntimeTaskUnknown, code)
		_, _ = s.finishEntry(cacheKey, entry, nil, publicErr, 0, true)
		return nil, publicErr
	}
	s.completeReceipt(ctx, entry, model.TaskFailed, model.TaskFailed,
		model.LocalRuntimeMemorySkipped, localAgentReceiptActionFailed)
	_, _ = s.finishEntry(cacheKey, entry, nil, publicErr, 0, true)
	return nil, publicErr
}

func localAgentPublicFailure(err error) error {
	var business *errcode.Error
	if errors.As(err, &business) {
		return err
	}
	return localAgentPublicError(errcode.ErrAgentUnavailable, err)
}

func localAgentCallFailure(err error) error {
	return localAgentPublicFailure(err)
}

func localAgentActionUsesModel(action string) bool {
	return action != "drama.estimate" && action != "marketing.quote"
}

func localAgentAmbiguousFailure(err error) bool {
	var upstream *llmgateway.UpstreamError
	if errors.As(err, &upstream) {
		return false
	}
	return errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, llmgateway.ErrIdleTimeout) || errors.Is(err, llmgateway.ErrStreamTruncated) ||
		errors.Is(err, errLocalAgentOutputLimit)
}

func (s *LocalAgentService) expireCache(now time.Time) {
	s.mu.Lock()
	expired := make([]*localAgentCacheEntry, 0)
	for key, entry := range s.cache {
		select {
		case <-entry.done:
			if !entry.expiresAt.After(now) {
				s.cacheBytes -= entry.bytes
				delete(s.cache, key)
				expired = append(expired, entry)
			}
		default:
		}
	}
	s.mu.Unlock()
	for _, entry := range expired {
		ctx, cancel := context.WithTimeout(localRuntimePrivateContext(), 3*time.Second)
		s.expireReceipt(ctx, entry)
		cancel()
	}
}

func (s *LocalAgentService) newAgentReceipt(ctx context.Context, userID uint64, rawKey, action string) (*model.LocalRuntimeTaskReceipt, bool, error) {
	now := s.now()
	row := &model.LocalRuntimeTaskReceipt{
		UserID: userID, IdempotencyKey: localAgentReceiptKey(rawKey), ModelKey: localAgentReceiptModel(action),
		Status: localAgentReceiptRunning, GenerationStatus: localAgentReceiptRunning,
		MemoryStatus: model.LocalRuntimeMemoryPending, Version: 1, CreatedAt: now, UpdatedAt: now,
	}
	inserted, err := s.repo.Create(ctx, row)
	if err != nil {
		return nil, false, err
	}
	if inserted {
		return row, true, nil
	}
	existing, err := s.repo.FindByIdempotencyKey(ctx, userID, row.IdempotencyKey)
	if err != nil {
		return nil, false, err
	}
	return existing, false, nil
}

func (s *LocalAgentService) completeReceipt(ctx context.Context, entry *localAgentCacheEntry, status, generation, memory, code string) {
	if entry.receiptID == 0 {
		return
	}
	row := &model.LocalRuntimeTaskReceipt{
		ID: entry.receiptID, UserID: entry.userID, Status: status,
		GenerationStatus: generation, MemoryStatus: memory, Recoverable: false,
		ErrorCode: code, ErrorMessage: "", Version: entry.receiptVersion() + 1, UpdatedAt: s.now(),
	}
	if err := s.repo.Update(ctx, row); err != nil {
		return
	}
	s.mu.Lock()
	entry.receiptVersionValue = row.Version
	entry.receiptGeneration = generation
	s.mu.Unlock()
}

func (e *localAgentCacheEntry) receiptVersion() int64 {
	return e.receiptVersionValue
}

func (s *LocalAgentService) expireReceipt(ctx context.Context, entry *localAgentCacheEntry) {
	if entry.receiptID == 0 {
		return
	}
	row := &model.LocalRuntimeTaskReceipt{
		ID: entry.receiptID, UserID: entry.userID, Status: model.LocalRuntimeTaskUnknown,
		GenerationStatus: entry.receiptGeneration, MemoryStatus: model.LocalRuntimeMemoryExpired,
		Recoverable: false, ErrorCode: localAgentReceiptResultExpired, Version: entry.receiptVersion() + 1, UpdatedAt: s.now(),
	}
	_ = s.repo.Update(ctx, row)
}

func (s *LocalAgentService) markReceiptUnknown(ctx context.Context, row *model.LocalRuntimeTaskReceipt, code string) {
	if row == nil || row.ID == 0 {
		return
	}
	generation := row.GenerationStatus
	if generation == "" {
		generation = model.LocalRuntimeTaskUnknown
	}
	row.Status, row.GenerationStatus = model.LocalRuntimeTaskUnknown, generation
	row.MemoryStatus = model.LocalRuntimeMemoryExpired
	row.Recoverable = false
	row.ErrorCode, row.ErrorMessage = code, ""
	row.Version++
	row.UpdatedAt = s.now()
	_ = s.repo.Update(ctx, row)
}

func localAgentRecoveryError(code string) error {
	switch code {
	case localAgentReceiptResultExpired:
		return errcode.ErrAgentUnavailable.WithMsg(localAgentExpiredMessage)
	case localAgentReceiptInterrupted:
		return errcode.ErrAgentUnavailable.WithMsg(localAgentInterruptedMessage)
	case localAgentReceiptOutputTooLarge:
		return errcode.ErrAgentUnavailable.WithMsg(localAgentOutputTooLargeMessage)
	case localAgentReceiptMemoryBudget:
		return errcode.ErrAgentUnavailable.WithMsg(localAgentMemoryBudgetMessage)
	default:
		return errcode.ErrAgentUnavailable.WithMsg(localAgentRestartedMessage)
	}
}

func localAgentReceiptKey(raw string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(raw)))
	return "agent:" + hex.EncodeToString(sum[:])
}

func localAgentReceiptModel(action string) string {
	value := "text:" + strings.TrimSpace(action)
	if len(value) > 128 {
		return value[:128]
	}
	return value
}

func localAgentResponseID(receiptID uint64) string {
	return strconv.FormatUint(receiptID, 16)
}

func localAgentResultBytes(response *model.LocalAgentExecuteResp) (int64, error) {
	raw, err := json.Marshal(response)
	if err != nil {
		return 0, fmt.Errorf("本地 Agent 结果无法计量: %w", err)
	}
	return int64(len(raw)), nil
}
