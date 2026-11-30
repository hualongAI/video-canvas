package service_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/repository"
	"video-canvas/internal/service"
)

var localRuntimePNG = append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, []byte("test-image")...)
var localRuntimeWebM = append([]byte{0x1a, 0x45, 0xdf, 0xa3}, []byte("test-video")...)

type localRuntimeRepoFake struct {
	mu     sync.Mutex
	nextID uint64
	rows   map[uint64]*model.LocalRuntimeTaskReceipt
}

func newLocalRuntimeRepoFake() *localRuntimeRepoFake {
	return &localRuntimeRepoFake{nextID: 100, rows: map[uint64]*model.LocalRuntimeTaskReceipt{}}
}

func (r *localRuntimeRepoFake) Create(_ context.Context, row *model.LocalRuntimeTaskReceipt) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, current := range r.rows {
		if current.UserID == row.UserID && current.IdempotencyKey == row.IdempotencyKey {
			return false, nil
		}
	}
	r.nextID++
	row.ID = r.nextID
	copied := *row
	r.rows[row.ID] = &copied
	return true, nil
}

func (r *localRuntimeRepoFake) FindByID(_ context.Context, userID, id uint64) (*model.LocalRuntimeTaskReceipt, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	row := r.rows[id]
	if row == nil || row.UserID != userID {
		return nil, repository.ErrNotFound
	}
	copied := *row
	return &copied, nil
}

func (r *localRuntimeRepoFake) FindByIdempotencyKey(_ context.Context, userID uint64, key string) (*model.LocalRuntimeTaskReceipt, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, row := range r.rows {
		if row.UserID == userID && row.IdempotencyKey == key {
			copied := *row
			return &copied, nil
		}
	}
	return nil, repository.ErrNotFound
}

func (r *localRuntimeRepoFake) List(_ context.Context, userID uint64, limit int) ([]model.LocalRuntimeTaskReceipt, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rows := make([]model.LocalRuntimeTaskReceipt, 0, limit)
	for _, row := range r.rows {
		if row.UserID == userID {
			rows = append(rows, *row)
		}
	}
	return rows, nil
}

func (r *localRuntimeRepoFake) Update(_ context.Context, row *model.LocalRuntimeTaskReceipt) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	current := r.rows[row.ID]
	if current == nil || current.UserID != row.UserID {
		return repository.ErrNotFound
	}
	if row.Version <= current.Version {
		return repository.ErrStaleVersion
	}
	current.Status = row.Status
	current.GenerationStatus = row.GenerationStatus
	current.MemoryStatus = row.MemoryStatus
	current.ProviderTaskID = row.ProviderTaskID
	current.Recoverable = row.Recoverable
	current.ErrorCode = row.ErrorCode
	current.ErrorMessage = row.ErrorMessage
	current.Version = row.Version
	current.UpdatedAt = row.UpdatedAt
	return nil
}

func (r *localRuntimeRepoFake) snapshot() []model.LocalRuntimeTaskReceipt {
	r.mu.Lock()
	defer r.mu.Unlock()
	rows := make([]model.LocalRuntimeTaskReceipt, 0, len(r.rows))
	for _, row := range r.rows {
		rows = append(rows, *row)
	}
	return rows
}

type localRuntimeRegistryFake struct {
	snap *provider.Snapshot
	err  error
}

func (r *localRuntimeRegistryFake) ListModels(context.Context, string) ([]provider.ModelInfo, error) {
	return nil, nil
}

func (r *localRuntimeRegistryFake) Snapshot(context.Context, string) (*provider.Snapshot, error) {
	copied := *r.snap
	return &copied, r.err
}

type localRuntimeIdentityFake struct {
	snapshotCalls  int
	validateCalls  int
	credentialRef  string
	credentialUse  string
	secretName     string
	resolvedSecret string
	validateErr    error
}

func (i *localRuntimeIdentityFake) SnapshotCredential(_ context.Context, userID uint64, usage, credentialRef string) (string, error) {
	i.snapshotCalls++
	i.credentialUse, i.credentialRef = usage, credentialRef
	if i.secretName != "" {
		return i.secretName, nil
	}
	return provider.UserGatewayVersionedSecretName(userID, "sk-local-runtime-test-123456"), nil
}

func (i *localRuntimeIdentityFake) ResolveCredentialSecret(_ context.Context, _ uint64, secretName string) (string, error) {
	i.resolvedSecret = secretName
	return "sk-local-runtime-test-123456", nil
}

func (i *localRuntimeIdentityFake) ValidateUserModel(context.Context, uint64, *provider.Snapshot) error {
	i.validateCalls++
	return i.validateErr
}

type localRuntimeDynamicIdentityFake struct {
	*localRuntimeIdentityFake
	snapshot     *provider.Snapshot
	resolveCalls int
}

func (i *localRuntimeDynamicIdentityFake) ResolveModelSnapshot(ctx context.Context, userID uint64, modelKey, credentialRef string, registry provider.Registry) (*provider.Snapshot, error) {
	i.resolveCalls++
	if _, err := registry.Snapshot(ctx, modelKey); err != nil && !errors.Is(err, provider.ErrModelUnavailable) {
		return nil, err
	}
	copied := *i.snapshot
	copied.UserID = userID
	usage, ok := localRuntimeTestUsage(copied.Model.Kind)
	if !ok {
		return nil, provider.ErrModelUnavailable
	}
	secretName, err := i.SnapshotCredential(ctx, userID, usage, credentialRef)
	if err != nil {
		return nil, err
	}
	copied.UserSecretName = secretName
	return &copied, nil
}

