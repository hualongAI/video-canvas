package service

import (
	"context"
	"errors"

	"video-canvas/internal/model"
	"video-canvas/internal/provider"
)

func (s *LocalRuntimeService) materializeTask(ctx context.Context, task *localRuntimeTask) error {
	task.materializeMu.Lock()
	defer task.materializeMu.Unlock()
	task.mu.Lock()
	if !materializeAllowedLocked(task) || task.MemoryStatus == model.LocalRuntimeMemoryReady ||
		(task.MemoryStatus == model.LocalRuntimeMemoryFailed && !task.Recoverable) {
		task.mu.Unlock()
		return nil
	}
	snap := task.snapshot
	materializeCtx, cancel := context.WithCancel(ctx)
	task.materializeCancel = cancel
	task.mu.Unlock()
	defer func() {
		cancel()
		task.mu.Lock()
		task.materializeCancel = nil
		task.mu.Unlock()
	}()
	s.setMemoryStatus(materializeCtx, task, model.LocalRuntimeMemoryRunning, "", "")

	failed := false
	recoverable := false
	for index := range s.outputCount(task) {
		saved, retryable, err := s.materializeOutput(materializeCtx, task, index, snap)
		if err != nil {
			failed = true
			recoverable = recoverable || retryable
			continue
		}
		if saved {
			task.mu.Lock()
			if !materializeAllowedLocked(task) || index >= len(task.saved) {
				task.mu.Unlock()
				return nil
			}
			task.saved[index] = true
			task.mu.Unlock()
		}
	}
	task.mu.Lock()
	allowed := materializeAllowedLocked(task)
	task.mu.Unlock()
	if !allowed {
		return nil
	}
	if failed {
		s.setMemoryFailure(task, recoverable)
		return nil
	}
	s.setMemoryReady(ctx, task)
	return nil
}

func (s *LocalRuntimeService) outputCount(task *localRuntimeTask) int {
	task.mu.Lock()
	defer task.mu.Unlock()
	return len(task.outputs)
}

func (s *LocalRuntimeService) materializeOutput(ctx context.Context, task *localRuntimeTask, index int, snap *provider.Snapshot) (bool, bool, error) {
	task.mu.Lock()
	if index < len(task.saved) && task.saved[index] {
		task.mu.Unlock()
		return true, false, nil
	}
	if index >= len(task.outputs) {
		task.mu.Unlock()
		return false, false, errors.New("产物索引越界")
	}
	out := task.outputs[index]
	userID, taskID := task.UserID, task.ID
	task.mu.Unlock()

	switch out.Type {
	case provider.OutputText:
		return true, false, nil
	case provider.OutputAsset:
		_, err := s.assets.Get(ctx, userID, out.AssetID)
		return err == nil, errors.Is(err, provider.ErrAssetNotFound), err
	case provider.OutputURL:
		saved, retryable, err := s.materializeURL(ctx, snap, userID, taskID, out)
		if err != nil {
			return false, retryable, err
		}
		task.mu.Lock()
		if !materializeAllowedLocked(task) || index >= len(task.outputs) || index >= len(task.saved) {
			task.mu.Unlock()
			return false, false, context.Canceled
		}
		task.outputs[index] = saved
		task.mu.Unlock()
		return true, false, nil
	default:
		return false, false, errors.New("产物类型不受支持")
	}
}

func (s *LocalRuntimeService) materializeURL(ctx context.Context, snap *provider.Snapshot, userID, taskID uint64, out provider.Output) (provider.Output, bool, error) {
	download, err := s.executor.Download(ctx, snap, out.URL)
	if err != nil {
		return out, provider.ClassOf(err) == provider.ClassRetryable, err
	}
	defer download.Body.Close()
	asset, err := s.assets.put(ctx, userID, taskID, out.MediaType, download.FileName,
		firstNonEmpty(out.Mime, download.ContentType), s.opts.MaxAssetBytes, download.Body)
	if err != nil {
		return out, errors.Is(err, ErrLocalRuntimeMemoryFull), err
	}
	return provider.Output{
		Type: provider.OutputAsset, AssetID: asset.ID, MediaType: asset.Kind,
		Mime: asset.MimeType, DurationMs: out.DurationMs, Width: out.Width, Height: out.Height,
	}, false, nil
}

func (s *LocalRuntimeService) setMemoryStatus(ctx context.Context, task *localRuntimeTask, status, errorCode, errorMessage string) {
	task.mu.Lock()
	if !materializeAllowedLocked(task) {
		task.mu.Unlock()
		return
	}
	task.MemoryStatus = status
	task.ErrorCode, task.ErrorMessage = errorCode, errorMessage
	task.Version++
	task.UpdatedAt = s.now()
	task.mu.Unlock()
	s.persistTask(ctx, task)
}

func (s *LocalRuntimeService) setMemoryFailure(task *localRuntimeTask, recoverable bool) {
	task.mu.Lock()
	if !materializeAllowedLocked(task) {
		task.mu.Unlock()
		return
	}
	if recoverable {
		task.Status = model.TaskFinalizing
	} else {
		task.Status = model.TaskFailed
		task.FinishedAt = timePtr(s.now())
	}
	task.MemoryStatus = model.LocalRuntimeMemoryFailed
	task.Recoverable = recoverable
	task.ErrorCode, task.ErrorMessage = localRuntimeMemoryFailedCode, localRuntimeMemoryFailedMsg
	task.Version++
	task.UpdatedAt = s.now()
	task.mu.Unlock()
	ctx, cancel := context.WithTimeout(localRuntimePrivateContext(), localRuntimePersistFallbackTimeout)
	defer cancel()
	s.persistTask(ctx, task)
}

func (s *LocalRuntimeService) setMemoryReady(ctx context.Context, task *localRuntimeTask) {
	task.mu.Lock()
	if !materializeAllowedLocked(task) {
		task.mu.Unlock()
		return
	}
	task.Status = model.TaskSucceeded
	task.MemoryStatus = model.LocalRuntimeMemoryReady
	task.Recoverable = false
	task.ErrorCode, task.ErrorMessage = "", ""
	task.Version++
	task.UpdatedAt = s.now()
	task.FinishedAt = timePtr(task.UpdatedAt)
	task.mu.Unlock()
	s.persistTask(ctx, task)
}

func materializeAllowedLocked(task *localRuntimeTask) bool {
	return !task.cancelRequested &&
		task.GenerationStatus == model.LocalRuntimeGenerationSucceeded &&
		!model.IsTerminalStatus(task.Status) &&
		task.Status != model.LocalRuntimeTaskUnknown
}
