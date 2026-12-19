package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/repository"
	. "video-canvas/internal/service"
	"video-canvas/internal/service/aiconfigfake"
)

type catalogSyncEnv struct {
	cfg      *AIConfigService
	repo     *aiconfigfake.MemRepo
	locked   *lockedMemRepo
	store    *aiconfigfake.CatalogSyncStore
	tx       *catalogSyncTestTxRunner
	provider *aiconfigfake.VideoCatalogProvider
	image    *aiconfigfake.ImageCatalogProvider
}

func newCatalogSyncEnv(t *testing.T) *catalogSyncEnv {
	t.Helper()
	repo := aiconfigfake.NewMemRepo()
	mu := &sync.RWMutex{}
	locked := &lockedMemRepo{MemRepo: repo, mu: mu}
	cfg := NewAIConfigService(locked, locked, locked, "test-master-key")
	store := aiconfigfake.NewCatalogSyncStore()
	tx := &catalogSyncTestTxRunner{repo: repo, store: store, mu: mu}
	vp := &aiconfigfake.VideoCatalogProvider{}
	ip := &aiconfigfake.ImageCatalogProvider{}
	cfg.SetVideoCatalogProvider(vp)
	cfg.SetImageCatalogProvider(ip)
	cfg.SetCatalogSyncStore(store)
	cfg.SetCatalogSyncTxRunner(tx)
	cfg.SetAuditWriter(repo)
	env := &catalogSyncEnv{cfg: cfg, repo: repo, locked: locked, store: store, tx: tx, provider: vp, image: ip}
	if err := repo.CreateChannel(context.Background(), &model.AIChannel{
		Key: "main", Name: "主渠道", BaseURL: "https://gw.example.com", Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SetSecret(context.Background(), model.ChannelSecretName("main"), "sk-super-secret", 1); err != nil {
		t.Fatal(err)
	}
	return env
}

// lockedMemRepo 用共享读写锁模拟数据库行锁：目录同步事务持有写锁时，人工保存必须等待。
type lockedMemRepo struct {
	*aiconfigfake.MemRepo
	mu *sync.RWMutex
}

func (r *lockedMemRepo) SaveModel(ctx context.Context, in repository.SaveModelInput) (*model.AIConfigRevision, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.MemRepo.SaveModel(ctx, in)
}

func (r *lockedMemRepo) DeleteModel(ctx context.Context, key string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.MemRepo.DeleteModel(ctx, key)
}

func (r *lockedMemRepo) SetModelEnabled(ctx context.Context, key string, enabled bool) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.MemRepo.SetModelEnabled(ctx, key, enabled)
}

func (r *lockedMemRepo) SetModelSort(ctx context.Context, key string, sortNo int) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.MemRepo.SetModelSort(ctx, key, sortNo)
}

func (r *lockedMemRepo) GetModelConfig(ctx context.Context, key string) (*model.AIConfigRevision, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.MemRepo.GetModelConfig(ctx, key)
}

func (r *lockedMemRepo) GetModelPointer(ctx context.Context, key string) (*model.AIModel, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.MemRepo.GetModelPointer(ctx, key)
}

func (r *lockedMemRepo) ListModelConfigs(ctx context.Context) ([]model.AIConfigRevision, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.MemRepo.ListModelConfigs(ctx)
}

func (r *lockedMemRepo) ListModelPointers(ctx context.Context) ([]model.AIModel, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.MemRepo.ListModelPointers(ctx)
}

type catalogSyncTestTxRunner struct {
	repo  *aiconfigfake.MemRepo
	store *aiconfigfake.CatalogSyncStore
	mu    *sync.RWMutex

	failSaveAt      int
	failDeleteAt    int
	failUpdateBatch bool
	failCommitAt    int
	saveCalls       int
	deleteCalls     int
	commitCalls     int
	failErr         error
	afterLockModel  func(key string)
}

func (r *catalogSyncTestTxRunner) resetFailures() {
	r.failSaveAt, r.failDeleteAt, r.failUpdateBatch, r.failCommitAt = 0, 0, false, 0
	r.saveCalls, r.deleteCalls, r.commitCalls = 0, 0, 0
	r.failErr = nil
	r.afterLockModel = nil
}

func (r *catalogSyncTestTxRunner) WithCatalogSyncTx(ctx context.Context, fn func(tx repository.AICatalogSyncTx) error) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	tx := &catalogSyncTestTx{runner: r}
	if err := fn(tx); err != nil {
		return err
	}
	r.commitCalls++
	if r.failCommitAt > 0 && r.commitCalls == r.failCommitAt {
		return r.injectedErr()
	}
	for _, key := range tx.deletes {
		if err := r.repo.DeleteModel(ctx, key); err != nil {
			return err
		}
	}
	for _, in := range tx.saves {
		if _, err := r.repo.SaveModel(ctx, in); err != nil {
			return err
		}
	}
	if tx.batch != nil {
		if err := r.store.UpdateBatch(ctx, tx.batch); err != nil {
			return err
		}
	}
	return nil
}

func (r *catalogSyncTestTxRunner) injectedErr() error {
	if r.failErr != nil {
		return r.failErr
	}
	return errors.New("injected database failure")
}

type catalogSyncTestTx struct {
	runner  *catalogSyncTestTxRunner
	saves   []repository.SaveModelInput
	deletes []string
	batch   *model.AICatalogSyncBatch
}

func (t *catalogSyncTestTx) LockBatch(ctx context.Context, token string) (*model.AICatalogSyncBatch, error) {
	return t.runner.store.GetBatch(ctx, token)
}

func (t *catalogSyncTestTx) UpdateBatch(_ context.Context, batch *model.AICatalogSyncBatch) error {
	if t.runner.failUpdateBatch {
		return t.runner.injectedErr()
	}
	cp := *batch
	cp.PayloadJSON = model.JSONText(append([]byte(nil), batch.PayloadJSON...))
	t.batch = &cp
	return nil
}

func (t *catalogSyncTestTx) LockChannel(ctx context.Context, key string) (*model.AIChannel, error) {
	return t.runner.repo.GetChannel(ctx, key)
}

func (t *catalogSyncTestTx) LockModel(ctx context.Context, key string) (*model.AIModel, *model.AIConfigRevision, error) {
	ptr, err := t.runner.repo.GetModelPointer(ctx, key)
	if err != nil {
		return nil, nil, err
	}
	if ptr.PublishedRevisionID == nil {
		if t.runner.afterLockModel != nil {
			t.runner.afterLockModel(key)
		}
		return ptr, nil, nil
	}
	rev, err := t.runner.repo.GetModelConfig(ctx, key)
	if err != nil {
		return ptr, nil, err
	}
	if t.runner.afterLockModel != nil {
		t.runner.afterLockModel(key)
	}
	return ptr, rev, nil
}