func localRuntimeTestUsage(kind string) (string, bool) {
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

type localRuntimeExecutorFake struct {
	mu          sync.Mutex
	saver       provider.AssetSaver
	store       provider.AssetStore
	submitFn    func(context.Context, *provider.Snapshot, provider.SubmitInput) (*provider.SubmitResult, error)
	queryFn     func(context.Context, *provider.Snapshot, provider.TaskRef) (*provider.QueryResult, error)
	downloadFn  func(context.Context, *provider.Snapshot, string) (*provider.Download, error)
	submitCount int
	queryCount  int
	cancelCount int
	downCount   int
}

func (e *localRuntimeExecutorFake) Submit(ctx context.Context, snap *provider.Snapshot, in provider.SubmitInput) (*provider.SubmitResult, error) {
	e.mu.Lock()
	e.submitCount++
	e.mu.Unlock()
	if e.submitFn != nil {
		return e.submitFn(ctx, snap, in)
	}
	return &provider.SubmitResult{ProviderTaskID: "upstream-task"}, nil
}

func (e *localRuntimeExecutorFake) Query(ctx context.Context, snap *provider.Snapshot, task provider.TaskRef) (*provider.QueryResult, error) {
	e.mu.Lock()
	e.queryCount++
	e.mu.Unlock()
	if e.queryFn != nil {
		return e.queryFn(ctx, snap, task)
	}
	return &provider.QueryResult{Status: provider.StatusRunning}, nil
}

func (e *localRuntimeExecutorFake) Cancel(context.Context, *provider.Snapshot, provider.TaskRef) error {
	e.mu.Lock()
	e.cancelCount++
	e.mu.Unlock()
	return nil
}

func (e *localRuntimeExecutorFake) Download(ctx context.Context, snap *provider.Snapshot, rawURL string) (*provider.Download, error) {
	e.mu.Lock()
	e.downCount++
	e.mu.Unlock()
	if e.downloadFn != nil {
		return e.downloadFn(ctx, snap, rawURL)
	}
	return &provider.Download{Body: io.NopCloser(bytes.NewReader(localRuntimePNG)), ContentType: "image/png", Size: int64(len(localRuntimePNG))}, nil
}

func (e *localRuntimeExecutorFake) counts() (submit, cancel, download int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.submitCount, e.cancelCount, e.downCount
}

type localRuntimeEnv struct {
	svc      *service.LocalRuntimeService
	repo     *localRuntimeRepoFake
	registry *localRuntimeRegistryFake
	identity *localRuntimeIdentityFake
	executor *localRuntimeExecutorFake
}

func newLocalRuntimeEnv(t *testing.T, opts service.LocalRuntimeOptions, submitFn func(context.Context, *provider.Snapshot, provider.SubmitInput) (*provider.SubmitResult, error)) *localRuntimeEnv {
	t.Helper()
	identity := &localRuntimeIdentityFake{}
	return newLocalRuntimeEnvWithIdentity(t, opts, submitFn, identity, identity)
}

func newLocalRuntimeEnvWithIdentity(t *testing.T, opts service.LocalRuntimeOptions, submitFn func(context.Context, *provider.Snapshot, provider.SubmitInput) (*provider.SubmitResult, error), identity service.LocalRuntimeIdentity, counters *localRuntimeIdentityFake) *localRuntimeEnv {
	t.Helper()
	repo := newLocalRuntimeRepoFake()
	registry := &localRuntimeRegistryFake{snap: localRuntimeSnapshot()}
	executor := &localRuntimeExecutorFake{submitFn: submitFn}
	if opts.PollInterval <= 0 {
		opts.PollInterval = time.Hour
	}
	opts.URLSigningKey = []byte("local-runtime-test-signing-key")
	svc, err := service.NewLocalRuntimeService(service.LocalRuntimeDeps{
		Repo: repo, Registry: registry, Identity: identity,
		ExecutorFactory: func(store provider.AssetStore, saver provider.AssetSaver) provider.Executor {
			executor.store, executor.saver = store, saver
			return executor
		},
		Options: opts,
	})
	if err != nil {
		t.Fatalf("创建服务失败：%v", err)
	}
	t.Cleanup(svc.Close)
	return &localRuntimeEnv{svc: svc, repo: repo, registry: registry, identity: counters, executor: executor}
}

func localRuntimeSnapshot() *provider.Snapshot {
	return &provider.Snapshot{
		Model: provider.ModelSnapshot{
			Key: "image-1", Kind: model.KindImage, Label: "测试图片", Deadline: modelcfg.Duration(5 * time.Minute),
			Capabilities: modelcfg.Capabilities{
				Ops: []string{modelcfg.OpT2I}, Prompt: modelcfg.PromptSpec{MaxLength: 200},
			},
		},
		Channel: provider.ChannelSnapshot{Key: "channel-1", BaseURL: "https://upstream.invalid"},
	}
}

func localRuntimeSubmitReq(prompt string) *model.LocalRuntimeSubmitReq {
	return &model.LocalRuntimeSubmitReq{ModelKey: "image-1", Input: map[string]any{"prompt": prompt}}
}

func localRuntimeImmediate(outputs ...provider.Output) func(context.Context, *provider.Snapshot, provider.SubmitInput) (*provider.SubmitResult, error) {
	return func(context.Context, *provider.Snapshot, provider.SubmitInput) (*provider.SubmitResult, error) {
		return &provider.SubmitResult{
			ProviderTaskID: "upstream-1",
			Immediate:      &provider.QueryResult{Status: provider.StatusSucceeded, Outputs: outputs},
		}, nil
	}
}

func localRuntimeWaitView(
	t *testing.T,
	env *localRuntimeEnv,
	userID, id uint64,
	idempotencyKey string,
	want func(model.LocalRuntimeTaskView) bool,
	description string,
) model.LocalRuntimeTaskView {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	var last model.LocalRuntimeTaskView
	found := false
	for {
		views, err := env.svc.ListTasks(context.Background(), userID, &model.LocalRuntimeTaskListReq{
			IdempotencyKey: idempotencyKey,
		})
		if err != nil {
			t.Fatalf("轮询任务失败：%v", err)
		}
		for _, view := range views {
			if view.ID != id {
				continue
			}
			last = view
			found = true
			if want(view) {
				return view
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("等待%s超时：found=%t view=%+v", description, found, last)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestLocalRuntimeSubmitIdempotencyAndMinimalReceipt(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, localRuntimeImmediate(provider.Output{Type: provider.OutputText, MediaType: model.KindText, Text: "done"}))
	const prompt = "only-in-memory-prompt"
	req := localRuntimeSubmitReq(prompt)
	req.CredentialRef = "cred-image"
	first, err := env.svc.SubmitTask(context.Background(), 7, "idem-1", req)
	if err != nil {
		t.Fatalf("首次提交失败：%v", err)
	}
	second, err := env.svc.SubmitTask(context.Background(), 7, "idem-1", localRuntimeSubmitReq(prompt))
	if err != nil {
		t.Fatalf("幂等重复提交失败：%v", err)
	}
	localRuntimeWaitView(t, env, 7, first.ID, "idem-1", func(view model.LocalRuntimeTaskView) bool {
		return view.GenerationStatus == model.LocalRuntimeGenerationSucceeded
	}, "生成完成")
	if first.ID != second.ID {
		t.Fatalf("同键必须返回原任务：first=%d second=%d", first.ID, second.ID)
	}
	if submit, _, _ := env.executor.counts(); submit != 1 {
		t.Fatalf("同键只能提交一次：submits=%d", submit)
	}
	if first.Credits != 0 || first.ChargedCredits == nil || *first.ChargedCredits != 0 {
		t.Fatalf("本地运行时不应扣画布积分：%+v", first.GenerationTaskView)
	}
	if env.identity.snapshotCalls != 1 || env.identity.validateCalls != 1 {
		t.Fatalf("应冻结一次用户 Key 并复用模型校验：calls=%d/%d", env.identity.snapshotCalls, env.identity.validateCalls)
	}
	if env.identity.credentialUse != model.HualongUsageImage || env.identity.credentialRef != "cred-image" {
		t.Fatalf("应按图片用途冻结 credential_ref：usage=%q ref=%q", env.identity.credentialUse, env.identity.credentialRef)
	}
	rows := env.repo.snapshot()
	if len(rows) != 1 {
		t.Fatalf("应只有一条最小回执：%+v", rows)
	}
	raw, _ := json.Marshal(rows[0])
	if strings.Contains(string(raw), prompt) {
		t.Fatalf("最小回执泄露了提示词：%s", raw)
	}
	if rows[0].ProviderTaskID != "upstream-1" {
		t.Fatalf("回执未保存上游任务编号：%+v", rows[0])
	}
}

func TestLocalRuntimeDynamicIdentityUsesFrozenSnapshotAndFullUpstreamModel(t *testing.T) {
	const shortKey = "model-short-hash"
	upstream := "provider/full-upstream-" + strings.Repeat("x", 240)
	dynamicSnapshot := localRuntimeSnapshot()
	dynamicSnapshot.Model.Key = shortKey
	dynamicSnapshot.Model.UpstreamModel = upstream
	identity := &localRuntimeDynamicIdentityFake{
		localRuntimeIdentityFake: &localRuntimeIdentityFake{},
		snapshot:                 dynamicSnapshot,
	}
	submitted := make(chan *provider.Snapshot, 1)
	env := newLocalRuntimeEnvWithIdentity(t, service.LocalRuntimeOptions{}, func(_ context.Context, snap *provider.Snapshot, _ provider.SubmitInput) (*provider.SubmitResult, error) {
		submitted <- snap
		return &provider.SubmitResult{ProviderTaskID: "dynamic-upstream"}, nil
	}, identity, identity.localRuntimeIdentityFake)
	env.registry.err = provider.ErrModelUnavailable

	_, err := env.svc.SubmitTask(context.Background(), 7, "dynamic-model", &model.LocalRuntimeSubmitReq{
		ModelKey: shortKey, CredentialRef: "cred-image", Input: map[string]any{"prompt": "draw"},
	})
	if err != nil {
		t.Fatalf("动态模型提交失败：%v", err)
	}
	var submittedSnapshot *provider.Snapshot
	select {
	case submittedSnapshot = <-submitted:
	case <-time.After(time.Second):
		t.Fatal("执行器没有收到动态模型提交")
	}
	if submittedSnapshot == nil || submittedSnapshot.Model.UpstreamModel != upstream || len(submittedSnapshot.Model.UpstreamModel) <= 128 {
		t.Fatalf("执行器未收到完整上游模型名：%+v", submittedSnapshot)
	}
	if submittedSnapshot.UserID != 7 || submittedSnapshot.UserSecretName == "" {
		t.Fatalf("动态快照没有保持冻结身份：%+v", submittedSnapshot)
	}
	if identity.resolveCalls != 1 || env.identity.snapshotCalls != 1 || env.identity.validateCalls != 1 {
		t.Fatalf("解析、冻结、校验次数错误：resolve=%d freeze=%d validate=%d",
			identity.resolveCalls, env.identity.snapshotCalls, env.identity.validateCalls)
	}
	if submit, _, _ := env.executor.counts(); submit != 1 {
		t.Fatalf("动态模型应提交执行器一次：%d", submit)
	}
}

func TestLocalRuntimeDynamicIdentityPermissionFailureSkipsExecutor(t *testing.T) {
	const shortKey = "denied-model-hash"
	dynamicSnapshot := localRuntimeSnapshot()
	dynamicSnapshot.Model.Key = shortKey
	dynamicSnapshot.Model.UpstreamModel = "provider/denied-upstream"
	identity := &localRuntimeDynamicIdentityFake{
		localRuntimeIdentityFake: &localRuntimeIdentityFake{validateErr: provider.ErrModelUnavailable},
		snapshot:                 dynamicSnapshot,
	}
	env := newLocalRuntimeEnvWithIdentity(t, service.LocalRuntimeOptions{}, nil, identity, identity.localRuntimeIdentityFake)
	env.registry.err = provider.ErrModelUnavailable

	_, err := env.svc.SubmitTask(context.Background(), 7, "dynamic-denied", &model.LocalRuntimeSubmitReq{
		ModelKey: shortKey, CredentialRef: "cred-image", Input: map[string]any{"prompt": "draw"},
	})
	if !errors.Is(err, provider.ErrModelUnavailable) {
		t.Fatalf("无权限动态模型必须拒绝：%v", err)
	}
	if env.identity.snapshotCalls != 1 || env.identity.validateCalls != 1 {
		t.Fatalf("失败前应只冻结和校验一次：freeze=%d validate=%d", env.identity.snapshotCalls, env.identity.validateCalls)
	}
	if submit, _, _ := env.executor.counts(); submit != 0 {
		t.Fatalf("无权限模型不得调用执行器：%d", submit)
	}
	if rows := env.repo.snapshot(); len(rows) != 0 {
		t.Fatalf("鉴权失败不应创建任务回执：%+v", rows)
	}
}

func TestLocalRuntimeSubmitFreezesImageVideoAndTextCredentialRefs(t *testing.T) {
	tests := []struct {
		kind  string
		usage string
		caps  modelcfg.Capabilities
	}{
		{model.KindImage, model.HualongUsageImage, modelcfg.Capabilities{Ops: []string{modelcfg.OpT2I}, Prompt: modelcfg.PromptSpec{MaxLength: 200}}},
		{model.KindVideo, model.HualongUsageVideo, modelcfg.Capabilities{Ops: []string{modelcfg.OpT2V}, Prompt: modelcfg.PromptSpec{MaxLength: 200}}},
		{model.KindText, model.HualongUsageText, modelcfg.Capabilities{Prompt: modelcfg.PromptSpec{MaxLength: 200}}},
	}
	for _, tt := range tests {
		t.Run(tt.kind, func(t *testing.T) {
			env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, nil)
			env.registry.snap = &provider.Snapshot{
				Model: provider.ModelSnapshot{
					Key: "model-" + tt.kind, Kind: tt.kind, Capabilities: tt.caps,
				},
				Channel: provider.ChannelSnapshot{Key: "channel-1", BaseURL: "https://upstream.invalid"},
			}
			credentialRef := "cred-" + tt.kind
			_, err := env.svc.SubmitTask(context.Background(), 7, "usage-"+tt.kind, &model.LocalRuntimeSubmitReq{
				ModelKey: env.registry.snap.Model.Key, CredentialRef: credentialRef,
				Input: map[string]any{"prompt": "private prompt"},
			})
			if err != nil {
				t.Fatalf("提交失败：%v", err)
			}
			if env.identity.credentialUse != tt.usage || env.identity.credentialRef != credentialRef {
				t.Fatalf("凭据用途或引用不匹配：usage=%q ref=%q", env.identity.credentialUse, env.identity.credentialRef)
			}
		})
	}
}

func TestLocalRuntimeAcceptsCredentialNameOutsideLegacyPrefix(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, nil)
	env.identity.secretName = "hcred:v2:user:7:image"
	if _, err := env.svc.SubmitTask(context.Background(), 7, "new-secret-name", localRuntimeSubmitReq("draw")); err != nil {
		t.Fatalf("新版本化凭据名不应被旧前缀拒绝：%v", err)
	}
}

func TestLocalRuntimeIdempotencyAndReadsAreOwnerScoped(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, nil)
	first, err := env.svc.SubmitTask(context.Background(), 7, "shared-key", localRuntimeSubmitReq("owner seven"))
	if err != nil {
		t.Fatal(err)
	}
	second, err := env.svc.SubmitTask(context.Background(), 8, "shared-key", localRuntimeSubmitReq("owner eight"))
	if err != nil {
		t.Fatal(err)
	}
	if first.ID == second.ID {
		t.Fatalf("不同用户不能共用幂等回执：%d", first.ID)
	}
	if _, err := env.svc.GetTask(context.Background(), 8, first.ID); codeOf(err) != errcode.ErrTaskNotFound.Code {
		t.Fatalf("跨用户读取必须按不存在处理：%v", err)
	}
	if _, err := env.svc.GetTask(context.Background(), 7, second.ID); codeOf(err) != errcode.ErrTaskNotFound.Code {
		t.Fatalf("反向跨用户读取必须按不存在处理：%v", err)
	}
}

func TestLocalRuntimeProviderPayloadBounds(t *testing.T) {
	t.Run("prepared", func(t *testing.T) {
		env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, nil)
		env.executor.submitFn = func(ctx context.Context, _ *provider.Snapshot, in provider.SubmitInput) (*provider.SubmitResult, error) {
			if err := in.OnPrepared(ctx, bytes.Repeat([]byte("p"), (64<<10)+1)); err != nil {
				return nil, err
			}
			return &provider.SubmitResult{ProviderTaskID: "unexpected"}, nil
		}
		view, err := env.svc.SubmitTask(context.Background(), 7, "prepared-too-large", localRuntimeSubmitReq("bound"))
		if err != nil {
			t.Fatalf("任务应先同步受理：%v", err)
		}
		localRuntimeWaitView(t, env, 7, view.ID, "prepared-too-large", func(view model.LocalRuntimeTaskView) bool {
			return view.Status == model.TaskFailed
		}, "超限 Prepared 最终失败")
	})

	t.Run("state", func(t *testing.T) {
		env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, func(context.Context, *provider.Snapshot, provider.SubmitInput) (*provider.SubmitResult, error) {
			return &provider.SubmitResult{ProviderTaskID: "state-large", State: bytes.Repeat([]byte("s"), (64<<10)+1)}, nil
		})
		view, err := env.svc.SubmitTask(context.Background(), 7, "state-too-large", localRuntimeSubmitReq("bound"))
		if err != nil {
			t.Fatalf("任务应先同步受理：%v", err)
		}
		localRuntimeWaitView(t, env, 7, view.ID, "state-too-large", func(view model.LocalRuntimeTaskView) bool {
			return view.Status == model.TaskFailed
		}, "超限 State 最终失败")
	})

	t.Run("outputs", func(t *testing.T) {
		outputs := make([]provider.Output, 65)
		for index := range outputs {
			outputs[index] = provider.Output{Type: provider.OutputText, MediaType: model.KindText, Text: "x"}
		}
		env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, localRuntimeImmediate(outputs...))
		view, err := env.svc.SubmitTask(context.Background(), 7, "outputs-too-many", localRuntimeSubmitReq("bound"))
		if err != nil {
			t.Fatalf("任务应先同步受理：%v", err)
		}
		localRuntimeWaitView(t, env, 7, view.ID, "outputs-too-many", func(view model.LocalRuntimeTaskView) bool {
			return view.Status == model.TaskFailed
		}, "超限产物数量最终失败")
	})
}

