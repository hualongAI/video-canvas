package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"video-canvas/internal/config"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/service"
	"video-canvas/internal/service/aiconfigfake"
)

// userGatewaySeedProtocolVersion 写入动态协议白名单测试所需的最小、合法插件版本。
func userGatewaySeedProtocolVersion(t *testing.T, repo *aiconfigfake.MemRepo, plugin, version, kind string) {
	t.Helper()
	for _, existing := range repo.Versions {
		if existing.PluginKey == plugin && existing.Version == version {
			return
		}
	}
	mode := "sync"
	if kind == modelcfg.KindVideo {
		mode = "async"
	}
	channelSettings := ""
	switch plugin {
	case "openai":
		channelSettings = `,"channelSettings":{"api":{"type":"enum","label":"接口","options":["responses","chat_completions"],"default":"responses"}}`
	case "new-api-video":
		channelSettings = `,"channelSettings":{"as":{"type":"enum","label":"素材传输","options":["url","dataUrl","base64"],"required":true,"default":"url"}}`
	case "openai-image":
		channelSettings = `,"channelSettings":{"pathPrefix":{"type":"string","label":"路径前缀","default":"/v1"}}`
	}
	meta := json.RawMessage(fmt.Sprintf(
		`{"apiVersion":1,"key":%q,"name":"测试协议","version":%q,"auth":{"type":"bearer"},"endpoints":{%q:{"mode":%q}}%s}`,
		plugin, version, kind, mode, channelSettings))
	adminSeedVersion(t, repo, meta, "builtin", true)
}

// userGatewaySeedProtocolModel 写入一个绑定指定协议版本的已登记模型，用于验证既有配置优先。
func userGatewaySeedProtocolModel(t *testing.T, svc *service.AIConfigService, repo *aiconfigfake.MemRepo,
	modelKey, channel, plugin, version, kind, upstream string) {
	t.Helper()
	userGatewaySeedProtocolVersion(t, repo, plugin, version, kind)
	caps := `{"ops":["t2i"],"prompt":{"max_length":2000}}`
	if kind == modelcfg.KindVideo {
		caps = `{"ops":["t2v"],"prompt":{"max_length":2000}}`
	}
	body := json.RawMessage(fmt.Sprintf(
		`{"key":%q,"kind":%q,"label":"%s","enabled":true,"sort":10,`+
			`"channels":[{"channel":%q,"upstream_model":%q,"protocol":{"plugin":%q,"version":%q,"settings":{}}}],`+
			`"capabilities":%s,"pricing":{"billing":"per_call","unit":5}}`,
		modelKey, kind, modelKey, channel, upstream, plugin, version, caps))
	aicEnableBody(t, svc, body)
}

// userGatewayModelsRegistry 是模型目录与冻结快照的内存替身。
type userGatewayModelsRegistry struct {
	models     []provider.ModelInfo
	snapshots  map[string]*provider.Snapshot
	listCalls  atomic.Int32
	kind       string
	lastLookup []string
}

type userGatewayReadinessRegistry struct {
	*userGatewayModelsRegistry
	ready  bool
	err    error
	checks atomic.Int32
}

func (r *userGatewayReadinessRegistry) DynamicProtocolReady(context.Context, string) (bool, error) {
	r.checks.Add(1)
	return r.ready, r.err
}

func (r *userGatewayModelsRegistry) ListModels(_ context.Context, kind string) ([]provider.ModelInfo, error) {
	r.listCalls.Add(1)
	r.kind = kind
	return r.models, nil
}

func (r *userGatewayModelsRegistry) Snapshot(_ context.Context, key string) (*provider.Snapshot, error) {
	r.lastLookup = append(r.lastLookup, key)
	snap := r.snapshots[key]
	if snap == nil {
		return nil, provider.ErrModelUnavailable
	}
	return snap, nil
}

type userModelsCall struct {
	path string
	auth string
}

type userModelsSecrets map[string]string

func (s userModelsSecrets) Get(_ context.Context, name string) (string, error) {
	if key := s[name]; key != "" {
		return key, nil
	}
	return "", errors.New("secret missing")
}

// userModelsServer 是只承接固定网关 /v1/models 的本地替身。
func userModelsServer(t *testing.T, status int, body string, calls chan<- userModelsCall) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls <- userModelsCall{path: r.URL.Path, auth: r.Header.Get("Authorization")}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func userModelsSnapshot(upstream string) *provider.Snapshot {
	return &provider.Snapshot{
		Model: provider.ModelSnapshot{
			Key:           "local-key",
			Kind:          "image",
			UpstreamModel: upstream,
			Pricing:       modelcfg.Pricing{Billing: "per_call", Unit: 1},
		},
	}
}

func userModelsCatalog() ([]provider.ModelInfo, map[string]*provider.Snapshot) {
	models := []provider.ModelInfo{
		{Key: "local-a", Kind: "image", Label: "A"},
		{Key: "local-b", Kind: "image", Label: "B"},
		{Key: "local-not-allowed", Kind: "image", Label: "不应出现"},
	}
	return models, map[string]*provider.Snapshot{
		"local-a":           userModelsSnapshot("upstream-a"),
		"local-b":           userModelsSnapshot("upstream-b"),
		"local-not-allowed": userModelsSnapshot("upstream-c"),
	}
}

