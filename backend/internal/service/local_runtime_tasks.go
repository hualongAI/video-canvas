package service

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
)

const (
	localRuntimeSubmitUnknownCode      = "submit_unknown"
	localRuntimeRuntimeRestartedCode   = "runtime_restarted"
	localRuntimeMemoryFailedCode       = "memory_delivery_failed"
	localRuntimeTaskExpiredCode        = "memory_expired"
	localRuntimeGenerationFailedCode   = "generation_failed"
	localRuntimeSubmitFailedCode       = "submit_failed"
	localRuntimeMemoryFailedMsg        = "生成已完成，但服务器临时内存领取失败，请重试领取"
	localRuntimeGenerationFailedMsg    = "生成失败，请重新创建任务"
	localRuntimeRuntimeRestartedMsg    = "服务已重启，临时任务内容无法恢复；不会自动重发或重复扣费"
	localRuntimeSubmitUnknownMsg       = "上游提交结果未知，不会自动重发，请核对上游账户后再决定是否重新创建"
	localRuntimeTaskExpiredMsg         = "任务临时内容已过期，请重新创建"
	localRuntimePersistFallbackTimeout = 5 * time.Second
)

type localModelSnapshotResolver interface {
	ResolveModelSnapshot(ctx context.Context, userID uint64, modelKey, credentialRef string, registry provider.Registry) (*provider.Snapshot, error)
}

func resolveLocalModelSnapshot(ctx context.Context, identity LocalRuntimeIdentity, userID uint64, modelKey, credentialRef string, registry provider.Registry) (*provider.Snapshot, error) {
	modelKey = strings.TrimSpace(modelKey)
	if resolver, ok := identity.(localModelSnapshotResolver); ok {
		return resolver.ResolveModelSnapshot(ctx, userID, modelKey, credentialRef, registry)
	}
	return registry.Snapshot(ctx, modelKey)
}

type localRuntimeTask struct {
	mu            sync.Mutex
	materializeMu sync.Mutex

	ID               uint64
	UserID           uint64
	IdempotencyKey   string
	ModelKey         string
	ModelLabel       string
	Kind             string
	Status           string
	GenerationStatus string
	MemoryStatus     string
	ProviderTaskID   string
	Recoverable      bool
	ErrorCode        string
	ErrorMessage     string
	Version          int64
	Progress         *int
	CreatedAt        time.Time
	UpdatedAt        time.Time
	SubmittedAt      *time.Time
	FinishedAt       *time.Time
	DeadlineAt       time.Time
	ExpiresAt        time.Time

	snapshot *provider.Snapshot
	input    map[string]any
	prompt   string
	taskRef  provider.TaskRef
	outputs  []provider.Output
	saved    []bool
	cancel   context.CancelFunc

	cancelRequested   bool
	materializeCancel context.CancelFunc
}

// SubmitTask 提交一个本地运行时任务；请求输入和模型快照只保存在受限内存中。
// 完成授权与最小回执创建即返回，上游提交及轮询由受任务时限约束的后台任务继续。
// 相同用户与幂等键只创建一次任务；上游失败通过任务状态展示，重复调用不会重新提交上游。
func (s *LocalRuntimeService) SubmitTask(ctx context.Context, userID uint64, idempotencyKey string, req *model.LocalRuntimeSubmitReq) (*model.LocalRuntimeTaskView, error) {
	// 1. 基本身份和幂等键校验；请求体键在前，请求头由 handler 传入并覆盖。
	if userID == 0 {
		return nil, errcode.ErrUnauthorized
	}
	if req == nil || strings.TrimSpace(req.ModelKey) == "" || req.Input == nil {
		return nil, errcode.ErrInvalidParams
	}
	key := strings.TrimSpace(idempotencyKey)
	if len(key) > localRuntimeMaxIdempotencyKeyLen {
		return nil, errcode.ErrInvalidParams.WithMsg("幂等键不能超过 128 个字符")
	}
	if existing, err := s.findExistingTask(ctx, userID, key); err != nil || existing != nil {
		return existing, err
	}

	// 2. 冻结模型并复用模型能力校验；校验后的输入复制进任务内存，调用方之后修改请求体不会影响任务。
	snap, input, err := s.prepareLocalRuntimeSubmit(ctx, userID, req)
	if err != nil {
		return nil, err
	}
	if key == "" {
		key, err = newLocalRuntimeIdempotencyKey()
		if err != nil {
			return nil, errcode.ErrInternal.WithMsg("生成本地任务编号失败")
		}
	}
	task, existing, err := s.reserveTask(ctx, userID, key, snap, input)
	if err != nil || existing != nil {
		if existing != nil {
			return existing, nil
		}
		return nil, err
	}

	// 3. reserveTask 已原子登记后台执行；此处只返回受理回执，不等待同步生图或文字结果。
	return s.taskView(task, true), nil
}