func (t *catalogSyncTestTx) UpstreamTaken(ctx context.Context, kind, channel, upstream, exceptKey string) (bool, error) {
	revs, err := t.runner.repo.ListModelConfigs(ctx)
	if err != nil {
		return false, err
	}
	ptrs, err := t.runner.repo.ListModelPointers(ctx)
	if err != nil {
		return false, err
	}
	ptrByKey := map[string]model.AIModel{}
	for _, p := range ptrs {
		ptrByKey[p.Key] = p
	}
	for _, rev := range revs {
		if rev.TargetKey == exceptKey {
			continue
		}
		ptr, ok := ptrByKey[rev.TargetKey]
		if !ok || strings.TrimSpace(ptr.Kind) != kind {
			continue
		}
		var body struct {
			Kind     string `json:"kind"`
			Channels []struct {
				Channel       string `json:"channel"`
				UpstreamModel string `json:"upstream_model"`
			} `json:"channels"`
		}
		if json.Unmarshal(rev.BodyJSON, &body) != nil || strings.TrimSpace(body.Kind) != kind ||
			len(body.Channels) == 0 || body.Channels[0].Channel != channel || body.Channels[0].UpstreamModel != upstream {
			continue
		}
		return true, nil
	}
	return false, nil
}

func (t *catalogSyncTestTx) SaveModel(_ context.Context, in repository.SaveModelInput) (*model.AIConfigRevision, error) {
	t.runner.saveCalls++
	if t.runner.failSaveAt > 0 && t.runner.saveCalls == t.runner.failSaveAt {
		return nil, t.runner.injectedErr()
	}
	t.saves = append(t.saves, in)
	return nil, nil
}

func (t *catalogSyncTestTx) DeleteModel(ctx context.Context, key string) error {
	t.runner.deleteCalls++
	if t.runner.failDeleteAt > 0 && t.runner.deleteCalls == t.runner.failDeleteAt {
		return t.runner.injectedErr()
	}
	ptr, err := t.runner.repo.GetModelPointer(ctx, key)
	if err != nil {
		return err
	}
	if ptr.Enabled {
		return repository.ErrInUse
	}
	t.deletes = append(t.deletes, key)
	return nil
}

func catalogDuration(minValue, maxValue, def int) provider.VideoCatalogParam {
	return provider.VideoCatalogParam{
		Name: "duration", Type: "number", Label: "时长", Open: true,
		Min: &minValue, Max: &maxValue, Step: catalogIntPtr(1), Default: def, Unit: "秒",
	}
}

func catalogIntPtr(v int) *int { return &v }

func catalogRefs(imageMax, videoMax, audioMax int) provider.VideoCatalogRefs {
	return provider.VideoCatalogRefs{
		Image: provider.VideoCatalogRefSpec{On: imageMax > 0, Max: imageMax, MaxMB: 10},
		Video: provider.VideoCatalogRefSpec{On: videoMax > 0, Max: videoMax, MaxMB: 100},
		Audio: provider.VideoCatalogRefSpec{On: audioMax > 0, Max: audioMax, MaxMB: 20},
	}
}

func catalogOption(options ...any) provider.VideoCatalogParam {
	return provider.VideoCatalogParam{Name: "resolution", Type: "enum", Label: "清晰度", Open: true, Options: options, Default: options[0]}
}

func seedCatalogModel(t *testing.T, repo *aiconfigfake.MemRepo, key, upstream, label string, sortNo int, enabled bool, capsJSON, plugin, version string) {
	t.Helper()
	seedCatalogModelWithSettings(t, repo, key, upstream, label, sortNo, enabled, capsJSON, plugin, version, map[string]any{})
}

func seedCatalogModelWithSettings(t *testing.T, repo *aiconfigfake.MemRepo, key, upstream, label string, sortNo int, enabled bool, capsJSON, plugin, version string, settings map[string]any) {
	t.Helper()
	if settings == nil {
		settings = map[string]any{}
	}
	body := map[string]any{
		"key": key, "kind": "video", "label": label, "deadline": "30m",
		"enabled": enabled, "sort": sortNo,
		"channels": []any{map[string]any{
			"channel": "main", "upstream_model": upstream,
			"protocol": map[string]any{"plugin": plugin, "version": version, "settings": settings},
		}},
		"capabilities": json.RawMessage(capsJSON),
		"pricing":      map[string]any{"billing": "per_call", "external_billing": true, "unit": 0},
	}
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.SaveModel(context.Background(), repository.SaveModelInput{
		Pointer:        repository.ConfigPointer{Target: model.ConfigTargetModel, Key: key, Kind: "video"},
		Body:           raw,
		CreatedBy:      1,
		InitialEnabled: enabled,
		InitialSort:    sortNo,
	}); err != nil {
		t.Fatal(err)
	}
}