func TestLocalRuntimeGetMaterializesURLOnce(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, localRuntimeImmediate(provider.Output{
		Type: provider.OutputURL, URL: "https://cdn.invalid/result.png", MediaType: model.KindImage,
	}))
	submitted, err := env.svc.SubmitTask(context.Background(), 7, "idem-download", localRuntimeSubmitReq("draw"))
	if err != nil {
		t.Fatalf("提交失败：%v", err)
	}
	localRuntimeWaitView(t, env, 7, submitted.ID, "idem-download", func(view model.LocalRuntimeTaskView) bool {
		return view.GenerationStatus == model.LocalRuntimeGenerationSucceeded
	}, "生成完成")
	got, err := env.svc.GetTask(context.Background(), 7, submitted.ID)
	if err != nil {
		t.Fatalf("领取失败：%v", err)
	}
	if got.Status != model.TaskSucceeded || got.GenerationStatus != model.LocalRuntimeGenerationSucceeded || got.MemoryStatus != model.LocalRuntimeMemoryReady {
		t.Fatalf("生成与服务器内存状态不对：%+v", got)
	}
	if len(got.Outputs) != 1 || got.Outputs[0].AssetID == 0 || got.Outputs[0].AssetID > 1<<53-1 || !strings.Contains(got.Outputs[0].URL, "/api/v1/local-runtime/assets/") {
		t.Fatalf("应只暴露本地素材路径：%+v", got.Outputs)
	}
	if _, err := env.svc.GetTask(context.Background(), 7, submitted.ID); err != nil {
		t.Fatalf("重复领取失败：%v", err)
	}
	submitCount, _, downloadCount := env.executor.counts()
	if submitCount != 1 || downloadCount != 1 {
		t.Fatalf("重复领取不能重新生成或重复下载：submit=%d download=%d", submitCount, downloadCount)
	}
	media, err := env.svc.OpenAsset(context.Background(), 7, got.Outputs[0].AssetID)
	if err != nil || !bytes.Equal(media.Body, localRuntimePNG) {
		body := []byte(nil)
		if media != nil {
			body = media.Body
		}
		t.Fatalf("读取内存素材失败：err=%v body=%q", err, body)
	}
}