func (s *LocalRuntimeService) prepareLocalRuntimeSubmit(ctx context.Context, userID uint64, req *model.LocalRuntimeSubmitReq) (*provider.Snapshot, map[string]any, error) {
	credentialRef, err := normalizeLocalCredentialRef(req.CredentialRef)
	if err != nil {
		return nil, nil, err
	}
	snap, err := resolveLocalModelSnapshot(ctx, s.identity, userID, req.ModelKey, credentialRef, s.registry)
	if errors.Is(err, provider.ErrModelUnavailable) {
		return nil, nil, errcode.ErrModelUnavailable
	}
	if err != nil {
		return nil, nil, err
	}
	if snap == nil || !localRuntimeKindAllowed(snap.Model.Kind) {
		return nil, nil, errcode.ErrModelUnavailable
	}
	input, fieldErrs := modelcfg.ValidateInput(snap.Model.Kind, snap.Model.Capabilities, req.Input)
	if len(fieldErrs) > 0 {
		return nil, nil, errcode.ErrTaskInput.WithMsg(modelcfg.JoinFieldErrors(fieldErrs))
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return nil, nil, errcode.ErrTaskInput.WithMsg("任务输入无法编码")
	}
	if int64(len(raw)) > s.opts.MaxInputBytes {
		return nil, nil, errcode.ErrTaskInput.WithMsg("任务输入超过内存限制")
	}
	copied, err := copyLocalRuntimeInput(raw)
	if err != nil {
		return nil, nil, errcode.ErrTaskInput.WithMsg("任务输入无法复制")
	}
	if err := s.validateLocalRuntimeMedia(ctx, userID, snap, copied); err != nil {
		return nil, nil, err
	}

	// 用户身份必须写入快照；identity 解析器可以直接返回已冻结凭据，普通 Registry 路径则在这里冻结一次。
	if snap.UserID == 0 {
		snap.UserID = userID
	} else if snap.UserID != userID {
		return nil, nil, errcode.ErrModelUnavailable
	}
	usage, ok := localRuntimeHualongUsage(snap.Model.Kind)
	if !ok {
		return nil, nil, errcode.ErrHualongUsageInvalid
	}
	if strings.TrimSpace(snap.UserSecretName) == "" {
		secretName, err := s.identity.SnapshotCredential(ctx, userID, usage, credentialRef)
		if err != nil {
			return nil, nil, err
		}
		secretName = strings.TrimSpace(secretName)
		if secretName == "" {
			return nil, nil, errcode.ErrInternal.WithMsg("本地任务计费凭据格式异常")
		}
		snap.UserSecretName = secretName
	}
	if err := s.identity.ValidateUserModel(ctx, userID, snap); err != nil {
		return nil, nil, err
	}
	return snap, copied, nil
}