func TestUserGatewayListModelsForUserIntersectsSnapshotUpstreamIDs(t *testing.T) {
	calls := make(chan userModelsCall, 1)
	srv := userModelsServer(t, http.StatusOK, `{"object":"list","data":[{"id":"upstream-a"},{"id":"upstream-b"}]}`, calls)
	secrets := userModelsSecrets{"user-gwkey:7": "user-secret"}
	gateway := service.NewUserGatewayService(&config.Gateway{
		BaseURL: srv.URL, UserKeyEnabled: true,
	}, secrets, nil)
	models, snapshots := userModelsCatalog()
	// 本地 model.Key 故意与获准的上游 ID 完全不同，确认实现不会错按 key 求交。
	models[0].Key = "canvas-a"
	snapshots["canvas-a"] = snapshots["local-a"]
	delete(snapshots, "local-a")
	models[0].Key = "canvas-a"
	registry := &userGatewayModelsRegistry{models: models, snapshots: snapshots}

	got, err := gateway.ListModelsForUser(context.Background(), 7, "image", registry)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].Key != "canvas-a" || got[1].Key != "local-b" {
		t.Fatalf("应按快照的上游模型 ID 过滤并保持目录顺序，实际：%+v", got)
	}
	if registry.kind != "image" || registry.listCalls.Load() != 1 {
		t.Fatalf("应只查询一次 image 目录：kind=%q calls=%d", registry.kind, registry.listCalls.Load())
	}
	call := <-calls
	if call.path != "/v1/models" || call.auth != "Bearer user-secret" {
		t.Fatalf("用户 Key 查询路径或鉴权不对：%+v", call)
	}
}

func TestUserGatewayListModelsForUserShowsGatewayModelIDForEveryKind(t *testing.T) {
	for _, kind := range []string{"image", "video", "text", "agent"} {
		t.Run(kind, func(t *testing.T) {
			calls := make(chan userModelsCall, 1)
			srv := userModelsServer(t, http.StatusOK, `{"data":[{"id":"gpt-image-2.5-free"}]}`, calls)
			gateway := service.NewUserGatewayService(&config.Gateway{
				BaseURL: srv.URL, UserKeyEnabled: true,
			}, userModelsSecrets{"user-gwkey:7": "user-secret"}, nil)
			registry := &userGatewayModelsRegistry{
				models: []provider.ModelInfo{{
					Key: "old-canvas-key", Kind: kind, Label: "旧简称",
					Hint: "模型（旧简称），费用从华龙账户扣除。",
				}},
				snapshots: map[string]*provider.Snapshot{"old-canvas-key": userModelsSnapshot("gpt-image-2.5-free")},
			}
			got, err := gateway.ListModelsForUser(context.Background(), 7, kind, registry)
			if err != nil {
				t.Fatal(err)
			}
			if len(got) != 1 || got[0].Key != "old-canvas-key" || got[0].Label != "gpt-image-2.5-free" {
				t.Fatalf("应展示华龙模型 ID 并保留内部任务标识：%+v", got)
			}
			if strings.Contains(got[0].Hint, "旧简称") {
				t.Fatalf("描述不能保留误导性的旧名称：%q", got[0].Hint)
			}
			if registry.models[0].Label != "旧简称" {
				t.Fatal("返回用户视图不能修改共享目录")
			}
			<-calls
		})
	}
}

func TestUserGatewayListModelsForUserSwitchingKeyChangesDisplayedIDs(t *testing.T) {
	repo, secrets := newCredentialMemoryRepo(), credentialSecrets{}
	credentials := service.NewHualongCredentialService(repo, secrets, secrets)
	first, err := credentials.StoreSSO(context.Background(), 7, service.HualongSSOKey{
		Key: "first-secret", ExternalID: "first", Usages: []string{"image"}, DefaultUsage: "image",
	})
	if err != nil {
		t.Fatal(err)
	}
	second, err := credentials.StoreSSO(context.Background(), 7, service.HualongSSOKey{
		Key: "second-secret", ExternalID: "second", Usages: []string{"image"}, DefaultUsage: "image",
	})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Header.Get("Authorization") {
		case "Bearer first-secret":
			_, _ = w.Write([]byte(`{"data":[{"id":"model-a-official"}]}`))
		case "Bearer second-secret":
			_, _ = w.Write([]byte(`{"data":[{"id":"model-b-free"}]}`))
		default:
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		}
	}))
	t.Cleanup(srv.Close)
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL, UserKeyEnabled: true}, secrets, secrets)
	gateway.SetCredentialService(credentials)
	registry := &userGatewayModelsRegistry{
		models: []provider.ModelInfo{
			{Key: "canvas-a", Kind: "image", Label: "旧名 A"},
			{Key: "canvas-b", Kind: "image", Label: "旧名 B"},
		},
		snapshots: map[string]*provider.Snapshot{
			"canvas-a": userModelsSnapshot("model-a-official"),
			"canvas-b": userModelsSnapshot("model-b-free"),
		},
	}
	for _, tc := range []struct{ credentialID, wantKey, wantLabel string }{
		{first.ID, "canvas-a", "model-a-official"},
		{second.ID, "canvas-b", "model-b-free"},
	} {
		got, err := gateway.ListModelsForUser(context.Background(), 7, "image", registry, tc.credentialID)
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 1 || got[0].Key != tc.wantKey || got[0].Label != tc.wantLabel {
			t.Fatalf("切换 Key 后模型列表应来自对应 Key：%+v", got)
		}
	}
}