func TestCatalogSyncPreviewGroupsActionsAndConvertsCapabilities(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	oldCaps := `{"ops":["t2v"],"refs":{"image":{"on":false,"max":0,"max_mb":0},"video":{"on":false,"max":0,"max_mb":0},"audio":{"on":false,"max":0,"max_mb":0}},"prompt":{"max_length":10000},"params":{"duration":{"type":"number","label":"时长","open":true,"min":1,"max":15,"default":5,"unit":"秒"}}}`
	seedCatalogModel(t, env.repo, "existing-b", "Model B", "Old B", 20, false, oldCaps, "new-api-video", "2.3.0")
	seedCatalogModel(t, env.repo, "existing-d", "Model D", "Old D", 25, true, oldCaps, "missing-plugin", "1.0.0")

	// 先用同一条目录生成 Model C 的草稿并落成现有模型，再验证它被识别为 unchanged。
	cModel := provider.VideoCatalogModel{
		ID: "Model C", DisplayName: "Model C", Enabled: true,
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 12000},
			Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
		},
	}
	env.provider.Catalog = &provider.VideoCatalog{Object: "list", Revision: 3, Models: []provider.VideoCatalogModel{cModel}}
	seedPreview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil || len(seedPreview.Models) != 1 || len(seedPreview.Models[0].Draft) == 0 {
		t.Fatalf("生成 C 草稿失败：%+v %v", seedPreview, err)
	}
	var cDraft map[string]any
	if err := json.Unmarshal(seedPreview.Models[0].Draft, &cDraft); err != nil {
		t.Fatal(err)
	}
	cDraft["key"], cDraft["sort"] = "existing-c", 30
	cBody, _ := json.Marshal(cDraft)
	if _, err := env.repo.SaveModel(ctx, repository.SaveModelInput{
		Pointer: repository.ConfigPointer{Target: model.ConfigTargetModel, Key: "existing-c", Kind: "video"},
		Body:    cBody, InitialEnabled: false, InitialSort: 30,
	}); err != nil {
		t.Fatal(err)
	}

	aModel := provider.VideoCatalogModel{
		ID: "Model A", DisplayName: "Model A", Enabled: true,
		Capabilities: provider.VideoCatalogCapabilities{
			Ops:    []string{"t2v", "i2v", "omni", "flf", "edit", "extend", "upscale"},
			Refs:   catalogRefs(30, 10, 10),
			Prompt: provider.VideoCatalogPrompt{MaxLength: 50000},
			Params: []provider.VideoCatalogParam{
				catalogDuration(4, 30, 5),
				catalogOption("720p", "1080p"),
				{Name: "aspect_ratio", Type: "enum", Label: "画面比例", Open: true, Options: []any{"16:9", "9:16"}, Default: "16:9"},
				{Name: "generate_audio", Type: "boolean", Label: "生成音频", Open: true, Default: true},
				{Name: "style", Type: "string", Label: "风格", Open: true, Default: "写实"},
			},
		},
		Defaults: map[string]any{"resolution": "1080p"},
	}
	bModel := provider.VideoCatalogModel{
		ID: "Model B", DisplayName: "Model B",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v", "i2v"}, Refs: catalogRefs(4, 0, 0),
			Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
		},
	}
	dModel := provider.VideoCatalogModel{
		ID: "Model D", DisplayName: "Model D",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v", "i2v"}, Refs: catalogRefs(2, 0, 0),
			Prompt: provider.VideoCatalogPrompt{MaxLength: 10000},
			Params: []provider.VideoCatalogParam{catalogDuration(1, 20, 5)},
		},
	}
	badModel := provider.VideoCatalogModel{
		ID: "Model E", DisplayName: "Model E",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"flf"}, Refs: catalogRefs(0, 0, 0),
			Prompt: provider.VideoCatalogPrompt{MaxLength: 10000},
			Params: []provider.VideoCatalogParam{catalogDuration(1, 10, 5)},
		},
	}
	env.provider.Catalog = &provider.VideoCatalog{
		Object: "list", Revision: 9, ETag: `"abc"`,
		Models: []provider.VideoCatalogModel{aModel, bModel, cModel, dModel, badModel},
	}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 7, "main")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Token == "" || preview.Channel != "main" || preview.CatalogRevision != 9 || preview.CatalogETag != `"abc"` {
		t.Fatalf("预览头信息不对：%+v", preview)
	}
	if preview.Summary != (CatalogSyncSummary{Create: 1, Update: 1, Unchanged: 1, Skipped: 2}) {
		t.Fatalf("summary = %+v", preview.Summary)
	}
	byAction := map[string][]CatalogSyncPreviewModel{}
	for _, m := range preview.Models {
		byAction[m.Action] = append(byAction[m.Action], m)
	}
	if len(byAction["create"]) != 1 || len(byAction["update"]) != 1 || len(byAction["unchanged"]) != 1 || len(byAction["skipped"]) != 2 {
		t.Fatalf("动作分组不对：%#v", byAction)
	}
	a := byAction["create"][0]
	if a.Key == "" || len(a.Draft) == 0 || a.After == nil {
		t.Fatalf("create 预览缺少 key / draft / after：%+v", a)
	}
	var draft map[string]any
	if err := json.Unmarshal(a.Draft, &draft); err != nil {
		t.Fatal(err)
	}
	if draft["kind"] != "video" || draft["enabled"] != false {
		t.Fatalf("新模型应为未启用的 video：%v", draft)
	}
	channels := draft["channels"].([]any)
	protocol := channels[0].(map[string]any)["protocol"].(map[string]any)
	if protocol["plugin"] != "new-api-video" || protocol["version"] != "3.0.0" {
		t.Fatalf("新模型协议不对：%v", protocol)
	}
	pricing := draft["pricing"].(map[string]any)
	if pricing["external_billing"] != true {
		t.Fatalf("新模型应使用外部计费占位：%v", pricing)
	}
	caps := draft["capabilities"].(map[string]any)
	ops := caps["ops"].([]any)
	if len(ops) != 7 || ops[4] != "edit" || ops[6] != "upscale" {
		t.Fatalf("ops 应覆盖 edit / extend / upscale：%v", ops)
	}
	params := caps["params"].(map[string]any)
	style, ok := params["style"].(map[string]any)
	if !ok || style["type"] != modelcfg.ParamString || style["default"] != "写实" {
		t.Fatalf("string 参数应原样保留为文本参数：%v", params["style"])
	}
	for _, name := range []string{"duration", "resolution", "aspect_ratio", "generate_audio"} {
		if _, ok := params[name]; !ok {
			t.Fatalf("缺少参数 %s：%v", name, params)
		}
	}
	if byAction["skipped"][0].Issue == "" {
		t.Fatal("不支持的能力应给出跳过原因")
	}
	for _, m := range preview.Models {
		if m.Action == "update" && m.UpstreamModel == "Model B" {
			if m.Before == nil || m.After == nil || m.Before.PluginVersion != "2.3.0" || m.After.PluginVersion != "2.3.0" {
				t.Fatalf("更新预览应保留原协议并给出前后摘要：%+v", m)
			}
		}
	}
}

func TestCatalogSyncApplyRequiresConfirmationAndWritesDisabledModels(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	oldCaps := `{"ops":["t2v"],"refs":{"image":{"on":false,"max":0,"max_mb":0},"video":{"on":false,"max":0,"max_mb":0},"audio":{"on":false,"max":0,"max_mb":0}},"prompt":{"max_length":10000},"params":{"duration":{"type":"number","label":"时长","open":true,"min":1,"max":15,"default":5,"unit":"秒"}}}`
	seedCatalogModel(t, env.repo, "existing-b", "Model B", "Old B", 20, false, oldCaps, "new-api-video", "2.3.0")
	seedCatalogModel(t, env.repo, "existing-d", "Model D", "Old D", 25, true, oldCaps, "missing-plugin", "1.0.0")
	aModel := provider.VideoCatalogModel{
		ID: "Model A", DisplayName: "Model A",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v", "i2v", "edit"}, Refs: catalogRefs(4, 2, 0),
			Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
		},
	}
	bModel := provider.VideoCatalogModel{
		ID: "Model B", DisplayName: "Model B",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v", "i2v"}, Refs: catalogRefs(4, 0, 0),
			Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
		},
	}
	dModel := aModel
	dModel.ID, dModel.DisplayName = "Model D", "Model D"
	env.provider.Catalog = &provider.VideoCatalog{Object: "list", Revision: 4, Models: []provider.VideoCatalogModel{aModel, bModel, dModel}}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 7, "main")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.cfg.ApplyCatalogSync(ctx, 7, preview.Token, false); err == nil {
		t.Fatal("confirm=false 必须被拒绝")
	}
	if batch, _ := env.store.GetBatch(ctx, preview.Token); batch.Status != model.CatalogSyncStatusPreview {
		t.Fatalf("未确认时批次状态不能变化：%s", batch.Status)
	}
	result, err := env.cfg.ApplyCatalogSync(ctx, 7, preview.Token, true)
	if err != nil {
		t.Fatal(err)
	}
	if result.Applied != 2 || result.Created != 1 || result.Updated != 1 || result.Skipped != 1 {
		t.Fatalf("应用结果不对：%+v", result)
	}
	aPtr, err := env.repo.GetModelPointer(ctx, result.Models[0].Key)
	if err != nil || aPtr.Enabled || aPtr.Kind != "video" {
		t.Fatalf("新模型应创建且未启用：%+v %v", aPtr, err)
	}
	bCfg, err := env.repo.GetModelConfig(ctx, "existing-b")
	if err != nil {
		t.Fatal(err)
	}
	var bBody map[string]any
	if err := json.Unmarshal(bCfg.BodyJSON, &bBody); err != nil {
		t.Fatal(err)
	}
	protocol := bBody["channels"].([]any)[0].(map[string]any)["protocol"].(map[string]any)
	if protocol["version"] != "2.3.0" {
		t.Fatalf("更新已有模型不应改协议版本：%v", protocol)
	}
	dPtr, _ := env.repo.GetModelPointer(ctx, "existing-d")
	if !dPtr.Enabled {
		t.Fatal("被跳过的已启用模型不能被改动")
	}
	replayed, err := env.cfg.ApplyCatalogSync(ctx, 7, preview.Token, true)
	if err != nil || replayed.Applied != 2 || replayed.Created != 1 || replayed.Updated != 1 || replayed.Skipped != 1 {
		t.Fatalf("同一 token 重放应返回原结果：%+v %v", replayed, err)
	}
	syncAudits := 0
	for _, audit := range env.repo.Audits {
		if audit.Action == model.AuditModelCatalogSync {
			syncAudits++
			if strings.Contains(string(audit.DetailJSON), "sk-super-secret") {
				t.Fatal("审计详情不能包含渠道 Key")
			}
		}
	}
	if syncAudits != 2 {
		t.Fatalf("幂等重放不应重复写审计，实际 %d", syncAudits)
	}
}