func TestLocalRuntimeReferenceMediaIDsMapToMemoryAssets(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, nil)
	env.registry.snap = localRuntimeVideoSnapshot()
	image, err := env.svc.UploadAsset(context.Background(), 7, service.LocalRuntimeAssetInput{FileName: "image.png", Body: bytes.NewReader(localRuntimePNG)})
	if err != nil {
		t.Fatalf("上传图片失败：%v", err)
	}
	video, err := env.svc.UploadAsset(context.Background(), 7, service.LocalRuntimeAssetInput{FileName: "video.webm", Body: bytes.NewReader(localRuntimeWebM)})
	if err != nil {
		t.Fatalf("上传视频失败：%v", err)
	}
	audio, err := env.svc.UploadAsset(context.Background(), 7, service.LocalRuntimeAssetInput{FileName: "audio.wav", Body: bytes.NewReader(localRuntimeWAV())})
	if err != nil {
		t.Fatalf("上传音频失败：%v", err)
	}
	for _, id := range []uint64{image.ID, video.ID, audio.ID} {
		if id == 0 || id > 1<<53-1 {
			t.Fatalf("运行时素材 ID 必须是 JS 安全整数：%d", id)
		}
	}
	refsCh := make(chan []modelcfg.MediaRef, 1)
	env.executor.submitFn = func(_ context.Context, _ *provider.Snapshot, in provider.SubmitInput) (*provider.SubmitResult, error) {
		refsCh <- modelcfg.MediaRefs(in.Input)
		return &provider.SubmitResult{ProviderTaskID: "video-upstream"}, nil
	}
	_, err = env.svc.SubmitTask(context.Background(), 7, "media-map", &model.LocalRuntimeSubmitReq{
		ModelKey: "image-1",
		Input: map[string]any{
			"prompt": "animate", "images": []any{image.ID}, "videos": []any{video.ID}, "audios": []any{audio.ID},
		},
	})
	if err != nil {
		t.Fatalf("提交含参考素材的任务失败：%v", err)
	}
	var refs []modelcfg.MediaRef
	select {
	case refs = <-refsCh:
	case <-time.After(time.Second):
		t.Fatal("执行器没有收到参考素材任务")
	}
	if len(refs) != 3 {
		t.Fatalf("应映射三类参考素材：%+v", refs)
	}
	want := map[string]uint64{"image": image.ID, "video": video.ID, "audio": audio.ID}
	for _, ref := range refs {
		if ref.ID != want[ref.Kind] {
			t.Fatalf("%s 的运行时素材 ID 未正确映射：got=%+v", ref.Kind, ref)
		}
	}
}