func TestUserGatewayListModelsForUserAddsUnregisteredModelsWithConservativeCatalog(t *testing.T) {
	const unknown = "a/new-model-id-that-is-deliberately-longer-than-the-public-canvas-key-0123456789"
	calls := make(chan userModelsCall, 1)
	srv := userModelsServer(t, http.StatusOK,
		`{"data":[{"id":"registered-image"},{"id":"`+unknown+`"},{"id":"`+unknown+`"}]}`, calls)
	gateway := service.NewUserGatewayService(&config.Gateway{
		BaseURL: srv.URL, UserKeyEnabled: true,
	}, userModelsSecrets{"user-gwkey:7": "user-secret"}, nil)
	registry := &userGatewayModelsRegistry{
		models: []provider.ModelInfo{{
			Key: "fixed-image", Kind: "image", Label: "旧标签",
		}},
		snapshots: map[string]*provider.Snapshot{
			"fixed-image": userModelsSnapshot("registered-image"),
		},
	}

	got, err := gateway.ListModelsForUser(context.Background(), 7, "image", registry)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("固定模型和去重后的动态模型都应返回：%+v", got)
	}
	if got[0].Key != "fixed-image" || got[0].Label != "registered-image" {
		t.Fatalf("已登记模型行为必须保留：%+v", got[0])
	}
	dynamic := got[1]
	if dynamic.Kind != "image" || dynamic.Label != unknown {
		t.Fatalf("未知模型应解释为当前用途并显示真实 ID：%+v", dynamic)
	}
	if kind, ok := service.UserGatewayDynamicModelKind(dynamic.Key); !ok || kind != "image" {
		t.Fatalf("动态 key 必须可离线解析 kind：key=%q kind=%q ok=%v", dynamic.Key, kind, ok)
	}
	if len(dynamic.Key) > 128 || strings.Contains(dynamic.Key, unknown) {
		t.Fatalf("公开动态 key 必须短且不能嵌入长模型 ID：len=%d key=%q", len(dynamic.Key), dynamic.Key)
	}
	if !dynamic.Pricing.ExternalBilling || dynamic.Pricing.Billing != modelcfg.BillingPerCall || dynamic.Pricing.Unit != 0 {
		t.Fatalf("未知模型必须声明外部计费且不提供内部占位价：%+v", dynamic.Pricing)
	}
	caps := dynamic.Capabilities
	if len(caps.Ops) != 1 || caps.Ops[0] != modelcfg.OpT2I || caps.Refs.Image.On || caps.Refs.Video.On || caps.Refs.Audio.On || len(caps.Params) != 0 {
		t.Fatalf("未知模型不得宣称参考素材或高级参数兼容：%+v", caps)
	}
	if !strings.Contains(dynamic.Hint, "参数能力与协议兼容性以模型实际支持为准") {
		t.Fatalf("提示必须说明兼容性以模型实际支持为准：%q", dynamic.Hint)
	}
	call := <-calls
	if call.path != "/v1/models" || call.auth != "Bearer user-secret" {
		t.Fatalf("动态目录必须来自当前用途 Key：%+v", call)
	}
}

func TestUserGatewayListModelsForUserChecksDynamicProtocolOncePerKind(t *testing.T) {
	for _, tt := range []struct {
		name  string
		ready bool
		want  int
	}{
		{name: "协议就绪", ready: true, want: 3},
		{name: "协议未就绪", ready: false, want: 0},
	} {
		t.Run(tt.name, func(t *testing.T) {
			calls := make(chan userModelsCall, 1)
			srv := userModelsServer(t, http.StatusOK,
				`{"data":[{"id":"dynamic-a"},{"id":"dynamic-b"},{"id":"dynamic-c"}]}`, calls)
			base := &userGatewayModelsRegistry{}
			registry := &userGatewayReadinessRegistry{userGatewayModelsRegistry: base, ready: tt.ready}
			gateway := service.NewUserGatewayService(&config.Gateway{
				BaseURL: srv.URL, UserKeyEnabled: true,
			}, userModelsSecrets{"user-gwkey:7": "user-secret"}, nil)

			got, err := gateway.ListModelsForUser(context.Background(), 7, "image", registry)
			if err != nil {
				t.Fatal(err)
			}
			if len(got) != tt.want || registry.checks.Load() != 1 {
				t.Fatalf("动态协议检查应按 kind 执行一次：models=%d checks=%d want=%d", len(got), registry.checks.Load(), tt.want)
			}
			<-calls
		})
	}
}