func TestCatalogSyncApplyRejectsStaleFingerprintAndExpiredToken(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	oldCaps := `{"ops":["t2v"],"refs":{"image":{"on":false,"max":0,"max_mb":0},"video":{"on":false,"max":0,"max_mb":0},"audio":{"on":false,"max":0,"max_mb":0}},"prompt":{"max_length":10000},"params":{"duration":{"type":"number","label":"时长","open":true,"min":1,"max":15,"default":5,"unit":"秒"}}}`
	seedCatalogModel(t, env.repo, "existing-b", "Model B", "Old B", 20, false, oldCaps, "new-api-video", "2.3.0")
	modelB := provider.VideoCatalogModel{
		ID: "Model B", DisplayName: "Model B",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v", "i2v"}, Refs: catalogRefs(2, 0, 0),
			Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
		},
	}
	env.provider.Catalog = &provider.VideoCatalog{Object: "list", Models: []provider.VideoCatalogModel{modelB}}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	// 人工改动后，应用必须跳过该模型而不是覆盖
	if _, err := env.repo.SaveModel(ctx, repository.SaveModelInput{
		Pointer: repository.ConfigPointer{Target: model.ConfigTargetModel, Key: "existing-b", Kind: "video"},
		Body:    []byte(`{"key":"existing-b","kind":"video","label":"人工改动","channels":[{"channel":"main","upstream_model":"Model B","protocol":{"plugin":"manual","version":"9.9.9","settings":{}}}]}`),
	}); err != nil {
		t.Fatal(err)
	}
	result, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
	if err != nil {
		t.Fatal(err)
	}
	if result.Applied != 0 || result.Skipped != 1 || result.Models[0].Issue == "" {
		t.Fatalf("指纹不一致应跳过：%+v", result)
	}
	replayed, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
	if err != nil || replayed.Applied != 0 || replayed.Skipped != 1 ||
		replayed.Models[0].Issue != result.Models[0].Issue {
		t.Fatalf("已应用批次重放应保留跳过原因：%+v %v", replayed, err)
	}
	// 过期 token 必须拒绝
	env.provider.Catalog = &provider.VideoCatalog{Object: "list", Models: []provider.VideoCatalogModel{modelB}}
	expired, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	env.store.SetExpiresAt(expired.Token, time.Now().Add(-time.Second))
	_, err = env.cfg.ApplyCatalogSync(ctx, 1, expired.Token, true)
	var be *errcode.Error
	if !errors.As(err, &be) || be.Code != errcode.ErrInvalidParams.Code {
		t.Fatalf("过期 token 应返回参数错误：%v", err)
	}
}

func TestCatalogSyncRollbackRestoresBackupAndSkipsHumanChanges(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	oldCaps := `{"ops":["t2v"],"refs":{"image":{"on":false,"max":0,"max_mb":0},"video":{"on":false,"max":0,"max_mb":0},"audio":{"on":false,"max":0,"max_mb":0}},"prompt":{"max_length":10000},"params":{"duration":{"type":"number","label":"时长","open":true,"min":1,"max":15,"default":5,"unit":"秒"}}}`
	seedCatalogModel(t, env.repo, "existing-b", "Model B", "Old B", 20, false, oldCaps, "new-api-video", "2.3.0")
	aModel := provider.VideoCatalogModel{
		ID: "Model A", DisplayName: "Model A",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
		},
	}
	bModel := provider.VideoCatalogModel{
		ID: "Model B", DisplayName: "Model B",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v", "i2v"}, Refs: catalogRefs(2, 0, 0),
			Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
		},
	}
	env.provider.Catalog = &provider.VideoCatalog{Object: "list", Models: []provider.VideoCatalogModel{aModel, bModel}}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	apply, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
	if err != nil || apply.Applied != 2 {
		t.Fatalf("应用失败：%+v %v", apply, err)
	}
	newKey := ""
	for _, m := range apply.Models {
		if m.Action == "create" {
			newKey = m.Key
		}
	}
	rollback, err := env.cfg.RollbackCatalogSync(ctx, 1, preview.Token)
	if err != nil {
		t.Fatal(err)
	}
	if rollback.Deleted != 1 || rollback.Restored != 1 || rollback.Skipped != 0 {
		t.Fatalf("回滚结果不对：%+v", rollback)
	}
	if _, err := env.repo.GetModelPointer(ctx, newKey); !errors.Is(err, repository.ErrNotFound) {
		t.Fatalf("新建模型应被删除：%v", err)
	}
	restored, err := env.repo.GetModelConfig(ctx, "existing-b")
	if err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	if err := json.Unmarshal(restored.BodyJSON, &body); err != nil {
		t.Fatal(err)
	}
	caps := body["capabilities"].(map[string]any)
	if len(caps["ops"].([]any)) != 1 {
		t.Fatalf("应恢复应用前能力：%v", caps)
	}
	replayedRollback, err := env.cfg.RollbackCatalogSync(ctx, 1, preview.Token)
	if err != nil || replayedRollback.Deleted != 1 || replayedRollback.Restored != 1 ||
		replayedRollback.Skipped != 0 {
		t.Fatalf("同一批次重复回滚应幂等返回原结果：%+v %v", replayedRollback, err)
	}
	// 同步后人工改动过的模型，回滚必须跳过
	env.provider.Catalog = &provider.VideoCatalog{Object: "list", Models: []provider.VideoCatalogModel{aModel, bModel}}
	p2, _ := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if _, err := env.cfg.ApplyCatalogSync(ctx, 1, p2.Token, true); err != nil {
		t.Fatal(err)
	}
	cur, _ := env.repo.GetModelConfig(ctx, "existing-b")
	var manual map[string]any
	_ = json.Unmarshal(cur.BodyJSON, &manual)
	manual["label"] = "运营手改"
	manualBody, _ := json.Marshal(manual)
	if _, err := env.repo.SaveModel(ctx, repository.SaveModelInput{
		Pointer: repository.ConfigPointer{Target: model.ConfigTargetModel, Key: "existing-b", Kind: "video"},
		Body:    manualBody,
	}); err != nil {
		t.Fatal(err)
	}
	rb2, err := env.cfg.RollbackCatalogSync(ctx, 1, p2.Token)
	if err != nil {
		t.Fatal(err)
	}
	if rb2.Skipped == 0 {
		t.Fatalf("人工改动过的模型回滚应跳过：%+v", rb2)
	}
	rb2Replay, err := env.cfg.RollbackCatalogSync(ctx, 1, p2.Token)
	if err != nil || rb2Replay.Skipped != rb2.Skipped || len(rb2Replay.Models) != len(rb2.Models) ||
		rb2Replay.Models[0].Issue != rb2.Models[0].Issue {
		t.Fatalf("回滚重放应保留跳过原因：%+v %v", rb2Replay, err)
	}
}

