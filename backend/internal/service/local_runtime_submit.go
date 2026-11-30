package service

import (
	"context"

	"go.uber.org/zap"

	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/provider"
)

// startTaskSubmitLocked 在持有 submitMu 时为新回执登记唯一一次后台提交。
// 独立的隐私 context 脱离浏览器请求，提交和后续轮询共用任务时限、取消信号与关闭等待。
func (s *LocalRuntimeService) startTaskSubmitLocked(task *localRuntimeTask) {
	ctx, cancel := context.WithDeadline(localRuntimePrivateContext(), task.DeadlineAt)
	task.cancel = cancel
	s.taskWG.Add(1)
	go func() {
		defer s.taskWG.Done()
		defer cancel()
		defer s.recoverTaskSubmit(ctx, task)
		if err := s.submitUpstream(ctx, task); err != nil {
			return // 业务失败已经写入最小回执，不自动重发可能已计费的请求。
		}
		task.mu.Lock()
		poll := pollAllowedLocked(task)
		task.mu.Unlock()
		if poll {
			s.pollTask(ctx, task, task.DeadlineAt)
		}
	}()
}

// recoverTaskSubmit 防止异步执行 panic 退出进程；上游受理情况无法确认时失败关闭且不记录正文。
func (s *LocalRuntimeService) recoverTaskSubmit(ctx context.Context, task *localRuntimeTask) {
	if recover() == nil {
		return
	}
	logger.Ctx(ctx).Error("本地运行时后台提交异常",
		zap.String("event", "local-runtime.submit.panic"),
		logger.GenRun(task.ID),
	)
	_ = s.handleSubmitError(localRuntimePrivateContext(), task, &provider.Error{
		Class: provider.ClassSubmitUnknown, Message: "本地任务执行中断",
	})
}