func TestLocalRuntimeMaskAssetIsOwnerScoped(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, nil)
	env.registry.snap = localRuntimeSnapshot()
	env.registry.snap.Model.Capabilities.Ops = []string{modelcfg.OpT2I, modelcfg.OpI2I}
	env.registry.snap.Model.Capabilities.Refs.Image = modelcfg.RefSpec{On: true, Max: 1, MaxMB: 10}
	env.registry.snap.Model.Capabilities.Params = modelcfg.ParamSet{{
		Name: "mask",
		ParamField: modelcfg.ParamField{
			Type: modelcfg.ParamImage, Label: "遮罩", Open: true,
			VisibleWhen: map[string]any{"op": modelcfg.OpI2I},
		},
	}}
	mask, err := env.svc.UploadAsset(context.Background(), 7, service.LocalRuntimeAssetInput{
		FileName: "mask.png", Body: bytes.NewReader(localRuntimePNG),
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.svc.SubmitTask(context.Background(), 8, "foreign-mask", &model.LocalRuntimeSubmitReq{
		ModelKey: "image-1",
		Input: map[string]any{
			"prompt": "edit", "op": modelcfg.OpI2I, "mask": mask.ID,
		},
	})
	if codeOf(err) != errcode.ErrTaskInput.Code {
		t.Fatalf("其他用户的 mask 必须按任务输入错误拒绝：%v", err)
	}
	if submit, _, _ := env.executor.counts(); submit != 0 {
		t.Fatalf("非法 mask 不能提交上游：%d", submit)
	}
}

func TestLocalRuntimeUploadLimitIs95MiBButGeneratedAssetsKeepMemoryLimit(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, nil)
	if env.svc.MaxAssetBytes() != 95<<20 || env.svc.GeneratedAssetLimitForTest() != 512<<20 {
		t.Fatalf("上传/生成上限分离错误：upload=%d generated=%d",
			env.svc.MaxAssetBytes(), env.svc.GeneratedAssetLimitForTest())
	}
	_, err := env.svc.UploadAsset(context.Background(), 7, service.LocalRuntimeAssetInput{
		FileName: "too-large.png", Size: (95 << 20) + 1, Body: bytes.NewReader(nil),
	})
	if errcodeOf(err) != errcode.ErrAssetTooLarge.Code || !strings.Contains(err.Error(), "95 MiB") {
		t.Fatalf("超过 95 MiB 必须返回明确上传错误：%v", err)
	}
	custom := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{MaxAssetBytes: 64 << 20}, nil)
	if custom.svc.MaxAssetBytes() != 64<<20 {
		t.Fatalf("更小的内存上限应夹取上传上限到 64 MiB，实际 %d", custom.svc.MaxAssetBytes())
	}
}

func TestLocalRuntimeMemoryDeliveryRetryDoesNotResubmit(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, localRuntimeImmediate(provider.Output{
		Type: provider.OutputURL, URL: "https://cdn.invalid/retry.png", MediaType: model.KindImage,
	}))
	var attempts int
	env.executor.downloadFn = func(context.Context, *provider.Snapshot, string) (*provider.Download, error) {
		attempts++
		if attempts == 1 {
			return nil, &provider.Error{Class: provider.ClassRetryable, Message: "临时失败"}
		}
		return &provider.Download{Body: io.NopCloser(bytes.NewReader(localRuntimePNG)), ContentType: "image/png"}, nil
	}
	submitted, err := env.svc.SubmitTask(context.Background(), 7, "idem-retry", localRuntimeSubmitReq("retry"))
	if err != nil {
		t.Fatalf("提交失败：%v", err)
	}
	localRuntimeWaitView(t, env, 7, submitted.ID, "idem-retry", func(view model.LocalRuntimeTaskView) bool {
		return view.GenerationStatus == model.LocalRuntimeGenerationSucceeded
	}, "生成完成")
	first, err := env.svc.GetTask(context.Background(), 7, submitted.ID)
	if err != nil {
		t.Fatalf("首次领取失败：%v", err)
	}
	if first.MemoryStatus != model.LocalRuntimeMemoryFailed || !first.Recoverable {
		t.Fatalf("首次领取应标记可恢复失败：%+v", first)
	}
	second, err := env.svc.GetTask(context.Background(), 7, submitted.ID)
	if err != nil || second.Status != model.TaskSucceeded {
		t.Fatalf("第二次领取应成功：view=%+v err=%v", second, err)
	}
	submitCount, _, downloadCount := env.executor.counts()
	if submitCount != 1 || downloadCount != 2 {
		t.Fatalf("重试只能重新下载：submit=%d download=%d", submitCount, downloadCount)
	}
}