func TestUserGatewayListModelsForUserDoesNotDynamicFallbackForDisabledUpstream(t *testing.T) {
	cfgSvc, repo, _ := aicNewSvc()
	aicSeedChannel(t, cfgSvc, repo, "hualong-gateway", true)
	aicEnableModel(t, cfgSvc, "disabled-video", "hualong-gateway")
	if err := cfgSvc.SetModelEnabled(context.Background(), "disabled-video", false, 1); err != nil {
		t.Fatal(err)
	}

	calls := make(chan userModelsCall, 1)
	srv := userModelsServer(t, http.StatusOK, `{"data":[{"id":"kling-v2"}]}`, calls)
	gateway := service.NewUserGatewayService(&config.Gateway{
		BaseURL: srv.URL, UserKeyEnabled: true,
	}, userModelsSecrets{"user-gwkey:7": "user-secret"}, nil)
	got, err := gateway.ListModelsForUser(context.Background(), 7, "video", cfgSvc)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 0 {
		t.Fatalf("停用模型同 ID 不得借动态目录重新出现：%+v", got)
	}
	<-calls
}

func TestUserGatewayDynamicModelKeyIsStableShortAndKindBound(t *testing.T) {
	longID := strings.Repeat("very-long-upstream-model-id/", 20)
	imageKey, err := service.UserGatewayDynamicModelKey("image", longID)
	if err != nil {
		t.Fatal(err)
	}
	sameImageKey, err := service.UserGatewayDynamicModelKey("image", longID)
	if err != nil {
		t.Fatal(err)
	}
	videoKey, err := service.UserGatewayDynamicModelKey("video", longID)
	if err != nil {
		t.Fatal(err)
	}
	if imageKey != sameImageKey || imageKey == videoKey {
		t.Fatalf("动态 key 必须对 kind+ID 稳定且绑定 kind：image=%q same=%q video=%q", imageKey, sameImageKey, videoKey)
	}
	if len(imageKey) > 128 || strings.Contains(imageKey, "very-long-upstream") {
		t.Fatalf("动态 key 必须是短摘要：len=%d key=%q", len(imageKey), imageKey)
	}
	if kind, ok := service.UserGatewayDynamicModelKind(imageKey); !ok || kind != "image" {
		t.Fatalf("应只解析 key 得到 kind：kind=%q ok=%v", kind, ok)
	}
	for _, invalid := range []string{"", "dyn1:image:not-hex", "dyn1:unknown:0123456789abcdef0123456789abcdef", "dyn2:image:0123456789abcdef0123456789abcdef"} {
		if kind, ok := service.UserGatewayDynamicModelKind(invalid); ok || kind != "" {
			t.Fatalf("非法动态 key 不能被解析：key=%q kind=%q", invalid, kind)
		}
	}
}

