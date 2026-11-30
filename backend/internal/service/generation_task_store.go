package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"go.uber.org/zap"
	"gorm.io/datatypes"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/repository"
)

// GetTask 按 id 读取任务（队列 worker 用，不按用户过滤）。任务不存在返回 (nil, nil)。
func (s *GenerationTaskService) GetTask(ctx context.Context, id uint64) (*model.GenerationTask, error) {
	t, err := s.repo.GetByIDAny(ctx, id)
	if errors.Is(err, repository.ErrNotFound) {
		return nil, nil
	}
	return t, err
}

// AcquireSlot 为 pending 任务申请用户名额与渠道名额，拿到后生成截止时间从此刻起按模型超时重新计算。
//
//  1. 用户并发上限：单用户覆盖 > 系统默认（试跑任务不看用户上限，传 0 即可）；
//  2. 全局默认并发上限也要带上：渠道排队时要推算排在前面的等待者里谁真能拿到名额；
//  3. 新的截止时间 = 现在 + 模型配置的超时（缺省 30 分钟）；快照损坏时用默认值，任务照常处理（worker 稍后会因快照损坏直接失败退款）。
func (s *GenerationTaskService) AcquireSlot(ctx context.Context, t *model.GenerationTask) (provider.SlotOutcome, error) {
	userLimit := 0
	if !t.IsTest {
		n, err := s.maxActiveTasks(ctx, t.UserID)
		if err != nil {
			return "", err
		}
		userLimit = n
	}
	defLimit, err := s.defaultMaxActiveTasks(ctx)
	if err != nil {
		return "", err
	}
	now := s.now()
	deadline := defaultTaskDeadline
	var snap provider.Snapshot
	if err := json.Unmarshal(t.ConfigSnapshot, &snap); err == nil {
		deadline = taskDeadline(&snap)
	}
	res, err := s.repo.AcquireSlot(ctx, repository.SlotRequest{
		TaskID: t.ID, UserLimit: userLimit, DefaultUserLimit: defLimit, Now: now, Deadline: now.Add(deadline),
	})
	return provider.SlotOutcome(res), err
}

// SaveProviderState 保存插件的准备结果与私有状态，不改变任务状态。
func (s *GenerationTaskService) SaveProviderState(ctx context.Context, t *model.GenerationTask, st provider.ProviderState) error {
	raw, err := json.Marshal(st)
	if err != nil {
		return fmt.Errorf("编码 provider state 失败: %w", err)
	}
	updated, err := s.repo.UpdateIf(ctx, t.ID, model.ActiveTaskStatuses, map[string]any{
		"provider_state": datatypes.JSON(raw),
	}, false)
	if errors.Is(err, repository.ErrStateConflict) {
		return nil
	}
	if err != nil {
		return err
	}
	if updated == nil {
		return nil
	}
	return nil
}

// SaveTrace 保存试跑任务的追踪步骤，正式任务与空追踪直接忽略。
func (s *GenerationTaskService) SaveTrace(ctx context.Context, t *model.GenerationTask, steps []provider.TraceStep) error {
	if t == nil || !t.IsTest || len(steps) == 0 {
		return nil
	}
	raw, err := json.Marshal(steps)
	if err != nil {
		return fmt.Errorf("编码试跑追踪失败: %w", err)
	}
	return s.repo.SaveTrace(ctx, t.ID, datatypes.JSON(raw))
}

// restartDeadline 把任务的超时时间改成“从现在起一个完整的模型超时”。
// 创建任务时 deadline_at = 创建时间 + 超时，pending 阶段它就是排队的上限；任务真正交给上游后，
// 生成时长应该从这一刻重新算，不能让排队的时间吃掉生成的时间。快照解析失败时保持原值，不影响提交结果。
func (s *GenerationTaskService) restartDeadline(t *model.GenerationTask, now time.Time, fields map[string]any) {
	var snap provider.Snapshot
	if err := json.Unmarshal(t.ConfigSnapshot, &snap); err != nil {
		logger.Warn("解析任务快照失败，保持原有截止时间", logger.GenRun(t.ID), zap.Error(err))
		return
	}
	fields["deadline_at"] = now.Add(taskDeadline(&snap))
}

