package service

import (
	"context"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
)

func (s *LocalRuntimeService) taskView(task *localRuntimeTask, includePrompt bool) *model.LocalRuntimeTaskView {
	task.mu.Lock()
	defer task.mu.Unlock()
	zero := 0
	view := model.LocalRuntimeTaskView{
		GenerationTaskView: model.GenerationTaskView{
			ID: task.ID, TaskRef: localRuntimeTaskRef(task.ID), NodeID: "", Kind: task.Kind,
			ModelID: task.ModelKey, Status: task.Status, Progress: cloneIntPtr(task.Progress),
			Outputs: taskOutputsLocked(task, s.assetPath), ErrorCode: task.ErrorCode,
			ErrorMessage: task.ErrorMessage, Credits: 0, ChargedCredits: &zero,
			Version: task.Version, DeadlineAt: task.DeadlineAt, CreatedAt: task.CreatedAt,
			SubmittedAt: cloneTimePtr(task.SubmittedAt), FinishedAt: cloneTimePtr(task.FinishedAt),
		},
		GenerationStatus: task.GenerationStatus, MemoryStatus: task.MemoryStatus,
		Recoverable: task.Recoverable,
	}
	if includePrompt {
		view.Prompt = task.prompt
		view.ModelLabel = task.ModelLabel
		if task.snapshot != nil {
			view.ModelLabel = task.snapshot.Model.Label
		}
	}
	return &view
}

func taskOutputsLocked(task *localRuntimeTask, urlOf func(uint64) string) []model.TaskOutput {
	outputs := make([]model.TaskOutput, 0, len(task.outputs))
	for i, out := range task.outputs {
		if i >= len(task.saved) || !task.saved[i] {
			continue
		}
		item := model.TaskOutput{
			MediaType: out.MediaType, Text: out.Text, DurationMs: out.DurationMs,
			Width: out.Width, Height: out.Height,
		}
		if out.Type == provider.OutputAsset {
			item.AssetID = out.AssetID
			item.URL = urlOf(out.AssetID)
		}
		outputs = append(outputs, item)
	}
	return outputs
}

func (s *LocalRuntimeService) findExistingTask(ctx context.Context, userID uint64, key string) (*model.LocalRuntimeTaskView, error) {
	if key == "" {
		return nil, nil
	}
	s.submitMu.Lock()
	task := s.taskByKey[localRuntimeTaskKey(userID, key)]
	s.submitMu.Unlock()
	if task != nil {
		return s.taskView(task, true), nil
	}
	row, err := s.repo.FindByIdempotencyKey(ctx, userID, key)
	if localRuntimeNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return s.receiptView(ctx, row)
}

func (s *LocalRuntimeService) memoryTask(userID, id uint64) *localRuntimeTask {
	s.submitMu.Lock()
	defer s.submitMu.Unlock()
	task := s.tasks[id]
	if task == nil || task.UserID != userID {
		return nil
	}
	return task
}

func (s *LocalRuntimeService) receiptTaskView(ctx context.Context, userID, id uint64) (*model.LocalRuntimeTaskView, error) {
	row, err := s.repo.FindByID(ctx, userID, id)
	if localRuntimeNotFound(err) {
		return nil, errcode.ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	return s.receiptView(ctx, row)
}

func (s *LocalRuntimeService) receiptView(ctx context.Context, row *model.LocalRuntimeTaskReceipt) (*model.LocalRuntimeTaskView, error) {
	if row == nil {
		return nil, errcode.ErrTaskNotFound
	}
	if row.Status == model.TaskFailed || row.Status == model.TaskCanceled {
		return s.receiptToView(row), nil
	}
	now := s.now()
	if !now.Before(row.CreatedAt.Add(s.opts.TaskTTL)) {
		row.Status, row.GenerationStatus = model.TaskExpired, model.TaskExpired
		row.MemoryStatus = model.LocalRuntimeMemorySkipped
		row.ErrorCode, row.ErrorMessage = localRuntimeTaskExpiredCode, localRuntimeTaskExpiredMsg
	} else {
		row.Status, row.GenerationStatus = model.LocalRuntimeTaskUnknown, model.LocalRuntimeTaskUnknown
		row.MemoryStatus = model.LocalRuntimeTaskUnknown
		row.ErrorCode, row.ErrorMessage = localRuntimeRuntimeRestartedCode, localRuntimeRuntimeRestartedMsg
	}
	row.Recoverable = false
	row.Version++
	row.UpdatedAt = now
	_ = s.repo.Update(ctx, row)
	return s.receiptToView(row), nil
}

func (s *LocalRuntimeService) receiptToView(row *model.LocalRuntimeTaskReceipt) *model.LocalRuntimeTaskView {
	zero := 0
	return &model.LocalRuntimeTaskView{
		GenerationTaskView: model.GenerationTaskView{
			ID: row.ID, TaskRef: localRuntimeTaskRef(row.ID), Kind: "", ModelID: row.ModelKey,
			Status: row.Status, Outputs: []model.TaskOutput{}, ErrorCode: row.ErrorCode,
			ErrorMessage: row.ErrorMessage, Credits: 0, ChargedCredits: &zero,
			Version: row.Version, DeadlineAt: row.CreatedAt.Add(s.opts.TaskTTL), CreatedAt: row.CreatedAt,
		},
		GenerationStatus: row.GenerationStatus, MemoryStatus: row.MemoryStatus,
		Recoverable: row.Recoverable,
	}
}