func TestAIChannelServiceFetchVideoCatalogUsesChannelAccessAndRedactsKey(t *testing.T) {
	ctx := context.Background()
	env := newAchEnv(t)
	if _, err := env.svc.Create(ctx, createInput()); err != nil {
		t.Fatal(err)
	}
	if err := env.svc.SetSecret(ctx, 1, "main", "sk-video-catalog-secret"); err != nil {
		t.Fatal(err)
	}
	env.lister.VideoCatalog = &provider.VideoCatalog{
		Object: "list", Revision: 12, ETag: `"etag"`,
		Models: []provider.VideoCatalogModel{{ID: "Seedance 2.5", DisplayName: "Seedance 2.5"}},
	}
	catalog, err := env.svc.FetchVideoCatalog(ctx, "main")
	if err != nil {
		t.Fatal(err)
	}
	if catalog.Revision != 12 || len(catalog.Models) != 1 || env.lister.VideoCalls != 1 {
		t.Fatalf("目录读取结果不对：%+v calls=%d", catalog, env.lister.VideoCalls)
	}
	if env.lister.APIKey != "sk-video-catalog-secret" {
		t.Fatal("应把渠道 Key 作为 Bearer 传给拉取器")
	}
	env.lister.VideoErr = errors.New("upstream failed with sk-video-catalog-secret")
	_, err = env.svc.FetchVideoCatalog(ctx, "main")
	var be *errcode.Error
	if !errors.As(err, &be) || be.Code != errcode.ErrChannelPullFailed.Code {
		t.Fatalf("应包装成拉取失败业务错误：%v", err)
	}
	if strings.Contains(be.Msg, "sk-video-catalog-secret") {
		t.Fatalf("错误信息不能泄露 Key：%s", be.Msg)
	}
}

func catalogSyncSimpleModel(id string) provider.VideoCatalogModel {
	return provider.VideoCatalogModel{
		ID: id, DisplayName: id,
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
		},
	}
}

func TestCatalogSyncApplyFailureInjectionKeepsBatchAndModelsAtomic(t *testing.T) {
	ctx := context.Background()

	t.Run("模型写入中途失败不留下半应用且可重试", func(t *testing.T) {
		env := newCatalogSyncEnv(t)
		env.provider.Catalog = &provider.VideoCatalog{
			Object: "list", Revision: 1,
			Models: []provider.VideoCatalogModel{catalogSyncSimpleModel("Model A"), catalogSyncSimpleModel("Model B")},
		}
		preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
		if err != nil {
			t.Fatal(err)
		}
		env.tx.failSaveAt = 2
		env.tx.failErr = errors.New("postgres failed url=https://gw.example.com api_key=sk-super-secret upstream raw")
		_, err = env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
		if err == nil {
			t.Fatal("第二个模型写入失败时应用必须返回错误")
		}
		if strings.Contains(err.Error(), "gw.example.com") || strings.Contains(err.Error(), "sk-super-secret") ||
			strings.Contains(err.Error(), "postgres failed") {
			t.Fatalf("事务错误必须脱敏：%s", err.Error())
		}
		batch, _ := env.store.GetBatch(ctx, preview.Token)
		if batch.Status != model.CatalogSyncStatusPreview {
			t.Fatalf("事务失败后批次必须留在 preview：%s", batch.Status)
		}
		pointers, _ := env.repo.ListModelPointers(ctx)
		if len(pointers) != 0 {
			t.Fatalf("事务失败不能留下已写入模型：%+v", pointers)
		}

		env.tx.resetFailures()
		applied, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
		if err != nil || applied.Applied != 2 || applied.Created != 2 {
			t.Fatalf("清除故障后同一 token 应可重试成功：%+v %v", applied, err)
		}
		batch, _ = env.store.GetBatch(ctx, preview.Token)
		if batch.Status != model.CatalogSyncStatusApplied {
			t.Fatalf("重试成功后批次应为 applied：%s", batch.Status)
		}
	})

	t.Run("批次最终状态写入失败时模型写入一起回滚", func(t *testing.T) {
		env := newCatalogSyncEnv(t)
		env.provider.Catalog = &provider.VideoCatalog{
			Object: "list", Revision: 2,
			Models: []provider.VideoCatalogModel{catalogSyncSimpleModel("Model A"), catalogSyncSimpleModel("Model B")},
		}
		preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
		if err != nil {
			t.Fatal(err)
		}
		env.tx.failUpdateBatch = true
		if _, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true); err == nil {
			t.Fatal("批次状态更新失败时应用必须返回错误")
		}
		pointers, _ := env.repo.ListModelPointers(ctx)
		if len(pointers) != 0 {
			t.Fatalf("批次状态写失败时模型写入必须回滚：%+v", pointers)
		}
		batch, _ := env.store.GetBatch(ctx, preview.Token)
		if batch.Status != model.CatalogSyncStatusPreview {
			t.Fatalf("批次状态异常：%s", batch.Status)
		}

		env.tx.resetFailures()
		if applied, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true); err != nil || applied.Applied != 2 {
			t.Fatalf("故障恢复后应可重试：%+v %v", applied, err)
		}
	})
}

