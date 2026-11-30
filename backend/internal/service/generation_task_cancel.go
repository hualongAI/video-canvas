package service

import (
	"context"
	"encoding/json"
	"errors"

	"go.uber.org/zap"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/provider"
	"video-canvas/internal/repository"
)

// taskMsgCancelFinalizing 是任务结果已经拿到、正在转存时用户再取消的文案。
const taskMsgCancelFinalizing = "结果已生成，正在保存，无法取消"

// Cancel 用户取消任务。还没提交给平台的（pending 且没有提交时间，界面上的「排队中」）取消后全额退回积分；
// 已经进入生成（同步请求已发出、平台已受理或正在生成）平台会照常产生费用，取消后冻结的积分全额扣除、不退，
// 并尽力通知平台取消上游任务。转存中结果已经到手，不允许取消，等任务自己出结果。
// 外部计费模式不结算或退回画布积分，只按上游是否已开始生成给出费用说明。
func (s *GenerationTaskService) Cancel(ctx context.Context, userID, id uint64) (*model.GenerationTaskView, error) {
	return s.cancel(ctx, userID, id, false)
}

// CancelForced 不受「已提交给平台」的限制：后台封禁用户要取消他全部进行中的任务并退回冻结，走这里。
// 取消成功后尽力通知插件执行器取消上游任务。
func (s *GenerationTaskService) CancelForced(ctx context.Context, userID, id uint64) (*model.GenerationTaskView, error) {
	return s.cancel(ctx, userID, id, true)
}

func (s *GenerationTaskService) cancel(ctx context.Context, userID, id uint64, force bool) (*model.GenerationTaskView, error) {
	t, err := s.repo.GetByID(ctx, userID, id)
	if errors.Is(err, repository.ErrNotFound) || (err == nil && t.IsTest) {
		return nil, errcode.ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if model.IsTerminalStatus(t.Status) {
		return nil, errcode.ErrTaskNotCancelable
	}
	// 用户取消：转存中不放行；还没提交给平台的退回积分，已进入生成的扣除冻结积分。
	// 状态迁移的前置条件按读到的情况收紧：读到之后任务状态又变了（如进入转存），这次取消不会生效
	from := model.ActiveTaskStatuses
	reason := "user_cancel"
	charged := false
	if !force {
		if t.Status == model.TaskFinalizing {
			return nil, errcode.ErrTaskNotCancelable.WithMsg(taskMsgCancelFinalizing)
		}
		charged = t.Status != model.TaskPending || t.SubmittedAt != nil
		from = []string{model.TaskPending}
		if charged {
			from = []string{model.TaskPending, model.TaskQueued, model.TaskRunning}
		}
	} else {
		// 后台封禁并取消：不是用户自己点的，事件里写明，运营排查时不会误以为是用户取消
		reason = "admin_cancel"
	}
	detail := map[string]any{"reason": reason}
	extra := map[string]any{
		"error_code":              TaskErrCanceled,
		"error_message":           taskMsgCanceled,
		repository.EventDetailKey: detail,
	}
	if s.externalTask(t) {
		extra["error_message"] = s.cancelMessage(t)
		detail["external_billing"] = true
	} else if charged {
		extra["error_message"] = taskMsgCanceledCharged
		extra["charged_credits"] = t.Credits
		detail["charged"] = true
	}
	updated, applied, err := s.finish(ctx, id, from, model.TaskCanceled, extra)
	if err != nil {
		return nil, err
	}
	if !applied {
		return nil, errcode.ErrTaskNotCancelable
	}
	s.cancelProvider(ctx, updated)
	s.publish(ctx, updated)
	s.writeCanvasNode(ctx, updated, nil)
	return taskView(updated), nil
}

// CancelActiveByUser 取消用户全部进行中的正式任务并退还冻结（后台封禁并取消任务用）。
// 每个任务复用强制取消的完整流程（状态迁移 + 结算 / 退款流水 + 退还冻结在同一事务里、通知上游取消、推送），不另写积分逻辑。
// 单个任务失败不影响其他任务：失败的 id 放进结果，已成功的不回滚；只有查询进行中任务失败才返回 error。
func (s *GenerationTaskService) CancelActiveByUser(ctx context.Context, userID uint64) (*CancelActiveResult, error) {
	// 1. 取该用户全部非终态的正式任务（试跑任务不占积分，不在其中）
	tasks, err := s.repo.ListActive(ctx, userID)
	if err != nil {
		return nil, err
	}
	// 2. 逐个取消。任务在查询之后被别的流程结束（返回“不可取消”）说明目标已达成，既不算取消也不算失败
	res := &CancelActiveResult{}
	for i := range tasks {
		_, err := s.CancelForced(ctx, userID, tasks[i].ID)
		var ec *errcode.Error
		switch {
		case err == nil:
			res.Canceled++
		case errors.As(err, &ec) && ec.Code == errcode.ErrTaskNotCancelable.Code:
		default:
			logger.Warn("取消进行中任务失败", zap.Error(err), logger.GenRun(tasks[i].ID), zap.Uint64("user_id", userID))
			res.Failed = append(res.Failed, tasks[i].ID)
		}
	}
	return res, nil
}

func (s *GenerationTaskService) cancelProvider(ctx context.Context, t *model.GenerationTask) {
	if t == nil || t.ProviderTaskID == "" || s.executor == nil {
		return
	}
	var snap provider.Snapshot
	if err := json.Unmarshal(t.ConfigSnapshot, &snap); err != nil {
		logger.Warn("解析任务快照失败，跳过上游取消", logger.GenRun(t.ID), zap.Error(err))
		return
	}
	cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), executorCancelTimeout)
	defer cancel()
	err := s.executor.Cancel(cctx, &snap, provider.TaskRef{
		ID: t.ID, UserID: t.UserID, UseChannelKey: t.IsTest, UserSecretName: snap.UserSecretName,
		ProviderTaskID: t.ProviderTaskID,
	})
	if err != nil && !errors.Is(err, provider.ErrCancelUnsupported) {
		logger.Warn("通知上游取消任务失败", logger.GenRun(t.ID), zap.String("channel", t.Provider), zap.Error(err))
	}
}