func (s *LocalRuntimeService) validateLocalRuntimeMedia(ctx context.Context, userID uint64, snap *provider.Snapshot, input map[string]any) error {
	// 1. 规范化输入里的 images / videos / audios 已经统一成数字素材 ID；逐个限定当前用户和对应媒体类型。
	for _, ref := range modelcfg.MediaRefsFor(snap.Model.Capabilities, input) {
		asset, err := s.assets.Get(ctx, userID, ref.ID)
		if err != nil {
			return errcode.ErrTaskInput.WithMsg(ref.Ref() + "：素材不存在、已过期或不属于当前用户")
		}
		if asset.Kind != ref.Kind {
			return errcode.ErrTaskInput.WithMsg(ref.Ref() + "：素材类型不匹配")
		}
		// 2. 同时套用模型配置的单素材 MB 上限，避免只在插件执行阶段才得到模糊失败。
		if limitMB := snap.Model.Capabilities.Refs.Of(ref.Kind).MaxMB; limitMB > 0 && asset.ByteSize > int64(limitMB)<<20 {
			return errcode.ErrTaskInput.WithMsg(ref.Ref() + "：单个素材超过模型限制")
		}
	}
	return nil
}

func localRuntimeKindAllowed(kind string) bool {
	switch kind {
	case model.KindImage, model.KindVideo, model.KindAudio, model.KindText:
		return true
	default:
		return false
	}
}

func localRuntimeHualongUsage(kind string) (string, bool) {
	switch kind {
	case model.KindImage:
		return model.HualongUsageImage, true
	case model.KindVideo:
		return model.HualongUsageVideo, true
	case model.KindText, model.KindAudio:
		return model.HualongUsageText, true
	default:
		return "", false
	}
}

func normalizeLocalCredentialRef(value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if value != "" && trimmed == "" {
		return "", errcode.ErrInvalidParams.WithMsg("credential_ref 不能为空白")
	}
	return trimmed, nil
}

func copyLocalRuntimeInput(raw []byte) (map[string]any, error) {
	var input map[string]any
	if err := json.Unmarshal(raw, &input); err != nil {
		return nil, err
	}
	return input, nil
}

func (s *LocalRuntimeService) reserveTask(ctx context.Context, userID uint64, key string, snap *provider.Snapshot, input map[string]any) (*localRuntimeTask, *model.LocalRuntimeTaskView, error) {
	s.submitMu.Lock()
	defer s.submitMu.Unlock()
	if s.closed {
		return nil, nil, errcode.ErrInternal.WithMsg("本地计算服务正在关闭，请稍后重试")
	}
	if existing := s.taskByKey[localRuntimeTaskKey(userID, key)]; existing != nil {
		return nil, s.taskView(existing, true), nil
	}
	if row, err := s.repo.FindByIdempotencyKey(ctx, userID, key); err == nil {
		view, viewErr := s.receiptView(ctx, row)
		return nil, view, viewErr
	} else if !localRuntimeNotFound(err) {
		return nil, nil, err
	}
	s.cleanupTasksLocked(s.now())
	if len(s.tasks) >= s.opts.MaxTasks {
		return nil, nil, errcode.ErrTooManyTasks.WithMsg("本地运行时活动任务已满，请稍后重试")
	}
	if s.activeTasksForUserLocked(userID) >= s.opts.MaxTasksPerUser {
		return nil, nil, errcode.ErrTooManyTasks.WithMsg("当前用户活动任务已达上限，请稍后重试")
	}

	// 最小回执先落库取得稳定 ID，任何用户内容都不在这里。
	now := s.now()
	deadline := now.Add(localRuntimeTaskDeadline(snap))
	row := &model.LocalRuntimeTaskReceipt{
		UserID: userID, IdempotencyKey: key, ModelKey: snap.Model.Key,
		Status: model.TaskPending, GenerationStatus: model.TaskPending,
		MemoryStatus: model.LocalRuntimeMemoryPending, Version: 1,
		CreatedAt: now, UpdatedAt: now,
	}
	inserted, err := s.repo.Create(ctx, row)
	if err != nil {
		return nil, nil, err
	}
	if !inserted {
		row, findErr := s.repo.FindByIdempotencyKey(ctx, userID, key)
		if findErr != nil {
			return nil, nil, findErr
		}
		view, viewErr := s.receiptView(ctx, row)
		return nil, view, viewErr
	}
	task := newLocalRuntimeTask(row, snap, input, deadline, now.Add(s.opts.TaskTTL))
	s.tasks[task.ID] = task
	s.taskByKey[localRuntimeTaskKey(userID, key)] = task
	// 与回执及内存索引一起登记后台执行，避免并发重试重复提交或 Close 漏等任务。
	s.startTaskSubmitLocked(task)
	return task, nil, nil
}