func TestLocalRuntimeIrrecoverableDeliveryStopsRetry(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, localRuntimeImmediate(provider.Output{
		Type: provider.OutputURL, URL: "https://cdn.invalid/expired.png", MediaType: model.KindImage,
	}))
	env.executor.downloadFn = func(context.Context, *provider.Snapshot, string) (*provider.Download, error) {
		return nil, &provider.Error{Class: provider.ClassTerminal, Message: "产物已过期"}
	}
	submitted, err := env.svc.SubmitTask(context.Background(), 7, "idem-terminal-delivery", localRuntimeSubmitReq("terminal"))
	if err != nil {
		t.Fatalf("提交失败：%v", err)
	}
	localRuntimeWaitView(t, env, 7, submitted.ID, "idem-terminal-delivery", func(view model.LocalRuntimeTaskView) bool {
		return view.GenerationStatus == model.LocalRuntimeGenerationSucceeded
	}, "生成完成")
	first, err := env.svc.GetTask(context.Background(), 7, submitted.ID)
	if err != nil {
		t.Fatalf("首次领取失败：%v", err)
	}
	if first.Status != model.TaskFailed || first.GenerationStatus != model.LocalRuntimeGenerationSucceeded ||
		first.MemoryStatus != model.LocalRuntimeMemoryFailed || first.Recoverable {
		t.Fatalf("不可恢复领取失败应终止且保留生成成功：%+v", first)
	}
	if _, err := env.svc.GetTask(context.Background(), 7, submitted.ID); err != nil {
		t.Fatalf("再次查询失败：%v", err)
	}
	submitCount, _, downloadCount := env.executor.counts()
	if submitCount != 1 || downloadCount != 1 {
		t.Fatalf("不可恢复失败后不能重试下载或重提模型：submit=%d download=%d", submitCount, downloadCount)
	}
}

func TestLocalRuntimeCancelDuringDownloadCannotResurrect(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, localRuntimeImmediate(provider.Output{
		Type: provider.OutputURL, URL: "https://cdn.invalid/slow.png", MediaType: model.KindImage,
	}))
	started := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	env.executor.downloadFn = func(context.Context, *provider.Snapshot, string) (*provider.Download, error) {
		once.Do(func() { close(started) })
		<-release
		return &provider.Download{Body: io.NopCloser(bytes.NewReader(localRuntimePNG)), ContentType: "image/png"}, nil
	}
	submitted, err := env.svc.SubmitTask(context.Background(), 7, "cancel-download", localRuntimeSubmitReq("slow"))
	if err != nil {
		t.Fatalf("提交失败：%v", err)
	}
	localRuntimeWaitView(t, env, 7, submitted.ID, "cancel-download", func(view model.LocalRuntimeTaskView) bool {
		return view.GenerationStatus == model.LocalRuntimeGenerationSucceeded
	}, "生成完成")
	type outcome struct {
		view  *model.LocalRuntimeTaskView
		err   error
		panic any
	}
	result := make(chan outcome, 1)
	go func() {
		item := outcome{}
		defer func() {
			item.panic = recover()
			result <- item
		}()
		item.view, item.err = env.svc.GetTask(context.Background(), 7, submitted.ID)
	}()
	<-started
	if _, err := env.svc.CancelTask(context.Background(), 7, submitted.ID); err != nil {
		close(release)
		t.Fatalf("取消失败：%v", err)
	}
	close(release)
	got := <-result
	if got.panic != nil {
		t.Fatalf("下载与取消并发导致 panic：%v", got.panic)
	}
	if got.err != nil || got.view == nil || got.view.Status != model.TaskCanceled {
		t.Fatalf("取消后的视图被下载复活：view=%+v err=%v", got.view, got.err)
	}
	after, err := env.svc.GetTask(context.Background(), 7, submitted.ID)
	if err != nil || after.Status != model.TaskCanceled || len(after.Outputs) != 0 {
		t.Fatalf("取消终态被后续领取覆盖：view=%+v err=%v", after, err)
	}
}

func TestLocalRuntimeCancelDuringQueryCannotResurrect(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{PollInterval: time.Millisecond}, nil)
	started := make(chan struct{})
	release := make(chan struct{})
	env.executor.queryFn = func(context.Context, *provider.Snapshot, provider.TaskRef) (*provider.QueryResult, error) {
		close(started)
		<-release
		return &provider.QueryResult{
			Status: provider.StatusSucceeded,
			Outputs: []provider.Output{{
				Type: provider.OutputURL, URL: "https://cdn.invalid/late.png", MediaType: model.KindImage,
			}},
		}, nil
	}
	submitted, err := env.svc.SubmitTask(context.Background(), 7, "cancel-query", localRuntimeSubmitReq("late"))
	if err != nil {
		t.Fatalf("提交失败：%v", err)
	}
	<-started
	if _, err := env.svc.CancelTask(context.Background(), 7, submitted.ID); err != nil {
		close(release)
		t.Fatalf("取消失败：%v", err)
	}
	close(release)
	deadline := time.Now().Add(200 * time.Millisecond)
	for time.Now().Before(deadline) {
		views, listErr := env.svc.ListTasks(context.Background(), 7, &model.LocalRuntimeTaskListReq{IdempotencyKey: "cancel-query"})
		if listErr != nil || len(views) != 1 || views[0].Status != model.TaskCanceled {
			t.Fatalf("取消后 Query 返回复活了任务：views=%+v err=%v", views, listErr)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if submitCount, _, downloadCount := env.executor.counts(); submitCount != 1 || downloadCount != 0 {
		t.Fatalf("取消后不能重新提交或下载：submit=%d download=%d", submitCount, downloadCount)
	}
}

func TestLocalRuntimeCrashReceiptIsUnknown(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, localRuntimeImmediate(provider.Output{Type: provider.OutputText, Text: "x"}))
	now := time.Now()
	row := &model.LocalRuntimeTaskReceipt{
		ID: 55, UserID: 7, IdempotencyKey: "old", ModelKey: "image-1",
		Status: model.TaskRunning, GenerationStatus: model.TaskRunning,
		MemoryStatus: model.LocalRuntimeMemoryPending, ProviderTaskID: "upstream-old",
		Version: 3, CreatedAt: now, UpdatedAt: now,
	}
	env.repo.rows[row.ID] = row
	view, err := env.svc.GetTask(context.Background(), 7, row.ID)
	if err != nil {
		t.Fatalf("查询崩溃前回执失败：%v", err)
	}
	if view.Status != model.LocalRuntimeTaskUnknown || view.GenerationStatus != model.LocalRuntimeTaskUnknown || view.Recoverable {
		t.Fatalf("重启后应明确标记 unknown 且不可恢复：%+v", view)
	}
	if view.ErrorCode != "runtime_restarted" {
		t.Fatalf("错误码不对：%+v", view)
	}
	if submit, _, _ := env.executor.counts(); submit != 0 {
		t.Fatal("崩溃后回执不能自动重新提交")
	}
}