func TestUserGatewayResolveModelSnapshotFallsBackToFrozenDynamicKey(t *testing.T) {
	const upstream = "motion-model-2026-11-30-with-a-long-production-id"
	calls := make(chan userModelsCall, 3)
	srv := userModelsServer(t, http.StatusOK, `{"data":[{"id":"`+upstream+`"},{"id":"kling-v2"}]}`, calls)

	cfgSvc, repo, _ := aicNewSvc()
	aicSeedChannel(t, cfgSvc, repo, "hualong-gateway", true)
	userGatewaySeedProtocolModel(t, cfgSvc, repo, "fixed-video-template", "hualong-gateway",
		"new-api-video", "2.2.0", modelcfg.KindVideo, "kling-v2")

	credentialRepo, secrets := newCredentialMemoryRepo(), credentialSecrets{}
	credentials := service.NewHualongCredentialService(credentialRepo, secrets, secrets)
	credential, err := credentials.StoreSSO(context.Background(), 7, service.HualongSSOKey{
		Key: "frozen-user-secret", ExternalID: "video-main", Usages: []string{"video"}, DefaultUsage: "video",
	})
	if err != nil {
		t.Fatal(err)
	}
	gateway := service.NewUserGatewayService(&config.Gateway{
		BaseURL: srv.URL, UserKeyEnabled: true,
	}, secrets, secrets)
	gateway.SetCredentialService(credentials)

	publicKey, err := service.UserGatewayDynamicModelKey("video", upstream)
	if err != nil {
		t.Fatal(err)
	}
	snap, err := gateway.ResolveModelSnapshot(context.Background(), 7, publicKey, credential.ID, cfgSvc)
	if err != nil {
		t.Fatal(err)
	}
	if snap.Model.Key != publicKey || snap.Model.Kind != "video" || snap.Model.UpstreamModel != upstream {
		t.Fatalf("动态快照必须使用短 key 和反查出的真实 ID：%+v", snap.Model)
	}
	if snap.UserID != 7 || snap.UserSecretName == "" {
		t.Fatalf("动态快照必须冻结用户和凭据版本：user=%d secret_name=%q", snap.UserID, snap.UserSecretName)
	}
	if snap.Channel.Key != "hualong-gateway" || snap.Plugin.Version == "" {
		t.Fatalf("动态运行时必须克隆固定渠道的线上插件模板：channel=%+v plugin=%+v", snap.Channel, snap.Plugin)
	}
	version, err := repo.FindVersion(context.Background(), snap.Plugin.Key, snap.Plugin.Version)
	if err != nil {
		t.Fatal(err)
	}
	if snap.Channel.PluginVersionID != version.ID || snap.Plugin.SHA256 != version.SHA256 {
		t.Fatalf("插件版本必须来自当前 Registry：snapshot=%+v db=%+v", snap.Plugin, version)
	}
	if len(snap.Model.Capabilities.Ops) != 1 || snap.Model.Capabilities.Ops[0] != modelcfg.OpT2V ||
		snap.Model.Capabilities.Refs.Image.On || snap.Model.Capabilities.Refs.Video.On {
		t.Fatalf("动态视频模型只能声明保守的纯文生视频能力：%+v", snap.Model.Capabilities)
	}

	// 反查后执行服务仍要用同一冻结 Key 做最终权限校验；服务端总共应收到反查和校验两次请求。
	if err := gateway.ValidateUserModel(context.Background(), 7, snap); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		call := <-calls
		if call.path != "/v1/models" || call.auth != "Bearer frozen-user-secret" {
			t.Fatalf("反查和最终授权都必须使用同一冻结 Key：%+v", call)
		}
	}

	// 客户端若持有同 upstream 的动态短 key，执行侧也必须回到现有可用模板并保留其 capabilities。
	existingKey, err := service.UserGatewayDynamicModelKey("video", "kling-v2")
	if err != nil {
		t.Fatal(err)
	}
	existing, err := gateway.ResolveModelSnapshot(context.Background(), 7, existingKey, credential.ID, cfgSvc)
	if err != nil {
		t.Fatal(err)
	}
	if existing.Model.Key != "fixed-video-template" || existing.Model.UpstreamModel != "kling-v2" ||
		existing.Model.Capabilities.Prompt.MaxLength != 2000 || existing.UserSecretName == "" {
		t.Fatalf("已配置 upstream 应保留固定 key、capabilities 和本次冻结凭据：%+v user=%d secret=%q",
			existing.Model, existing.UserID, existing.UserSecretName)
	}
	call := <-calls
	if call.auth != "Bearer frozen-user-secret" {
		t.Fatalf("已有配置反查也必须使用冻结 Key：%+v", call)
	}
}

func TestUserGatewayResolveModelSnapshotKeepsRegisteredPathAndRejectsUnrecoverableNames(t *testing.T) {
	registry := &userGatewayModelsRegistry{
		models: []provider.ModelInfo{{Key: "fixed-video", Kind: "video", Label: "固定视频"}},
		snapshots: map[string]*provider.Snapshot{
			"fixed-video": userModelsSnapshot("upstream-video"),
		},
	}
	gateway := service.NewUserGatewayService(&config.Gateway{
		BaseURL: "https://gateway.invalid", UserKeyEnabled: true,
	}, userModelsSecrets{"user-gwkey:7": "user-secret"}, nil)
	snap, err := gateway.ResolveModelSnapshot(context.Background(), 7, "fixed-video", "", registry)
	if err != nil {
		t.Fatal(err)
	}
	if snap.UserID != 0 || snap.UserSecretName != "" {
		t.Fatalf("已登记模型必须沿用原 Snapshot 路径且不偷偷冻结动态凭据：%+v", snap)
	}

	if _, err := gateway.ResolveModelSnapshot(context.Background(), 7, "not-a-dynamic-model", "", registry); !errors.Is(err, provider.ErrModelUnavailable) {
		t.Fatalf("无法离线解析的未登记模型必须失败关闭：%v", err)
	}
}