func newLocalRuntimeTask(row *model.LocalRuntimeTaskReceipt, snap *provider.Snapshot, input map[string]any, deadline, expiresAt time.Time) *localRuntimeTask {
	prompt, _ := input["prompt"].(string)
	return &localRuntimeTask{
		ID: row.ID, UserID: row.UserID, IdempotencyKey: row.IdempotencyKey,
		ModelKey: row.ModelKey, Kind: snap.Model.Kind, Status: row.Status,
		GenerationStatus: row.GenerationStatus, MemoryStatus: row.MemoryStatus,
		Version: row.Version, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
		DeadlineAt: deadline, ExpiresAt: expiresAt, snapshot: snap, input: input, prompt: prompt,
		ModelLabel: snap.Model.Label,
		taskRef:    provider.TaskRef{ID: row.ID, UserID: row.UserID, UserSecretName: snap.UserSecretName},
	}
}

func localRuntimeTaskDeadline(snap *provider.Snapshot) time.Duration {
	if snap != nil {
		if deadline := snap.Model.Deadline.D(); deadline > 0 {
			return deadline
		}
	}
	return defaultTaskDeadline
}

func (s *LocalRuntimeService) submitUpstream(ctx context.Context, task *localRuntimeTask) error {
	task.mu.Lock()
	if !pollAllowedLocked(task) {
		task.mu.Unlock()
		return nil
	}
	snap := task.snapshot
	taskRef := task.taskRef
	input := task.input
	task.SubmittedAt = timePtr(s.now())
	task.Status, task.GenerationStatus = model.TaskRunning, model.TaskRunning
	task.Version++
	task.UpdatedAt = s.now()
	task.mu.Unlock()
	s.persistTask(ctx, task)
	result, err := s.executor.Submit(ctx, snap, provider.SubmitInput{
		Task: taskRef, Input: input,
		OnPrepared: func(_ context.Context, prepared json.RawMessage) error {
			if err := validateLocalRuntimePrepared(prepared); err != nil {
				return err
			}
			task.mu.Lock()
			if task.cancelRequested {
				task.mu.Unlock()
				return context.Canceled
			}
			task.taskRef.Prepared = append(json.RawMessage(nil), prepared...)
			task.mu.Unlock()
			return nil
		},
	})
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		s.expireTask(localRuntimePrivateContext(), task)
		return ctx.Err()
	}
	if err != nil {
		return s.handleSubmitError(ctx, task, err)
	}
	task.mu.Lock()
	if task.cancelRequested || model.IsTerminalStatus(task.Status) || task.Status == model.LocalRuntimeTaskUnknown {
		task.mu.Unlock()
		return nil
	}
	if err := validateLocalRuntimeQueryResult(result.Immediate); result.Immediate != nil && err != nil {
		task.mu.Unlock()
		return s.handleSubmitError(ctx, task, &provider.Error{Class: provider.ClassTerminal, Message: err.Error(), Cause: err})
	}
	if len(result.State) > localRuntimeMaxStateBytes {
		task.mu.Unlock()
		return s.handleSubmitError(ctx, task, &provider.Error{Class: provider.ClassTerminal, Message: "插件状态超过单任务上限"})
	}
	task.ProviderTaskID = result.ProviderTaskID
	task.taskRef.ProviderTaskID = result.ProviderTaskID
	task.taskRef.State = append(json.RawMessage(nil), result.State...)
	if result.Immediate == nil {
		task.Status, task.GenerationStatus = model.TaskQueued, model.TaskQueued
		task.MemoryStatus = model.LocalRuntimeMemoryPending
		task.ErrorCode, task.ErrorMessage = "", ""
		task.Version++
		task.UpdatedAt = s.now()
	}
	task.mu.Unlock()
	if result.Immediate != nil {
		s.applyQueryResult(ctx, task, result.Immediate)
		return nil
	}
	s.persistTask(ctx, task)
	return nil
}