func TestCatalogSyncRollbackFailureInjectionKeepsAppliedState(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	oldCaps := `{"ops":["t2v"],"refs":{"image":{"on":false,"max":0,"max_mb":0},"video":{"on":false,"max":0,"max_mb":0},"audio":{"on":false,"max":0,"max_mb":0}},"prompt":{"max_length":10000},"params":{"duration":{"type":"number","label":"时长","open":true,"min":1,"max":15,"default":5,"unit":"秒"}}}`
	seedCatalogModel(t, env.repo, "existing-b", "Model B", "Old B", 20, false, oldCaps, "new-api-video", "3.0.0")
	aModel := catalogSyncSimpleModel("Model A")
	bModel := provider.VideoCatalogModel{
		ID: "Model B", DisplayName: "Model B",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v", "i2v"}, Refs: catalogRefs(2, 0, 0),
			Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
		},
	}
	env.provider.Catalog = &provider.VideoCatalog{Object: "list", Models: []provider.VideoCatalogModel{aModel, bModel}}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	applied, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
	if err != nil || applied.Applied != 2 {
		t.Fatalf("应用失败：%+v %v", applied, err)
	}
	newKey := ""
	for _, m := range applied.Models {
		if m.Action == "create" {
			newKey = m.Key
		}
	}
	// 回滚顺序：先删除新建模型，再恢复已有模型；让第二次写入失败，验证两处改动一起回滚。
	env.tx.resetFailures()
	env.tx.failSaveAt = 1
	env.tx.failErr = errors.New("db failed with sk-super-secret")
	if _, err = env.cfg.RollbackCatalogSync(ctx, 1, preview.Token); err == nil {
		t.Fatal("回滚中途失败必须返回错误")
	}
	if strings.Contains(err.Error(), "sk-super-secret") {
		t.Fatalf("回滚错误必须脱敏：%s", err.Error())
	}
	if _, err := env.repo.GetModelPointer(ctx, newKey); err != nil {
		t.Fatalf("回滚事务失败不能提前删除新建模型：%v", err)
	}
	cur, _ := env.repo.GetModelConfig(ctx, "existing-b")
	if !strings.Contains(string(cur.BodyJSON), `"i2v"`) {
		t.Fatalf("回滚事务失败不能提前恢复已有模型：%s", cur.BodyJSON)
	}
	batch, _ := env.store.GetBatch(ctx, preview.Token)
	if batch.Status != model.CatalogSyncStatusApplied {
		t.Fatalf("回滚失败后批次仍应为 applied：%s", batch.Status)
	}

	env.tx.resetFailures()
	rolled, err := env.cfg.RollbackCatalogSync(ctx, 1, preview.Token)
	if err != nil || rolled.Deleted != 1 || rolled.Restored != 1 {
		t.Fatalf("故障恢复后回滚重试应成功：%+v %v", rolled, err)
	}
	batch, _ = env.store.GetBatch(ctx, preview.Token)
	if batch.Status != model.CatalogSyncStatusRolledBack {
		t.Fatalf("重试回滚成功后状态应为 rolled_back：%s", batch.Status)
	}
}