func TestAIConfigServiceDynamicSnapshotUsesFixedChannelAndReviewedProtocols(t *testing.T) {
	tests := []struct {
		kind            string
		plugin          string
		version         string
		wantAPIFormat   string
		wantPathPrefix  string
		wantCapability  string
		wantExternal    bool
		wantPluginEmpty bool
	}{
		{kind: modelcfg.KindImage, plugin: "openai-image", version: "1.4.0", wantCapability: modelcfg.OpT2I, wantExternal: true},
		{kind: modelcfg.KindVideo, plugin: "new-api-video", version: "2.2.0", wantCapability: modelcfg.OpT2V, wantExternal: true},
		{kind: modelcfg.KindText, plugin: "openai", version: "1.2.1", wantExternal: true},
		{kind: modelcfg.KindAgent, wantAPIFormat: modelcfg.APIFormatOpenAI, wantPathPrefix: "/v1", wantPluginEmpty: true, wantExternal: true},
	}
	for _, tt := range tests {
		t.Run(tt.kind, func(t *testing.T) {
			ctx := context.Background()
			cfgSvc, repo, _ := aicNewSvc()
			aicSeedChannel(t, cfgSvc, repo, "hualong-gateway", true)
			if tt.plugin != "" {
				userGatewaySeedProtocolVersion(t, repo, tt.plugin, tt.version, tt.kind)
			}
			if err := cfgSvc.RefreshRegistry(ctx); err != nil {
				t.Fatal(err)
			}

			upstream := "dynamic-" + tt.kind
			snap, err := cfgSvc.DynamicSnapshot(ctx, tt.kind, upstream)
			if err != nil {
				t.Fatalf("固定渠道 + 已审查协议应可在 0 个同 kind 模板时构造快照：%v", err)
			}
			if snap.Channel.Key != "hualong-gateway" || snap.Model.Kind != tt.kind ||
				snap.Model.UpstreamModel != upstream || snap.Model.Key == upstream {
				t.Fatalf("动态快照字段不正确：%+v", snap)
			}
			if snap.Plugin.Key != tt.plugin || snap.Plugin.Version != tt.version {
				t.Fatalf("必须使用固定协议版本，不能取最新：%+v", snap.Plugin)
			}
			if tt.wantPluginEmpty && (snap.Plugin.Key != "" || snap.Plugin.Version != "") {
				t.Fatalf("Agent 不应装配插件：%+v", snap.Plugin)
			}
			if snap.Model.APIFormat != tt.wantAPIFormat || snap.Model.PathPrefix != tt.wantPathPrefix {
				t.Fatalf("Agent 必须走 OpenAI /v1：format=%q path=%q", snap.Model.APIFormat, snap.Model.PathPrefix)
			}
			if tt.wantCapability != "" && (len(snap.Model.Capabilities.Ops) != 1 ||
				snap.Model.Capabilities.Ops[0] != tt.wantCapability) {
				t.Fatalf("动态模型能力必须保守：%+v", snap.Model.Capabilities)
			}
			if snap.Model.Pricing.ExternalBilling != tt.wantExternal {
				t.Fatalf("非 Agent 动态模型应外部计费：%+v", snap.Model.Pricing)
			}
			if tt.kind == modelcfg.KindText && snap.Channel.Settings["api"] != "chat_completions" {
				t.Fatalf("动态文本必须显式走 Chat Completions：%+v", snap.Channel.Settings)
			}
		})
	}

	if _, err := service.UserGatewayDynamicModelKey(modelcfg.KindAudio, "audio-model"); err == nil {
		t.Fatal("动态目录不支持没有受审查协议的 audio")
	}
}

func TestAIConfigServiceDynamicProtocolReadyRequiresFixedChannelPluginAndExactVersion(t *testing.T) {
	ctx := context.Background()
	cfgSvc, repo, _ := aicNewSvc()
	if ready, err := cfgSvc.DynamicProtocolReady(ctx, modelcfg.KindVideo); err != nil || ready {
		t.Fatalf("没有固定渠道时必须未就绪：ready=%v err=%v", ready, err)
	}

	aicSeedChannel(t, cfgSvc, repo, "hualong-gateway", true)
	userGatewaySeedProtocolVersion(t, repo, "new-api-video", "2.2.0", modelcfg.KindVideo)
	if ready, err := cfgSvc.DynamicProtocolReady(ctx, modelcfg.KindVideo); err != nil || !ready {
		t.Fatalf("固定渠道和精确版本存在时应就绪：ready=%v err=%v", ready, err)
	}

	if err := repo.SetPluginEnabled(ctx, "new-api-video", false); err != nil {
		t.Fatal(err)
	}
	if ready, err := cfgSvc.DynamicProtocolReady(ctx, modelcfg.KindVideo); err != nil || ready {
		t.Fatalf("插件停用时必须未就绪：ready=%v err=%v", ready, err)
	}

	if err := repo.SetPluginEnabled(ctx, "new-api-video", true); err != nil {
		t.Fatal(err)
	}
	for id, version := range repo.Versions {
		if version.PluginKey == "new-api-video" && version.Version == "2.2.0" {
			delete(repo.Versions, id)
			break
		}
	}
	if ready, err := cfgSvc.DynamicProtocolReady(ctx, modelcfg.KindVideo); err != nil || ready {
		t.Fatalf("精确版本缺失时必须未就绪：ready=%v err=%v", ready, err)
	}

	userGatewaySeedProtocolVersion(t, repo, "new-api-video", "2.2.0", modelcfg.KindVideo)
	repo.Channels["hualong-gateway"].Enabled = false
	if ready, err := cfgSvc.DynamicProtocolReady(ctx, modelcfg.KindVideo); err != nil || ready {
		t.Fatalf("渠道停用时必须未就绪：ready=%v err=%v", ready, err)
	}
}