// localRuntimeLogURLPattern 匹配日志里不该出现的素材与上游地址；失败原因里偶尔带整条 URL。
var localRuntimeLogURLPattern = regexp.MustCompile(`https?://\S+`)

// localRuntimeLogError 把失败原因压成一行可以进日志的文本：换行换空格、地址打码、最多 300 字。
// 回执里只给用户一句通用提示（见 markSubmitFailed），真正的原因留在服务端日志里排查用。
func localRuntimeLogError(err error) string {
	text := strings.Join(strings.Fields(err.Error()), " ")
	text = localRuntimeLogURLPattern.ReplaceAllString(text, "<url>")
	if len(text) > 300 {
		text = text[:300] + "…"
	}
	return text
}

func (s *LocalRuntimeService) handleSubmitError(ctx context.Context, task *localRuntimeTask, err error) error {
	task.mu.Lock()
	if task.cancelRequested || model.IsTerminalStatus(task.Status) || task.Status == model.LocalRuntimeTaskUnknown {
		task.mu.Unlock()
		return nil
	}
	class := provider.ClassOf(err)
	logger.Ctx(ctx).Warn("本地运行时任务提交失败",
		zap.String("event", "local-runtime.submit.failed"),
		logger.GenRun(task.ID),
		zap.String("class", string(class)),
		zap.String("error", localRuntimeLogError(err)),
	)
	switch class {
	case provider.ClassSubmitUnknown:
		task.Status, task.GenerationStatus = model.LocalRuntimeTaskUnknown, model.LocalRuntimeTaskUnknown
		task.MemoryStatus = model.LocalRuntimeMemorySkipped
		task.ErrorCode, task.ErrorMessage = localRuntimeSubmitUnknownCode, localRuntimeSubmitUnknownMsg
		task.Recoverable = false
	case provider.ClassRetryable:
		task.Status, task.GenerationStatus = model.TaskFailed, model.TaskFailed
		task.MemoryStatus = model.LocalRuntimeMemorySkipped
		task.ErrorCode, task.ErrorMessage = localRuntimeSubmitFailedCode, "任务提交暂未成功，可重新创建"
		task.Recoverable = true
	default:
		task.Status, task.GenerationStatus = model.TaskFailed, model.TaskFailed
		task.MemoryStatus = model.LocalRuntimeMemorySkipped
		task.ErrorCode, task.ErrorMessage = localRuntimeGenerationFailedCode, localRuntimeGenerationFailedMsg
	}
	task.Version++
	task.UpdatedAt = s.now()
	task.FinishedAt = timePtr(task.UpdatedAt)
	task.mu.Unlock()
	s.persistTask(ctx, task)
	switch class {
	case provider.ClassSubmitUnknown:
		return errcode.ErrChannelPullFailed.WithMsg(localRuntimeSubmitUnknownMsg)
	case provider.ClassRetryable:
		return errcode.ErrChannelPullFailed.WithMsg("任务提交暂未成功，请稍后重新创建")
	default:
		return errcode.ErrChannelPullFailed
	}
}