func TestCatalogSyncConcurrentApplyRollbackAndManualEditProtection(t *testing.T) {
	ctx := context.Background()

	t.Run("同一 token 并发应用幂等返回同一结果", func(t *testing.T) {
		env := newCatalogSyncEnv(t)
		env.provider.Catalog = &provider.VideoCatalog{Object: "list", Models: []provider.VideoCatalogModel{catalogSyncSimpleModel("Model A")}}
		preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
		if err != nil {
			t.Fatal(err)
		}
		start := make(chan struct{})
		var wg sync.WaitGroup
		results := make([]*CatalogSyncApplyResult, 2)
		errs := make([]error, 2)
		for i := range 2 {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				results[idx], errs[idx] = env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
			}(i)
		}
		close(start)
		wg.Wait()
		success := 0
		for i := range 2 {
			if errs[i] == nil {
				success++
				if results[i].Applied != 1 {
					t.Fatalf("幂等重放应返回同一应用结果：%+v", results[i])
				}
			}
		}
		if success != 2 {
			t.Fatalf("同一 token 并发应用应都拿到幂等结果，实际 %d：%v", success, errs)
		}
		batch, _ := env.store.GetBatch(ctx, preview.Token)
		if batch.Status != model.CatalogSyncStatusApplied {
			t.Fatalf("并发应用后批次应为 applied：%s", batch.Status)
		}
		syncAudits := 0
		for _, audit := range env.repo.Audits {
			if audit.Action == model.AuditModelCatalogSync {
				syncAudits++
			}
		}
		if syncAudits != 1 {
			t.Fatalf("并发应用只应写一次审计，实际 %d", syncAudits)
		}
	})

	t.Run("并发回滚同一批次幂等返回同一结果", func(t *testing.T) {
		env := newCatalogSyncEnv(t)
		env.provider.Catalog = &provider.VideoCatalog{Object: "list", Models: []provider.VideoCatalogModel{catalogSyncSimpleModel("Model A")}}
		preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true); err != nil {
			t.Fatal(err)
		}
		start := make(chan struct{})
		var wg sync.WaitGroup
		errs := make([]error, 2)
		results := make([]*CatalogSyncRollbackResult, 2)
		for i := range 2 {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				results[idx], errs[idx] = env.cfg.RollbackCatalogSync(ctx, 1, preview.Token)
			}(i)
		}
		close(start)
		wg.Wait()
		success := 0
		for i := range 2 {
			if errs[i] == nil {
				success++
				if results[i].Deleted != 1 {
					t.Fatalf("成功回滚应删除新建模型：%+v", results[i])
				}
			}
		}
		if success != 2 {
			t.Fatalf("同一 token 并发回滚应都拿到幂等结果，实际 %d：%v", success, errs)
		}
		batch, _ := env.store.GetBatch(ctx, preview.Token)
		if batch.Status != model.CatalogSyncStatusRolledBack {
			t.Fatalf("并发回滚后批次应为 rolled_back：%s", batch.Status)
		}
		rollbackAudits := 0
		for _, audit := range env.repo.Audits {
			if audit.Action == model.AuditModelCatalogRollback {
				rollbackAudits++
			}
		}
		if rollbackAudits != 1 {
			t.Fatalf("并发回滚只应写一次审计，实际 %d", rollbackAudits)
		}
	})

	t.Run("预览后人工修改在事务锁内被指纹拒绝", func(t *testing.T) {
		env := newCatalogSyncEnv(t)
		oldCaps := `{"ops":["t2v"],"refs":{"image":{"on":false,"max":0,"max_mb":0},"video":{"on":false,"max":0,"max_mb":0},"audio":{"on":false,"max":0,"max_mb":0}},"prompt":{"max_length":10000},"params":{"duration":{"type":"number","label":"时长","open":true,"min":1,"max":15,"default":5,"unit":"秒"}}}`
		seedCatalogModel(t, env.repo, "existing-b", "Model B", "Old B", 20, false, oldCaps, "new-api-video", "3.0.0")
		env.provider.Catalog = &provider.VideoCatalog{Object: "list", Models: []provider.VideoCatalogModel{{
			ID: "Model B", DisplayName: "Model B",
			Capabilities: provider.VideoCatalogCapabilities{
				Ops: []string{"t2v", "i2v"}, Refs: catalogRefs(2, 0, 0),
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
			},
		}}}
		preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
		if err != nil {
			t.Fatal(err)
		}
		// 模拟人工修改先取得行锁并提交；同步事务随后拿锁时必须看到新指纹并跳过，不能覆盖人工改动。
		env.tx.mu.Lock()
		if _, err := env.repo.SaveModel(ctx, repository.SaveModelInput{
			Pointer: repository.ConfigPointer{Target: model.ConfigTargetModel, Key: "existing-b", Kind: "video"},
			Body:    []byte(`{"key":"existing-b","kind":"video","label":"人工先改","channels":[{"channel":"main","upstream_model":"Model B","protocol":{"plugin":"manual","version":"9.9.9","settings":{}}}]}`),
		}); err != nil {
			env.tx.mu.Unlock()
			t.Fatal(err)
		}
		env.tx.mu.Unlock()
		applied, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
		if err != nil {
			t.Fatal(err)
		}
		if applied.Applied != 0 || applied.Skipped != 1 || applied.Models[0].Issue == "" {
			t.Fatalf("人工修改后的模型必须跳过：%+v", applied)
		}
		cur, _ := env.repo.GetModelConfig(ctx, "existing-b")
		if !strings.Contains(string(cur.BodyJSON), `"人工先改"`) {
			t.Fatalf("不能覆盖人工修改：%s", cur.BodyJSON)
		}
	})

	t.Run("同步事务持锁期间人工保存被阻塞且最终保留人工结果", func(t *testing.T) {
		env := newCatalogSyncEnv(t)
		oldCaps := `{"ops":["t2v"],"refs":{"image":{"on":false,"max":0,"max_mb":0},"video":{"on":false,"max":0,"max_mb":0},"audio":{"on":false,"max":0,"max_mb":0}},"prompt":{"max_length":10000},"params":{"duration":{"type":"number","label":"时长","open":true,"min":1,"max":15,"default":5,"unit":"秒"}}}`
		seedCatalogModel(t, env.repo, "existing-b", "Model B", "Old B", 20, false, oldCaps, "new-api-video", "3.0.0")
		env.provider.Catalog = &provider.VideoCatalog{Object: "list", Models: []provider.VideoCatalogModel{{
			ID: "Model B", DisplayName: "Model B",
			Capabilities: provider.VideoCatalogCapabilities{
				Ops: []string{"t2v", "i2v"}, Refs: catalogRefs(2, 0, 0),
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
			},
		}}}
		preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
		if err != nil {
			t.Fatal(err)
		}
		locked := make(chan struct{})
		attempted := make(chan struct{})
		release := make(chan struct{})
		manualDone := make(chan error, 1)
		env.tx.afterLockModel = func(key string) {
			if key != "existing-b" {
				return
			}
			close(locked)
			go func() {
				close(attempted)
				_, err := env.locked.SaveModel(ctx, repository.SaveModelInput{
					Pointer: repository.ConfigPointer{Target: model.ConfigTargetModel, Key: "existing-b", Kind: "video"},
					Body:    []byte(`{"key":"existing-b","kind":"video","label":"事务中人工修改","channels":[{"channel":"main","upstream_model":"Model B","protocol":{"plugin":"manual","version":"9.9.9","settings":{}}}]}`),
				})
				manualDone <- err
			}()
			<-release
		}
		applyErr := make(chan error, 1)
		go func() {
			_, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
			applyErr <- err
		}()
		<-locked
		<-attempted
		select {
		case <-manualDone:
			t.Fatal("目录同步事务持锁时人工保存必须等待")
		default:
		}
		close(release)
		if err := <-applyErr; err != nil {
			t.Fatalf("应用失败：%v", err)
		}
		select {
		case err := <-manualDone:
			if err != nil {
				t.Fatalf("人工保存失败：%v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("事务提交后人工保存应继续执行")
		}
		cur, _ := env.repo.GetModelConfig(ctx, "existing-b")
		if !strings.Contains(string(cur.BodyJSON), `"事务中人工修改"`) {
			t.Fatalf("最后完成的人工修改不能被同步覆盖：%s", cur.BodyJSON)
		}
	})
}

func TestCatalogSyncCapabilitiesFailClosedAndExactValues(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	unsupported := provider.VideoCatalogModel{
		ID: "Unsupported Param",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{{Name: "meta", Type: "object", Label: "元数据", Open: true}},
		},
	}
	invalidNumber := provider.VideoCatalogModel{
		ID: "Invalid Number",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{{Name: "duration", Type: "number", Label: "时长", Open: true}},
		},
	}
	stringModel := provider.VideoCatalogModel{
		ID: "String Model",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{{Name: "style", Type: "string", Label: "风格", Open: true, Default: "电影感"}},
		},
	}
	discreteTop := provider.VideoCatalogModel{
		ID: "Discrete Top",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Durations: []int{4, 6, 10},
		},
		Defaults: map[string]any{"duration": 6},
	}
	discreteParam := provider.VideoCatalogModel{
		ID: "Discrete Param",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{{
				Name: "duration", Type: "number", Label: "时长", Open: true,
				Min: catalogIntPtr(4), Max: catalogIntPtr(12), Step: catalogIntPtr(4),
				Default: 8, Options: []any{4, 8, 12}, Unit: "秒",
			}},
		},
	}
	sourceVideo := provider.VideoCatalogModel{
		ID: "Source Video",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"edit"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Refs: provider.VideoCatalogRefs{
				Video: provider.VideoCatalogRefSpec{On: false, Max: 0, MaxMB: 50},
			},
		},
	}
	sourceVideoDefaultMB := provider.VideoCatalogModel{
		ID: "Source Video Default MB",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"extend"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Refs: provider.VideoCatalogRefs{},
		},
	}
	mixedUnknownOps := provider.VideoCatalogModel{
		ID: "Mixed Unknown Ops",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v", "future_op"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
		},
	}
	env.provider.Catalog = &provider.VideoCatalog{
		Object: "list", Revision: 3,
		Models: []provider.VideoCatalogModel{
			{ID: "Empty Ops", Capabilities: provider.VideoCatalogCapabilities{}},
			{ID: "Unknown Ops", Capabilities: provider.VideoCatalogCapabilities{Ops: []string{"not_supported"}}},
			mixedUnknownOps, unsupported, invalidNumber, stringModel, discreteTop, discreteParam, sourceVideo, sourceVideoDefaultMB,
		},
	}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Summary.Create != 5 || preview.Summary.Skipped != 5 {
		t.Fatalf("能力转换汇总不对：%+v", preview.Summary)
	}
	byUpstream := map[string]CatalogSyncPreviewModel{}
	for _, m := range preview.Models {
		byUpstream[m.UpstreamModel] = m
	}
	for _, id := range []string{"Empty Ops", "Unknown Ops", "Mixed Unknown Ops", "Unsupported Param", "Invalid Number"} {
		m := byUpstream[id]
		if m.Action != "skipped" || m.Issue == "" || len(m.Draft) != 0 {
			t.Fatalf("%s 必须 fail-closed 跳过并给出 issue：%+v", id, m)
		}
	}
	draftCaps := func(id string) map[string]any {
		t.Helper()
		m := byUpstream[id]
		if m.Action != "create" || len(m.Draft) == 0 {
			t.Fatalf("%s 应创建草稿：%+v", id, m)
		}
		var draft map[string]any
		if err := json.Unmarshal(m.Draft, &draft); err != nil {
			t.Fatal(err)
		}
		return draft["capabilities"].(map[string]any)
	}
	style := draftCaps("String Model")["params"].(map[string]any)["style"].(map[string]any)
	if style["type"] != modelcfg.ParamString || style["default"] != "电影感" {
		t.Fatalf("string 参数映射不对：%v", style)
	}

	assertDiscreteDuration := func(caps map[string]any, wantOptions []float64, wantMin, wantMax, wantStep, wantDefault float64) {
		t.Helper()
		duration := caps["params"].(map[string]any)["duration"].(map[string]any)
		if duration["type"] != modelcfg.ParamNumber {
			t.Fatalf("duration 必须保持 number 类型：%v", duration)
		}
		options, _ := duration["options"].([]any)
		if len(options) != len(wantOptions) {
			t.Fatalf("离散时长选项丢失：%v", duration)
		}
		for i, want := range wantOptions {
			if options[i] != want {
				t.Fatalf("离散时长选项不对：%v", options)
			}
		}
		if duration["min"] != wantMin || duration["max"] != wantMax || duration["step"] != wantStep || duration["default"] != wantDefault {
			t.Fatalf("时长范围 / 默认值不对：%v", duration)
		}
	}
	assertDiscreteDuration(draftCaps("Discrete Top"), []float64{4, 6, 10}, 4, 10, 2, 6)
	assertDiscreteDuration(draftCaps("Discrete Param"), []float64{4, 8, 12}, 4, 12, 4, 8)

	for _, tc := range []struct {
		id    string
		on    bool
		max   float64
		maxMB float64
	}{
		{id: "Source Video", on: false, max: 1, maxMB: 50},
		{id: "Source Video Default MB", on: false, max: 1, maxMB: 100},
	} {
		refs := draftCaps(tc.id)["refs"].(map[string]any)["video"].(map[string]any)
		if refs["on"] != tc.on || refs["max"] != tc.max || refs["max_mb"] != tc.maxMB {
			t.Fatalf("%s 的源视频上限不对：%v", tc.id, refs)
		}
	}
}