func TestAIConfigServiceDynamicSnapshotDoesNotUseLatestOrBypassExistingUpstream(t *testing.T) {
	ctx := context.Background()
	cfgSvc, repo, _ := aicNewSvc()
	aicSeedChannel(t, cfgSvc, repo, "hualong-gateway", true)

	// 只有一个更新的、未审查的版本：不能自动取最新
	userGatewaySeedProtocolVersion(t, repo, "new-api-video", "9.0.0", modelcfg.KindVideo)
	if err := cfgSvc.RefreshRegistry(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := cfgSvc.DynamicSnapshot(ctx, modelcfg.KindVideo, "dynamic-video"); !errors.Is(err, provider.ErrModelUnavailable) {
		t.Fatalf("只有未审查的新版本时必须失败，不能自动取最新：%v", err)
	}

	userGatewaySeedProtocolVersion(t, repo, "new-api-video", "2.2.0", modelcfg.KindVideo)
	userGatewaySeedProtocolModel(t, cfgSvc, repo, "fixed-template", "hualong-gateway",
		"new-api-video", "2.2.0", modelcfg.KindVideo, "kling-v2")
	snap, err := cfgSvc.DynamicSnapshot(ctx, modelcfg.KindVideo, "dynamic-video")
	if err != nil {
		t.Fatal(err)
	}
	if snap.Plugin.Key != "new-api-video" || snap.Plugin.Version != "2.2.0" {
		t.Fatalf("动态构造必须固定审查版本：%+v", snap.Plugin)
	}

	existing, err := cfgSvc.DynamicSnapshot(ctx, modelcfg.KindVideo, "kling-v2")
	if err != nil {
		t.Fatal(err)
	}
	if existing.Model.Key != "fixed-template" || existing.Model.Capabilities.Prompt.MaxLength != 2000 ||
		existing.Model.Pricing.Unit != 5 {
		t.Fatalf("已有同 upstream 配置必须保留固定 key、capabilities 和定价：%+v", existing.Model)
	}
	if err := cfgSvc.SetModelEnabled(ctx, "fixed-template", false, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := cfgSvc.DynamicSnapshot(ctx, modelcfg.KindVideo, "kling-v2"); !errors.Is(err, provider.ErrModelUnavailable) {
		t.Fatalf("已有 upstream 被停用后不得改用默认协议绕过：%v", err)
	}
	if _, err := cfgSvc.DynamicSnapshot(ctx, "unknown", "dynamic-video"); !errors.Is(err, provider.ErrModelUnavailable) {
		t.Fatalf("未知 kind 必须拒绝：%v", err)
	}
}

func TestUserGatewayListModelsForUserRejectsInvalidOrUnavailableKey(t *testing.T) {
	tests := []struct {
		name    string
		status  int
		body    string
		wantErr int
	}{
		{name: "Key 失效", status: http.StatusUnauthorized, body: `{"error":{"message":"invalid key"}}`, wantErr: errcode.ErrUserGatewayKeyInvalid.Code},
		{name: "上游失败", status: http.StatusBadGateway, body: `{"error":{"message":"bad gateway"}}`, wantErr: errcode.ErrChannelPullFailed.Code},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			calls := make(chan userModelsCall, 1)
			srv := userModelsServer(t, tt.status, tt.body, calls)
			gateway := service.NewUserGatewayService(&config.Gateway{
				BaseURL: srv.URL, UserKeyEnabled: true,
			}, userModelsSecrets{"user-gwkey:7": "secret-that-must-not-leak"}, nil)
			models, snapshots := userModelsCatalog()
			registry := &userGatewayModelsRegistry{models: models, snapshots: snapshots}

			got, err := gateway.ListModelsForUser(context.Background(), 7, "image", registry)
			if len(got) != 0 || err == nil || codeOf(err) != tt.wantErr {
				t.Fatalf("Key 查询失败必须拒绝且不能回落目录：models=%+v err=%v", got, err)
			}
			if strings.Contains(err.Error(), "secret-that-must-not-leak") {
				t.Fatalf("错误信息泄露了 Key：%v", err)
			}
		})
	}
}

func TestUserGatewayListModelsForUserRequiresBoundKey(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)
	gateway := service.NewUserGatewayService(&config.Gateway{
		BaseURL: srv.URL, UserKeyEnabled: true,
	}, userModelsSecrets{}, nil)
	models, snapshots := userModelsCatalog()
	registry := &userGatewayModelsRegistry{models: models, snapshots: snapshots}

	got, err := gateway.ListModelsForUser(context.Background(), 7, "image", registry)
	if len(got) != 0 || err == nil || !errors.Is(err, service.ErrUserGatewayKeyMissing) {
		t.Fatalf("未绑定 Key 必须明确拒绝且不能回落全部模型：models=%+v err=%v", got, err)
	}
	if calls.Load() != 0 {
		t.Fatal("没有用户 Key 时不应请求主站")
	}
}