// GetTask 返回单个任务；上游已生成时在此领取产物到受限内存，重复领取不会重新提交模型。
func (s *LocalRuntimeService) GetTask(ctx context.Context, userID, id uint64) (*model.LocalRuntimeTaskView, error) {
	if userID == 0 {
		return nil, errcode.ErrUnauthorized
	}
	task := s.memoryTask(userID, id)
	if task == nil {
		return s.receiptTaskView(ctx, userID, id)
	}
	if err := s.materializeTask(ctx, task); err != nil {
		return nil, err
	}
	return s.taskView(task, true), nil
}

// ListTasks 返回当前用户最近的任务回执，不触发产物下载；领取动作只发生在单任务 GET。
func (s *LocalRuntimeService) ListTasks(ctx context.Context, userID uint64, req *model.LocalRuntimeTaskListReq) ([]model.LocalRuntimeTaskView, error) {
	if userID == 0 {
		return nil, errcode.ErrUnauthorized
	}
	// 1. 幂等键查询只读回执或本进程任务，不补交、不下载，用于浏览器关闭后恢复已受理任务。
	if req != nil && strings.TrimSpace(req.IdempotencyKey) != "" {
		view, err := s.findExistingTask(ctx, userID, strings.TrimSpace(req.IdempotencyKey))
		if err != nil {
			return nil, err
		}
		if view == nil {
			return []model.LocalRuntimeTaskView{}, nil
		}
		return []model.LocalRuntimeTaskView{*view}, nil
	}
	// 2. 普通列表按用户查询最近回执，不触发任务领取。
	limit := 20
	if req != nil && req.Limit > 0 {
		limit = min(req.Limit, 100)
	}
	rows, err := s.repo.List(ctx, userID, limit)
	if err != nil {
		return nil, err
	}
	views := make([]model.LocalRuntimeTaskView, 0, len(rows))
	for i := range rows {
		if task := s.memoryTask(userID, rows[i].ID); task != nil {
			views = append(views, *s.taskView(task, false))
			continue
		}
		view, viewErr := s.receiptView(ctx, &rows[i])
		if viewErr != nil {
			return nil, viewErr
		}
		views = append(views, *view)
	}
	return views, nil
}

// CancelTask 取消尚未结束的任务；有上游任务编号时尽力通知上游，但无论上游是否支持都停止本进程轮询。
func (s *LocalRuntimeService) CancelTask(ctx context.Context, userID, id uint64) (*model.LocalRuntimeTaskView, error) {
	if userID == 0 {
		return nil, errcode.ErrUnauthorized
	}
	task := s.memoryTask(userID, id)
	if task == nil {
		if _, err := s.receiptTaskView(ctx, userID, id); err != nil {
			return nil, err
		}
		return nil, errcode.ErrTaskNotCancelable
	}
	task.mu.Lock()
	if model.IsTerminalStatus(task.Status) || strings.EqualFold(task.Status, model.LocalRuntimeTaskUnknown) {
		task.mu.Unlock()
		return nil, errcode.ErrTaskNotCancelable
	}
	snap := task.snapshot
	taskRef := task.taskRef
	cancel := task.cancel
	materializeCancel := task.materializeCancel
	task.cancelRequested = true
	task.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if materializeCancel != nil {
		materializeCancel()
	}
	// 上游取消是尽力行为；本地终态先确定，避免轮询或下载稍后返回时复活任务。
	_ = s.executor.Cancel(ctx, snap, taskRef)
	s.setTaskStatus(ctx, task, model.TaskCanceled, model.TaskCanceled, model.LocalRuntimeMemorySkipped, TaskErrCanceled, "已取消，费用由华龙账户按实际用量结算")
	task.mu.Lock()
	task.FinishedAt = timePtr(s.now())
	task.input, task.snapshot = nil, nil
	task.mu.Unlock()
	s.persistTask(ctx, task)
	s.assets.deleteTaskAssets(userID, id)
	return s.taskView(task, false), nil
}