// MarkSubmitting 记录任务开始调用上游：状态保持 pending，写入提交时间并推送。
// 拿到并发名额、真正去请求上游才算“生成中”；同步接口在上游返回前都是这个状态。
func (s *GenerationTaskService) MarkSubmitting(ctx context.Context, t *model.GenerationTask) (bool, error) {
	updated, applied, err := s.transit(ctx, t.ID, []string{model.TaskPending}, map[string]any{"submitted_at": s.now()}, true)
	if err != nil || !applied {
		return false, err
	}
	s.publish(ctx, updated)
	return true, nil
}

// MarkSubmitted 记录异步任务已被上游受理，并从受理时刻起重新计算生成超时。
func (s *GenerationTaskService) MarkSubmitted(ctx context.Context, t *model.GenerationTask, providerTaskID string, pluginState json.RawMessage, nextPollAt time.Time) (bool, error) {
	now := s.now()
	fields := map[string]any{
		"status":           model.TaskQueued,
		"provider_task_id": providerTaskID,
		"submitted_at":     now,
		"next_poll_at":     nextPollAt,
		"poll_attempts":    0,
		"lease_until":      nil,
	}
	s.restartDeadline(t, now, fields)
	if len(pluginState) > 0 {
		raw, err := mergeProviderState(t.ProviderState, provider.ProviderState{Plugin: pluginState})
		if err != nil {
			return false, err
		}
		fields["provider_state"] = datatypes.JSON(raw)
	}
	updated, applied, err := s.transit(ctx, t.ID, []string{model.TaskPending}, fields, true)
	if err != nil || !applied {
		return false, err
	}
	s.publish(ctx, updated)
	return true, nil
}

// MarkImmediate 记录同步接口的即时结果并进入转存阶段。
func (s *GenerationTaskService) MarkImmediate(ctx context.Context, t *model.GenerationTask, providerTaskID string, pluginState json.RawMessage, outputs json.RawMessage) (bool, error) {
	now := s.now()
	fields := map[string]any{
		"status":           model.TaskFinalizing,
		"provider_task_id": providerTaskID,
		"provider_result":  datatypes.JSON(outputs),
		"next_poll_at":     now,
		"poll_attempts":    0,
		"lease_until":      nil,
	}
	// 转存窗口是 deadline_at + TransferGrace：同样从上游出结果的时刻重新算，别让排队时间挤掉转存的余量
	s.restartDeadline(t, now, fields)
	if len(pluginState) > 0 {
		raw, err := mergeProviderState(t.ProviderState, provider.ProviderState{Plugin: pluginState})
		if err != nil {
			return false, err
		}
		fields["provider_state"] = datatypes.JSON(raw)
	}
	updated, applied, err := s.transit(ctx, t.ID, []string{model.TaskPending}, fields, true)
	if err != nil || !applied {
		return false, err
	}
	s.publish(ctx, updated)
	return true, nil
}

// MarkPolled 记录上游仍在处理的状态与插件状态。
func (s *GenerationTaskService) MarkPolled(ctx context.Context, t *model.GenerationTask, status string, progress *int, pluginState json.RawMessage, attempts int, nextPollAt time.Time) (bool, error) {
	if status != model.TaskQueued && status != model.TaskRunning {
		return false, fmt.Errorf("MarkPolled 不支持的状态：%s", status)
	}
	fields := map[string]any{
		"status":        status,
		"poll_attempts": attempts,
		"next_poll_at":  nextPollAt,
		"lease_until":   nil,
	}
	changed := status != t.Status
	if progress != nil {
		fields["progress"] = *progress
		changed = changed || t.Progress == nil || *t.Progress != *progress
	}
	if len(pluginState) > 0 {
		raw, err := mergeProviderState(t.ProviderState, provider.ProviderState{Plugin: pluginState})
		if err != nil {
			return false, err
		}
		fields["provider_state"] = datatypes.JSON(raw)
	}
	updated, applied, err := s.transit(ctx, t.ID, []string{model.TaskQueued, model.TaskRunning}, fields, changed)
	if err != nil || !applied {
		return false, err
	}
	if changed {
		s.publish(ctx, updated)
	}
	return true, nil
}

