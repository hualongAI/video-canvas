package service

import (
	"context"
	"encoding/json"
	"time"

	"video-canvas/internal/model"
	"video-canvas/internal/provider"
)

func (s *LocalRuntimeService) startTaskPoll(task *localRuntimeTask) {
	s.submitMu.Lock()
	if s.closed {
		s.submitMu.Unlock()
		return
	}
	task.mu.Lock()
	if task.cancel != nil || task.DeadlineAt.IsZero() {
		task.mu.Unlock()
		s.submitMu.Unlock()
		return
	}
	ctx, cancel := context.WithDeadline(localRuntimePrivateContext(), task.DeadlineAt)
	task.cancel = cancel
	deadline := task.DeadlineAt
	task.mu.Unlock()
	s.pollWG.Add(1)
	s.submitMu.Unlock()
	go func() {
		defer s.pollWG.Done()
		s.pollTask(ctx, task, deadline)
	}()
}

func (s *LocalRuntimeService) pollTask(ctx context.Context, task *localRuntimeTask, deadline time.Time) {
	timer := time.NewTimer(s.opts.PollInterval)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			if time.Now().Before(deadline) {
				return
			}
			s.expireTask(localRuntimePrivateContext(), task)
			return
		case <-timer.C:
			done, err := s.pollOnce(ctx, task)
			if done {
				return
			}
			if err != nil && provider.ClassOf(err) != provider.ClassRetryable {
				s.handlePollFailure(localRuntimePrivateContext(), task)
				return
			}
			timer.Reset(s.opts.PollInterval)
		}
	}
}

func (s *LocalRuntimeService) pollOnce(ctx context.Context, task *localRuntimeTask) (bool, error) {
	task.mu.Lock()
	if !pollAllowedLocked(task) {
		task.mu.Unlock()
		return true, nil
	}
	snap := task.snapshot
	ref := task.taskRef
	task.mu.Unlock()
	result, err := s.executor.Query(ctx, snap, ref)
	if err != nil {
		return false, err
	}
	if err := validateLocalRuntimeQueryResult(result); err != nil {
		return false, &provider.Error{Class: provider.ClassTerminal, Message: err.Error(), Cause: err}
	}
	task.mu.Lock()
	if !pollAllowedLocked(task) {
		task.mu.Unlock()
		return true, nil
	}
	if result.State != nil {
		task.taskRef.State = append(json.RawMessage(nil), result.State...)
	}
	task.mu.Unlock()
	applied := s.applyQueryResult(ctx, task, result)
	return !applied || result.Status == provider.StatusSucceeded || result.Status == provider.StatusFailed, nil
}

func (s *LocalRuntimeService) applyQueryResult(ctx context.Context, task *localRuntimeTask, result *provider.QueryResult) bool {
	task.mu.Lock()
	if !pollAllowedLocked(task) {
		task.mu.Unlock()
		return false
	}
	switch result.Status {
	case provider.StatusQueued, provider.StatusRunning:
		task.Status, task.GenerationStatus = result.Status, result.Status
		task.MemoryStatus = model.LocalRuntimeMemoryPending
		task.Progress = result.Progress
		task.ErrorCode, task.ErrorMessage = "", ""
	case provider.StatusFailed:
		task.Status, task.GenerationStatus = model.TaskFailed, model.TaskFailed
		task.MemoryStatus = model.LocalRuntimeMemorySkipped
		task.ErrorCode, task.ErrorMessage = localRuntimeGenerationFailedCode, localRuntimeGenerationFailedMsg
		task.FinishedAt = timePtr(s.now())
	case provider.StatusSucceeded:
		progress := 100
		task.Status = model.TaskFinalizing
		task.GenerationStatus = model.LocalRuntimeGenerationSucceeded
		task.MemoryStatus = model.LocalRuntimeMemoryPending
		task.Progress = &progress
		task.outputs = append([]provider.Output(nil), result.Outputs...)
		task.saved = make([]bool, len(result.Outputs))
		task.ErrorCode, task.ErrorMessage = "", ""
	}
	task.Version++
	task.UpdatedAt = s.now()
	task.mu.Unlock()
	s.persistTask(ctx, task)
	return true
}

func (s *LocalRuntimeService) handlePollFailure(ctx context.Context, task *localRuntimeTask) {
	task.mu.Lock()
	if !pollAllowedLocked(task) {
		task.mu.Unlock()
		return
	}
	task.Status, task.GenerationStatus = model.TaskFailed, model.TaskFailed
	task.MemoryStatus = model.LocalRuntimeMemorySkipped
	task.ErrorCode, task.ErrorMessage = localRuntimeGenerationFailedCode, localRuntimeGenerationFailedMsg
	task.Version++
	task.UpdatedAt = s.now()
	task.FinishedAt = timePtr(s.now())
	task.mu.Unlock()
	s.persistTask(ctx, task)
}

func pollAllowedLocked(task *localRuntimeTask) bool {
	return !task.cancelRequested &&
		task.GenerationStatus != model.LocalRuntimeGenerationSucceeded &&
		!model.IsTerminalStatus(task.Status) &&
		task.Status != model.LocalRuntimeTaskUnknown
}

func (s *LocalRuntimeService) expireTask(ctx context.Context, task *localRuntimeTask) {
	task.mu.Lock()
	if task.Status == model.TaskFailed || task.Status == model.TaskCanceled || task.Status == model.TaskExpired {
		task.mu.Unlock()
		return
	}
	task.Status, task.GenerationStatus = model.TaskExpired, model.TaskExpired
	task.MemoryStatus = model.LocalRuntimeMemorySkipped
	task.ErrorCode, task.ErrorMessage = localRuntimeTaskExpiredCode, localRuntimeTaskExpiredMsg
	task.Version++
	task.UpdatedAt = s.now()
	task.FinishedAt = timePtr(s.now())
	task.mu.Unlock()
	s.persistTask(ctx, task)
}

func (s *LocalRuntimeService) setTaskStatus(ctx context.Context, task *localRuntimeTask, status, generationStatus, localStatus, errorCode, errorMessage string) {
	task.mu.Lock()
	task.Status, task.GenerationStatus, task.MemoryStatus = status, generationStatus, localStatus
	task.ErrorCode, task.ErrorMessage = errorCode, errorMessage
	task.Version++
	task.UpdatedAt = s.now()
	if model.IsTerminalStatus(status) || status == model.LocalRuntimeTaskUnknown {
		task.FinishedAt = timePtr(task.UpdatedAt)
	}
	task.mu.Unlock()
	s.persistTask(ctx, task)
}