func TestCatalogSyncNonVideoSameUpstreamDoesNotBlockOrOverwrite(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	seedNonVideo := func(key, kind, upstream, label string) {
		t.Helper()
		body := map[string]any{
			"key": key, "kind": kind, "label": label,
			"channels": []any{map[string]any{"channel": "main", "upstream_model": upstream}},
		}
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := env.repo.SaveModel(ctx, repository.SaveModelInput{
			Pointer:        repository.ConfigPointer{Target: model.ConfigTargetModel, Key: key, Kind: kind},
			Body:           raw,
			CreatedBy:      1,
			InitialEnabled: false,
			InitialSort:    10,
		}); err != nil {
			t.Fatal(err)
		}
	}
	seedNonVideo("legacy-video", "", "legacy-video", "旧待配置")
	seedNonVideo("image-legacy", "image", "image-legacy", "旧图片")
	env.provider.Catalog = &provider.VideoCatalog{
		Object: "list", Revision: 4,
		Models: []provider.VideoCatalogModel{
			catalogSyncSimpleModel("legacy-video"),
			catalogSyncSimpleModel("image-legacy"),
		},
	}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Summary.Create != 2 || preview.Summary.Skipped != 0 {
		t.Fatalf("非视频条目不应阻断同名上游视频模型创建：%+v", preview.Summary)
	}
	keys := map[string]bool{}
	for _, m := range preview.Models {
		if m.Action != "create" {
			t.Fatalf("应为视频模型创建草稿：%+v", m)
		}
		if m.Key == "legacy-video" || m.Key == "image-legacy" {
			t.Fatalf("新视频模型 key 不能复用非视频条目：%s", m.Key)
		}
		keys[m.UpstreamModel] = true
	}
	if !keys["legacy-video"] || !keys["image-legacy"] {
		t.Fatalf("缺少同名上游视频模型：%+v", preview.Models)
	}
	applied, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
	if err != nil || applied.Created != 2 {
		t.Fatalf("应用失败：%+v %v", applied, err)
	}
	for _, tc := range []struct{ key, kind, label string }{
		{key: "legacy-video", kind: "", label: "旧待配置"},
		{key: "image-legacy", kind: "image", label: "旧图片"},
	} {
		ptr, err := env.repo.GetModelPointer(ctx, tc.key)
		if err != nil || ptr.Kind != tc.kind || ptr.Enabled {
			t.Fatalf("非视频配置指针被改动：%+v %v", ptr, err)
		}
		cur, err := env.repo.GetModelConfig(ctx, tc.key)
		if err != nil {
			t.Fatal(err)
		}
		var body map[string]any
		if err := json.Unmarshal(cur.BodyJSON, &body); err != nil {
			t.Fatal(err)
		}
		if body["kind"] != tc.kind || body["label"] != tc.label {
			t.Fatalf("非视频配置正文被覆盖：%v", body)
		}
	}
	for _, m := range applied.Models {
		if m.Action != "create" || m.Status != "applied" {
			t.Fatalf("新视频模型应创建成功：%+v", m)
		}
		ptr, err := env.repo.GetModelPointer(ctx, m.Key)
		if err != nil || ptr.Kind != "video" || ptr.Enabled {
			t.Fatalf("新视频模型应未启用且 kind=video：%+v %v", ptr, err)
		}
	}
}

func TestCatalogSyncParamKeyOrderDoesNotCauseSpuriousUpdate(t *testing.T) {
	env := newCatalogSyncEnv(t)
	ctx := context.Background()
	// JSONB 读回时 capabilities.params 的键通常是字母序；目录返回 duration/resolution/aspect_ratio 顺序。
	// 两者语义完全相同，预览必须判定 unchanged，不能每次同步都重复 update。
	capsJSON := `{
		"ops":["t2v"],
		"refs":{
			"image":{"on":false,"max":0,"max_mb":0},
			"audio":{"on":false,"max":0,"max_mb":0},
			"video":{"on":false,"max":0,"max_mb":0}
		},
		"prompt":{"max_length":20000},
		"params":{
			"aspect_ratio":{
				"type":"enum","label":"画面比例","open":true,
				"options":["16:9","9:16"],"default":"16:9"
			},
			"duration":{
				"type":"number","label":"时长","open":true,
				"default":5,"min":4,"max":5,"step":1,"unit":"秒"
			},
			"resolution":{
				"type":"enum","label":"清晰度","open":true,
				"options":["720p"],"default":"720p"
			}
		}
	}`
	seedCatalogModel(t, env.repo, "order-video", "Order Video", "Order Video", 100, false,
		capsJSON, "new-api-video", "3.0.0")
	env.provider.Catalog = &provider.VideoCatalog{
		Object:   "list",
		Revision: 11,
		Models: []provider.VideoCatalogModel{{
			ID:          "Order Video",
			DisplayName: "Order Video",
			Capabilities: provider.VideoCatalogCapabilities{
				Ops:    []string{"t2v"},
				Refs:   catalogRefs(0, 0, 0),
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{
					catalogDuration(4, 5, 5),
					catalogOption("720p"),
					{Name: "aspect_ratio", Type: "enum", Label: "画面比例", Open: true,
						Options: []any{"16:9", "9:16"}, Default: "16:9"},
				},
			},
		}},
	}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Summary.Unchanged != 1 || preview.Summary.Update != 0 {
		t.Fatalf("参数键顺序不应造成 update：summary=%+v models=%+v", preview.Summary, preview.Models)
	}
}