// MarkFinalizing 把已成功的上游任务转入产物转存阶段。
func (s *GenerationTaskService) MarkFinalizing(ctx context.Context, t *model.GenerationTask) (bool, error) {
	updated, applied, err := s.transit(ctx, t.ID, []string{model.TaskQueued, model.TaskRunning}, map[string]any{
		"status":        model.TaskFinalizing,
		"progress":      100,
		"poll_attempts": 0,
		"next_poll_at":  s.now(),
		"lease_until":   nil,
	}, true)
	if err != nil || !applied {
		return false, err
	}
	s.publish(ctx, updated)
	return true, nil
}

// Retry 安排一次可重试的任务处理。
func (s *GenerationTaskService) Retry(ctx context.Context, t *model.GenerationTask, attempts int, nextPollAt time.Time) (bool, error) {
	_, applied, err := s.transit(ctx, t.ID, []string{t.Status}, map[string]any{
		"poll_attempts": attempts,
		"next_poll_at":  nextPollAt,
		"lease_until":   nil,
	}, false)
	return applied, err
}

// Complete 完成转存并结算积分。Token 计费按 usage 结算：扣 min(实际, 冻结)，差额退回；没有 usage 按冻结额扣并记日志。
// 华龙账户结算模式下 charged_credits 固定为 0，不写画布积分流水。
func (s *GenerationTaskService) Complete(ctx context.Context, t *model.GenerationTask, outputs []model.TaskOutput, usage *modelcfg.Usage) (bool, error) {
	if outputs == nil {
		outputs = []model.TaskOutput{}
	}
	raw, err := json.Marshal(outputs)
	if err != nil {
		return false, err
	}
	charge := s.settleAmount(t, usage)
	updated, applied, err := s.finish(ctx, t.ID, []string{model.TaskFinalizing}, model.TaskSucceeded, map[string]any{
		"output_json":     datatypes.JSON(raw),
		"progress":        100,
		"error_code":      "",
		"error_message":   "",
		"charged_credits": charge,
	})
	if err != nil || !applied {
		return false, err
	}
	s.publish(ctx, updated)
	s.writeCanvasCover(ctx, updated, outputs)
	s.writeCanvasNode(ctx, updated, outputs)
	return true, nil
}

// writeCanvasCover 任务成功后，把产出里第一张图写成所属画布的封面（画布已有封面则不动，所以封面是画布里第一张图）。
// 封面只是列表页的装饰：试跑任务、不属于画布、没有图片产出都跳过；写失败只记日志，不能让已经结算的任务算失败。
func (s *GenerationTaskService) writeCanvasCover(ctx context.Context, t *model.GenerationTask, outputs []model.TaskOutput) {
	if s.covers == nil || t.IsTest || t.CanvasProjectID == nil {
		return
	}
	for _, o := range outputs {
		if o.MediaType != "image" || o.AssetID == 0 {
			continue
		}
		if err := s.covers.SetCoverIfEmpty(ctx, t.UserID, *t.CanvasProjectID, o.AssetID); err != nil {
			logger.Warn("写入画布封面失败", logger.GenRun(t.ID), zap.Error(err))
		}
		return
	}
}

// settleAmount 按任务快照里的定价算成功时实际扣的积分（不超过冻结额）。快照解析失败时按冻结额扣，不让用户少付也不多付。
func (s *GenerationTaskService) settleAmount(t *model.GenerationTask, usage *modelcfg.Usage) int {
	if s.externalTask(t) {
		return 0
	}
	var snap provider.Snapshot
	if err := json.Unmarshal(t.ConfigSnapshot, &snap); err != nil {
		logger.Warn("解析任务快照失败，按冻结额结算", logger.GenRun(t.ID), zap.Error(err))
		return t.Credits
	}
	if snap.Model.Pricing.Billing == modelcfg.BillingToken && usage == nil {
		logger.Warn("Token 计费的任务没有回传用量，按冻结额结算", logger.GenRun(t.ID), zap.String("model", t.ModelKey))
	}
	return max(modelcfg.Settle(snap.Model.Pricing, t.Credits, usage), 0)
}

// Fail 把非终态任务置为失败并退回画布积分；外部计费模式不写退款流水。
func (s *GenerationTaskService) Fail(ctx context.Context, t *model.GenerationTask, errorCode, message string) (bool, error) {
	return s.FailWithUpstream(ctx, t, errorCode, message, "")
}