func TestUserGatewayListModelsForUserUsesExplicitCredentialWithoutDefaultFallback(t *testing.T) {
	repo, secrets := newCredentialMemoryRepo(), credentialSecrets{}
	credentials := service.NewHualongCredentialService(repo, secrets, secrets)
	image, err := credentials.StoreSSO(context.Background(), 7, service.HualongSSOKey{
		Key: "image-secret", ExternalID: "main-image", Usages: []string{"image"}, DefaultUsage: "image",
	})
	if err != nil {
		t.Fatal(err)
	}
	text, err := credentials.StoreSSO(context.Background(), 7, service.HualongSSOKey{
		Key: "text-secret", ExternalID: "main-text", Usages: []string{"text"}, DefaultUsage: "text",
	})
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := credentials.StoreSSO(context.Background(), 8, service.HualongSSOKey{
		Key: "foreign-secret", ExternalID: "foreign-image", Usages: []string{"image"}, DefaultUsage: "image",
	})
	if err != nil {
		t.Fatal(err)
	}

	calls := make(chan userModelsCall, 2)
	srv := userModelsServer(t, http.StatusOK, `{"object":"list","data":[{"id":"upstream-a"}]}`, calls)
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL, UserKeyEnabled: true}, secrets, secrets)
	gateway.SetCredentialService(credentials)
	models, snapshots := userModelsCatalog()
	registry := &userGatewayModelsRegistry{models: models, snapshots: snapshots}

	if _, err := gateway.ListModelsForUser(context.Background(), 7, "image", registry); err != nil {
		t.Fatal(err)
	}
	if call := <-calls; call.auth != "Bearer image-secret" {
		t.Fatalf("无 ID 时应使用 image 默认 Key: %+v", call)
	}
	if _, err := gateway.ListModelsForUser(context.Background(), 7, "image", registry, image.ID); err != nil {
		t.Fatal(err)
	}
	if call := <-calls; call.auth != "Bearer image-secret" {
		t.Fatalf("显式 ID 应查询同一凭据: %+v", call)
	}

	for _, test := range []struct {
		name string
		id   string
		want int
	}{
		{name: "跨用户", id: foreign.ID, want: errcode.ErrHualongCredentialNotFound.Code},
		{name: "用途不匹配", id: text.ID, want: errcode.ErrHualongCredentialUnavailable.Code},
		{name: "不存在", id: "hcred-missing", want: errcode.ErrHualongCredentialNotFound.Code},
		{name: "空白 ID", id: "   ", want: errcode.ErrInvalidParams.Code},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, err := gateway.ListModelsForUser(context.Background(), 7, "image", registry, test.id)
			if len(got) != 0 || codeOf(err) != test.want {
				t.Fatalf("显式无效 ID 必须失败关闭且不能退默认: models=%+v err=%v", got, err)
			}
		})
	}
	select {
	case call := <-calls:
		t.Fatalf("无效显式 ID 不应发起主站模型请求: %+v", call)
	default:
	}
}

func TestUserGatewayValidateUserModelUsesFrozenKey(t *testing.T) {
	tests := []struct {
		name       string
		secretName string
		wantAuth   string
	}{
		{name: "当前 Key", wantAuth: "Bearer current-secret"},
		{name: "冻结版本 Key", secretName: "versioned", wantAuth: "Bearer frozen-secret"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			calls := make(chan userModelsCall, 1)
			srv := userModelsServer(t, http.StatusOK, `{"object":"list","data":[{"id":"gpt-image-2"}]}`, calls)
			secrets := userModelsSecrets{
				"user-gwkey:7": "current-secret",
			}
			name := tt.secretName
			if name == "versioned" {
				name = provider.UserGatewayVersionedSecretName(7, "frozen-secret")
				secrets[name] = "frozen-secret"
			}
			gateway := service.NewUserGatewayService(&config.Gateway{
				BaseURL: srv.URL, UserKeyEnabled: true,
			}, secrets, nil)
			snap := userModelsSnapshot("gpt-image-2")
			snap.UserID = 7
			snap.UserSecretName = name

			if err := gateway.ValidateUserModel(context.Background(), 7, snap); err != nil {
				t.Fatal(err)
			}
			call := <-calls
			if call.auth != tt.wantAuth {
				t.Fatalf("任务校验必须使用冻结的同一 Key：auth=%q want=%q", call.auth, tt.wantAuth)
			}
		})
	}
}

func TestUserGatewayValidateUserModelRejectsModelOutsideKeyCatalog(t *testing.T) {
	calls := make(chan userModelsCall, 1)
	srv := userModelsServer(t, http.StatusOK, `{"object":"list","data":[{"id":"another-model"}]}`, calls)
	gateway := service.NewUserGatewayService(&config.Gateway{
		BaseURL: srv.URL, UserKeyEnabled: true,
	}, userModelsSecrets{"user-gwkey:7": "current-secret"}, nil)

	err := gateway.ValidateUserModel(context.Background(), 7, userModelsSnapshot("gpt-image-2"))
	if codeOf(err) != errcode.ErrModelUnavailable.Code {
		t.Fatalf("模型不在当前 Key 的清单中必须拒绝，实际：%v", err)
	}
}

func TestUserGatewayValidateUserModelRejectsFrozenKeyForAnotherUser(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)
	gateway := service.NewUserGatewayService(&config.Gateway{
		BaseURL: srv.URL, UserKeyEnabled: true,
	}, userModelsSecrets{provider.UserGatewayVersionedSecretName(8, "other"): "other-secret"}, nil)
	snap := userModelsSnapshot("gpt-image-2")
	snap.UserSecretName = provider.UserGatewayVersionedSecretName(8, "other")

	err := gateway.ValidateUserModel(context.Background(), 7, snap)
	if err == nil {
		t.Fatal("不能读取其他用户命名空间下的冻结 Key")
	}
	if calls.Load() != 0 {
		t.Fatal("拒绝跨用户冻结 Key 前不应请求主站")
	}
}