func TestLocalRuntimeCancelStopsPolling(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{PollInterval: time.Hour}, nil)
	submitted, err := env.svc.SubmitTask(context.Background(), 7, "idem-cancel", localRuntimeSubmitReq("cancel"))
	if err != nil {
		t.Fatalf("提交失败：%v", err)
	}
	localRuntimeWaitView(t, env, 7, submitted.ID, "idem-cancel", func(view model.LocalRuntimeTaskView) bool {
		return view.Status == model.TaskQueued
	}, "任务被上游受理")
	canceled, err := env.svc.CancelTask(context.Background(), 7, submitted.ID)
	if err != nil {
		t.Fatalf("取消失败：%v", err)
	}
	if canceled.Status != model.TaskCanceled || canceled.GenerationStatus != model.TaskCanceled {
		t.Fatalf("取消状态不对：%+v", canceled)
	}
	_, cancelCount, _ := env.executor.counts()
	if cancelCount != 1 {
		t.Fatalf("应通知上游取消一次：%d", cancelCount)
	}
	got, err := env.svc.GetTask(context.Background(), 7, submitted.ID)
	if err != nil || got.Status != model.TaskCanceled || got.ModelLabel == "" {
		t.Fatalf("取消清理快照后 taskView 仍须安全返回模型名：view=%+v err=%v", got, err)
	}
}

func TestLocalRuntimePollingCarriesPrivateContentContext(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{PollInterval: time.Millisecond}, nil)
	private := make(chan bool, 1)
	env.executor.queryFn = func(ctx context.Context, _ *provider.Snapshot, _ provider.TaskRef) (*provider.QueryResult, error) {
		select {
		case private <- logger.PrivateContent(ctx):
		default:
		}
		return &provider.QueryResult{Status: provider.StatusRunning}, nil
	}
	if _, err := env.svc.SubmitTask(context.Background(), 7, "private-poll", localRuntimeSubmitReq("private")); err != nil {
		t.Fatalf("提交失败：%v", err)
	}
	select {
	case ok := <-private:
		if !ok {
			t.Fatal("轮询 goroutine 丢失私密内容标记")
		}
	case <-time.After(time.Second):
		t.Fatal("轮询没有启动")
	}
}

func TestLocalRuntimeCloseWaitsForInflightPoll(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{PollInterval: time.Millisecond}, nil)
	started := make(chan struct{})
	release := make(chan struct{})
	env.executor.queryFn = func(context.Context, *provider.Snapshot, provider.TaskRef) (*provider.QueryResult, error) {
		close(started)
		<-release
		return &provider.QueryResult{Status: provider.StatusRunning}, nil
	}
	if _, err := env.svc.SubmitTask(context.Background(), 7, "close-wait", localRuntimeSubmitReq("shutdown")); err != nil {
		t.Fatalf("提交失败：%v", err)
	}
	<-started
	closed := make(chan struct{})
	go func() {
		env.svc.Close()
		close(closed)
	}()
	select {
	case <-closed:
		t.Fatal("Query 未返回前 Close 不能提前结束并关闭数据库")
	case <-time.After(20 * time.Millisecond):
	}
	close(release)
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("Query 返回后 Close 仍未结束")
	}
}

func TestLocalRuntimeListByIdempotencyKeyIsReadOnlyRecovery(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{PollInterval: time.Hour}, nil)
	submitted, err := env.svc.SubmitTask(context.Background(), 7, "lost-task-id", localRuntimeSubmitReq("recover"))
	if err != nil {
		t.Fatalf("提交失败：%v", err)
	}
	localRuntimeWaitView(t, env, 7, submitted.ID, "lost-task-id", func(view model.LocalRuntimeTaskView) bool {
		return view.Status == model.TaskQueued
	}, "任务被上游受理")
	views, err := env.svc.ListTasks(context.Background(), 7, &model.LocalRuntimeTaskListReq{IdempotencyKey: "lost-task-id"})
	if err != nil {
		t.Fatalf("按幂等键恢复失败：%v", err)
	}
	if len(views) != 1 || views[0].ID != submitted.ID {
		t.Fatalf("应只返回原任务：%+v", views)
	}
	empty, err := env.svc.ListTasks(context.Background(), 7, &model.LocalRuntimeTaskListReq{IdempotencyKey: "missing"})
	if err != nil || len(empty) != 0 {
		t.Fatalf("未知幂等键应返回空列表且不提交：views=%+v err=%v", empty, err)
	}
	if submitCount, _, _ := env.executor.counts(); submitCount != 1 {
		t.Fatalf("恢复查询不能再次提交：%d", submitCount)
	}
}

func TestLocalRuntimeAssetCapacityOwnershipAndTTL(t *testing.T) {
	current := time.Now()
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{
		MaxAssetBytes: 64, MaxMemoryBytes: 130,
		MaxUserMemoryBytes: 65, AssetTTL: time.Minute,
	}, nil)
	env.svc = newLocalRuntimeServiceWithClock(t, env, func() time.Time { return current })
	asset, err := env.svc.UploadAsset(context.Background(), 7, service.LocalRuntimeAssetInput{
		FileName: "a.png", Size: -1, Body: bytes.NewReader(localRuntimePNG),
	})
	if err != nil {
		t.Fatalf("上传失败：%v", err)
	}
	if _, err := env.svc.OpenAsset(context.Background(), 8, asset.ID); errcodeOf(err) != errcode.ErrAssetNotFound.Code {
		t.Fatalf("其他用户必须读不到：%v", err)
	}
	_, err = env.svc.UploadAsset(context.Background(), 7, service.LocalRuntimeAssetInput{
		FileName: "b.png", Size: -1, Body: bytes.NewReader(localRuntimePNG),
	})
	if errcodeOf(err) != errcode.ErrAssetTooLarge.Code {
		t.Fatalf("单用户内存满应明确失败：%v", err)
	}
	if _, err := env.svc.UploadAsset(context.Background(), 8, service.LocalRuntimeAssetInput{
		FileName: "other.png", Body: bytes.NewReader(localRuntimePNG),
	}); err != nil {
		t.Fatalf("其他用户不应受该用户限额影响：%v", err)
	}
	current = current.Add(2 * time.Minute)
	if _, err := env.svc.OpenAsset(context.Background(), 7, asset.ID); errcodeOf(err) != errcode.ErrAssetNotFound.Code {
		t.Fatalf("TTL 后素材必须失效：%v", err)
	}
}