// FailWithUpstream 与 Fail 相同，并把上游错误原文写进这次迁移产生的 failed 事件，供后台「使用记录」排查。
// 原文由调用方（worker）从插件宿主拿到，宿主构造时已经遮掉渠道 Key；这里只按 upstreamLimit 截断（保护存储，不是脱敏）。
// 它只进事件详情，绝不写进任务的 error_message：用户看到的永远是统一文案。
func (s *GenerationTaskService) FailWithUpstream(ctx context.Context, t *model.GenerationTask, errorCode, message, upstream string) (bool, error) {
	extra := map[string]any{
		"error_code":    errorCode,
		"error_message": s.failureMessage(message),
	}
	if upstream != "" {
		extra[repository.EventDetailKey] = map[string]any{"upstream": clipUTF8(upstream, upstreamLimit)}
	}
	updated, applied, err := s.finish(ctx, t.ID, model.ActiveTaskStatuses, model.TaskFailed, extra)
	if err != nil || !applied {
		return false, err
	}
	s.publish(ctx, updated)
	s.writeCanvasNode(ctx, updated, nil)
	return true, nil
}

// clipUTF8 把 s 按字节截到不超过 n，且不切断 UTF-8 字符；没超过原样返回。
func clipUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// Expire 把超时任务置为 expired 并退回画布积分；外部计费模式只改状态和文案。
func (s *GenerationTaskService) Expire(ctx context.Context, t *model.GenerationTask) (bool, error) {
	// 从没调用过上游（pending 且没有过提交重试）就超时，说明是在排队：文案要让用户知道不是生成失败
	msg := taskMsgTimeout
	if t.Status == model.TaskPending && t.PollAttempts == 0 {
		msg = taskMsgQueueTimeout
	}
	msg = s.timeoutMessage(t, msg)
	updated, applied, err := s.finish(ctx, t.ID, model.ActiveTaskStatuses, model.TaskExpired, map[string]any{
		"error_code":              TaskErrTimeout,
		"error_message":           msg,
		repository.EventDetailKey: map[string]any{"reason": "deadline"},
	})
	if err != nil || !applied {
		return false, err
	}
	s.publish(ctx, updated)
	return true, nil
}

func (s *GenerationTaskService) transit(ctx context.Context, id uint64, from []string, fields map[string]any, bumpVersion bool) (*model.GenerationTask, bool, error) {
	t, err := s.repo.UpdateIf(ctx, id, from, fields, bumpVersion)
	if errors.Is(err, repository.ErrStateConflict) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return t, true, nil
}

func (s *GenerationTaskService) finish(ctx context.Context, id uint64, from []string, target string, extra map[string]any) (*model.GenerationTask, bool, error) {
	fields := map[string]any{"status": target, "finished_at": s.now(), "lease_until": nil}
	for k, v := range extra {
		fields[k] = v
	}
	var updated *model.GenerationTask
	err := s.repo.WithTx(ctx, func(tx repository.GenerationTaskTx) error {
		t, err := tx.UpdateIf(ctx, id, from, fields, true)
		if err != nil {
			return err
		}
		updated = t
		if t.IsTest {
			return nil
		}
		if !s.externalTask(t) {
			if err := settleLedger(ctx, tx, t, target); err != nil {
				return err
			}
		}
		// Agent 发起的任务：结束的通知和结算同一个事务提交，不会出现“任务结束了但没人通知 Agent”
		if t.AgentRunID != 0 {
			return tx.EnqueueAgentNotify(ctx, t)
		}
		return nil
	})
	if errors.Is(err, repository.ErrStateConflict) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	logGenFinished(ctx, updated, target, extra)
	return updated, true, nil
}

// chargeOf 是任务到终态时实扣的积分：成功扣 charged_credits（没有则扣冻结额）；已进入生成的用户取消按 charged_credits 扣；其余为 0。
func chargeOf(t *model.GenerationTask, target string) int {
	charge := 0
	if target == model.TaskSucceeded {
		charge = t.Credits
	}
	if t.ChargedCredits != nil && (target == model.TaskSucceeded || target == model.TaskCanceled) {
		charge = min(max(*t.ChargedCredits, 0), t.Credits)
	}
	return charge
}

