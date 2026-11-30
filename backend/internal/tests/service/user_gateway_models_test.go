package service_test

import (
	"context"
	"errors"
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
)

// userGatewayModelsRegistry 是模型目录与冻结快照的内存替身。
type userGatewayModelsRegistry struct {
	models     []provider.ModelInfo
	snapshots  map[string]*provider.Snapshot
	listCalls  atomic.Int32
	kind       string
	lastLookup []string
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