func TestLocalRuntimeAssetBudgetReservedBeforeReading(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{
		MaxAssetBytes: 64, MaxMemoryBytes: 65, MaxUserMemoryBytes: 65,
	}, nil)
	reader := &localRuntimeBlockingReader{
		started: make(chan struct{}), release: make(chan struct{}), body: localRuntimePNG,
	}
	done := make(chan error, 1)
	go func() {
		_, err := env.svc.UploadAsset(context.Background(), 7, service.LocalRuntimeAssetInput{
			FileName: "first.png", Body: reader,
		})
		done <- err
	}()
	<-reader.started
	_, err := env.svc.UploadAsset(context.Background(), 8, service.LocalRuntimeAssetInput{
		FileName: "second.png", Body: bytes.NewReader(localRuntimePNG),
	})
	if errcodeOf(err) != errcode.ErrAssetTooLarge.Code {
		t.Fatalf("首读未完成时另一上传也必须受预留预算限制：%v", err)
	}
	close(reader.release)
	if err := <-done; err != nil {
		t.Fatalf("首个上传读取完成后应成功：%v", err)
	}
}

type localRuntimeBlockingReader struct {
	started chan struct{}
	release chan struct{}
	body    []byte
	once    sync.Once
	sent    bool
}

func (r *localRuntimeBlockingReader) Read(buffer []byte) (int, error) {
	r.once.Do(func() { close(r.started) })
	<-r.release
	if r.sent {
		return 0, io.EOF
	}
	r.sent = true
	return copy(buffer, r.body), nil
}

func TestLocalRuntimePeriodicCleanupRunsWithoutRequest(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{
		AssetTTL: 20 * time.Millisecond, CleanupInterval: 5 * time.Millisecond,
	}, nil)
	if _, err := env.svc.UploadAsset(context.Background(), 7, service.LocalRuntimeAssetInput{
		FileName: "expire.png", Body: bytes.NewReader(localRuntimePNG),
	}); err != nil {
		t.Fatalf("上传失败：%v", err)
	}
	if env.svc.MemoryAssetBytes() == 0 {
		t.Fatal("上传后应占用内存")
	}
	deadline := time.Now().Add(time.Second)
	for env.svc.MemoryAssetBytes() != 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if env.svc.MemoryAssetBytes() != 0 {
		t.Fatal("周期清理未在无请求时释放过期素材")
	}
}

func TestLocalRuntimePerUserTaskLimit(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{MaxTasksPerUser: 1, PollInterval: time.Hour}, nil)
	first, err := env.svc.SubmitTask(context.Background(), 7, "user-limit-1", localRuntimeSubmitReq("one"))
	if err != nil {
		t.Fatalf("首个任务失败：%v", err)
	}
	localRuntimeWaitView(t, env, 7, first.ID, "user-limit-1", func(view model.LocalRuntimeTaskView) bool {
		return view.Status == model.TaskQueued
	}, "首个任务被上游受理")
	_, err = env.svc.SubmitTask(context.Background(), 7, "user-limit-2", localRuntimeSubmitReq("two"))
	if errcodeOf(err) != errcode.ErrTooManyTasks.Code {
		t.Fatalf("单用户任务限额应拒绝第二个任务：%v", err)
	}
	if _, err := env.svc.CancelTask(context.Background(), 7, first.ID); err != nil {
		t.Fatalf("取消首任务失败：%v", err)
	}
}

func TestLocalRuntimeSignedURLUsesAPIV1AndNoAssetRow(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{AssetBaseURL: "https://canvas.example/api/v1"}, nil)
	asset, rawURL, err := env.executor.saver.SaveGenerated(context.Background(), provider.SaveGeneratedInput{
		UserID: 7, TaskID: 99, Kind: model.KindImage, Body: bytes.NewReader(localRuntimePNG), FileName: "result.png",
	})
	if err != nil {
		t.Fatalf("保存生成图失败：%v", err)
	}
	if asset.ID == 0 || asset.ID > 1<<53-1 || !strings.HasPrefix(rawURL, "https://canvas.example/api/v1/local-runtime/assets/") {
		t.Fatalf("素材 ID 或签名 URL 不符合契约：id=%d url=%s", asset.ID, rawURL)
	}
	if len(env.repo.snapshot()) != 0 {
		t.Fatal("生成二进制不能写任务回执或素材行")
	}
}

func localRuntimeVideoSnapshot() *provider.Snapshot {
	return &provider.Snapshot{
		Model: provider.ModelSnapshot{
			Key: "image-1", Kind: model.KindVideo, Label: "测试视频", Deadline: modelcfg.Duration(5 * time.Minute),
			Capabilities: modelcfg.Capabilities{
				Ops: []string{modelcfg.OpOmni}, Prompt: modelcfg.PromptSpec{MaxLength: 200},
				Refs: modelcfg.Refs{
					Image: modelcfg.RefSpec{On: true, Max: 1, MaxMB: 1},
					Video: modelcfg.RefSpec{On: true, Max: 1, MaxMB: 1},
					Audio: modelcfg.RefSpec{On: true, Max: 1, MaxMB: 1},
				},
			},
		},
		Channel: provider.ChannelSnapshot{Key: "channel-1", BaseURL: "https://upstream.invalid"},
	}
}

func localRuntimeWAV() []byte {
	body := make([]byte, 16)
	copy(body, "RIFF")
	copy(body[8:], "WAVE")
	return body
}

func newLocalRuntimeServiceWithClock(t *testing.T, env *localRuntimeEnv, now func() time.Time) *service.LocalRuntimeService {
	t.Helper()
	svc, err := service.NewLocalRuntimeService(service.LocalRuntimeDeps{
		Repo: env.repo, Registry: env.registry, Identity: env.identity,
		ExecutorFactory: func(store provider.AssetStore, saver provider.AssetSaver) provider.Executor {
			env.executor.store, env.executor.saver = store, saver
			return env.executor
		},
		Now: now,
		Options: service.LocalRuntimeOptions{
			MaxAssetBytes: 64, MaxMemoryBytes: 130,
			MaxUserMemoryBytes: 65, AssetTTL: time.Minute,
			URLSigningKey: []byte("local-runtime-test-signing-key"),
		},
	})
	if err != nil {
		t.Fatalf("创建时钟服务失败：%v", err)
	}
	t.Cleanup(svc.Close)
	return svc
}

func errcodeOf(err error) int {
	var business *errcode.Error
	if errors.As(err, &business) {
		return business.Code
	}
	return 0
}