// externalTask 判断任务是否按外部（华龙账户）计费创建：当前为外部计费模式且任务没有冻结画布积分。
// 切换模式前已冻结积分的在途任务（Credits>0）仍按画布积分结算和解冻，避免冻结额悬空。
func (s *GenerationTaskService) externalTask(t *model.GenerationTask) bool {
	return externalBilling(s.billing) && t.Credits == 0
}

// failureMessage 把工作进程按画布积分生成的固定失败文案改成外部结算口径；上游原文不变。
func (s *GenerationTaskService) failureMessage(message string) string {
	if !externalBilling(s.billing) {
		return message
	}
	return strings.ReplaceAll(message, "积分已退回", "费用以华龙账户实际扣费为准")
}

// timeoutMessage 返回超时文案：外部结算时不再声称退回画布积分。
func (s *GenerationTaskService) timeoutMessage(t *model.GenerationTask, message string) string {
	if !s.externalTask(t) {
		return message
	}
	if t.Status == model.TaskPending && t.PollAttempts == 0 {
		return taskMsgExternalQueueTimeout
	}
	return taskMsgExternalTimeout
}

// cancelMessage 返回取消文案：外部结算时区分排队未调用与已进入生成。
func (s *GenerationTaskService) cancelMessage(t *model.GenerationTask) string {
	if t.Status != model.TaskPending || t.SubmittedAt != nil {
		return taskMsgExternalCancelStarted
	}
	return taskMsgExternalCancelPending
}

// settleLedger 写结算 / 退款流水并解冻：成功时扣 charged_credits（没有则扣冻结额），多冻结的部分再写一笔 refund；
// 失败 / 超时全额退回；取消默认全额退回，只有已进入生成的用户取消会带上 charged_credits，按它扣费、不退。
// 流水 UNIQUE(task_id, type) 保证重复结算只生效一次。
func settleLedger(ctx context.Context, tx repository.GenerationTaskTx, t *model.GenerationTask, target string) error {
	frozen, charge := t.Credits, chargeOf(t, target)
	entries := []model.CreditLedger{}
	if charge > 0 || target == model.TaskSucceeded {
		entries = append(entries, model.CreditLedger{UserID: t.UserID, TaskID: model.TaskIDPtr(t.ID), Type: model.LedgerSettle, Amount: charge})
	}
	if refund := frozen - charge; refund > 0 || (target != model.TaskSucceeded && charge == 0) {
		entries = append(entries, model.CreditLedger{UserID: t.UserID, TaskID: model.TaskIDPtr(t.ID), Type: model.LedgerRefund, Amount: refund})
	}
	for i := range entries {
		inserted, err := tx.InsertLedger(ctx, &entries[i])
		if err != nil {
			return err
		}
		if !inserted {
			logger.Warn("积分流水已存在，跳过重复结算", logger.GenRun(t.ID), zap.String("type", entries[i].Type))
			return nil
		}
	}
	return tx.AddCredit(ctx, t.UserID, -charge, -frozen)
}

func mergeProviderState(raw []byte, next provider.ProviderState) ([]byte, error) {
	current, ok := provider.DecodeProviderState(raw)
	if !ok {
		current = provider.ProviderState{}
	}
	if len(next.Prepared) > 0 {
		current.Prepared = next.Prepared
	}
	if len(next.Plugin) > 0 {
		current.Plugin = next.Plugin
	}
	out, err := json.Marshal(current)
	if err != nil {
		return nil, fmt.Errorf("编码 provider state 失败: %w", err)
	}
	return out, nil
}

// writeCanvasNode 把任务终态写回所属画布的节点：跑完即写，不依赖浏览器在线。
// 失败只记日志——任务与积分已经结算，不能因为回写失败把它算成失败。
func (s *GenerationTaskService) writeCanvasNode(ctx context.Context, t *model.GenerationTask, outputs []model.TaskOutput) {
	if s.nodeBackfill == nil {
		return
	}
	if err := s.nodeBackfill.BackfillNode(ctx, t, outputs); err != nil {
		logger.Warn("写回画布节点失败", logger.GenRun(t.ID), zap.Error(err))
	}
}
