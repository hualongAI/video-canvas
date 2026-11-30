package service_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"video-canvas/internal/config"
	"video-canvas/internal/model"
	"video-canvas/internal/service"
	"video-canvas/internal/service/aiconfigfake"
)

func TestHualongSelectionAllowsAnotherChoiceAfterOccupiedKey(t *testing.T) {
	provisions := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/satellite/token":
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"test-token","user":{"id":42,"username":"artist","role":"user"}}}`))
		case "/api/v1/satellite/key-options":
			_, _ = w.Write([]byte(`{"code":0,"data":{"api_keys":[{"id":9,"name":"已有","masked_key":"***1234"}],"groups":[{"id":2,"name":"A"}]}}`))
		case "/api/v1/satellite/provision-key":
			provisions++
			if provisions == 1 {
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"code":409,"reason":"key_unavailable","message":"private upstream error"}`))
				return
			}
			var choice model.HualongKeyChoice
			_ = json.NewDecoder(r.Body).Decode(&choice)
			if choice.GroupID == nil || *choice.GroupID != 2 {
				t.Error("确定性拒绝后必须允许用户选择另一种方式")
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"key":"test-created-key"}}`))
		}
	}))
	defer srv.Close()
	users, _, _, _ := newUserSvc(newFakeUserRepo(), nil)
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL}, nil, &gatewayTestSetter{})
	selection := service.NewHualongSelectionService(gateway, users, &pendingMemory{values: map[string]string{}})
	id, _, err := selection.Prepare(context.Background(), "test-code", 0)
	if err != nil {
		t.Fatal(err)
	}
	keyID, groupID := int64(9), int64(2)
	_, err = selection.Complete(context.Background(), id, model.HualongKeyChoice{APIKeyID: &keyID}, service.ClientMeta{})
	if codeOf(err) != 53013 {
		t.Fatalf("应返回可重新选择的安全错误: %v", err)
	}
	login, err := selection.Complete(context.Background(), id, model.HualongKeyChoice{GroupID: &groupID}, service.ClientMeta{})
	if err != nil || login.Token == "" || provisions != 2 {
		t.Fatalf("拒绝后应复用待选授权并完成另一选择: %v", err)
	}
}

func TestHualongLoginCanSkipKeyConfigurationWhenOptionsUnavailable(t *testing.T) {
	provisions := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/satellite/token":
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"identity-token","user":{"id":42,"username":"artist","role":"user"}}}`))
		case "/api/v1/satellite/key-options":
			if r.URL.Query().Get("usage") != "image" {
				t.Errorf("应请求 image scope: %s", r.URL.RawQuery)
			}
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"message":"temporary"}`))
		case "/api/v1/satellite/provision-key":
			provisions++
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	repo := newFakeUserRepo()
	users, _, _, _ := newUserSvc(repo, nil)
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL}, nil, &gatewayTestSetter{})
	selection := service.NewHualongSelectionService(gateway, users, &pendingMemory{values: map[string]string{}})
	id, view, err := selection.PrepareForUsage(context.Background(), "identity-code", 0, model.HualongUsageImage)
	if err != nil {
		t.Fatal(err)
	}
	if view.Usage != model.HualongUsageImage || len(view.KeyOptions.APIKeys) != 0 || len(view.KeyOptions.Groups) != 0 {
		t.Fatalf("身份登录不应因候选接口失败而阻断: %+v", view)
	}
	login, err := selection.Complete(context.Background(), id, model.HualongKeyChoice{Skip: true, Usage: model.HualongUsageImage}, service.ClientMeta{})
	if err != nil || login.Token == "" || provisions != 0 || len(repo.users) != 1 {
		t.Fatalf("skip 只能完成身份登录且不得 provision: login=%+v provisions=%d err=%v", login, provisions, err)
	}
}

func TestHualongLinkRejectsSkipAsKeyProvision(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/satellite/token":
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"identity-token","user":{"id":42,"username":"artist","role":"user"}}}`))
		case "/api/v1/satellite/key-options":
			_, _ = w.Write([]byte(`{"code":0,"data":{"api_keys":[],"groups":[]}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	repo := newFakeUserRepo()
	target := repo.seed(model.User{Username: "canvas-user", Status: model.UserStatusActive})
	users, _, _, _ := newUserSvc(repo, nil)
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL}, nil, &gatewayTestSetter{})
	selection := service.NewHualongSelectionService(gateway, users, &pendingMemory{values: map[string]string{}})
	id, _, err := selection.PrepareForUsage(context.Background(), "identity-code", target.ID, model.HualongUsageText)
	if err != nil {
		t.Fatal(err)
	}
	_, err = selection.Complete(context.Background(), id, model.HualongKeyChoice{Skip: true, Usage: model.HualongUsageText}, service.ClientMeta{})
	if err == nil || !strings.Contains(err.Error(), "必须完成 Key 配置") {
		t.Fatalf("绑定流程不能把 skip 当作 provision: %v", err)
	}
}

type pendingMemory struct {
	mu     sync.Mutex
	values map[string]string
	ttl    time.Duration
}

func (s *pendingMemory) Save(_ context.Context, id, value string, ttl time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.values[id] = value
	s.ttl = ttl
	return nil
}
func (s *pendingMemory) Load(_ context.Context, id string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.values[id], nil
}
func (s *pendingMemory) Take(_ context.Context, id string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	value := s.values[id]
	delete(s.values, id)
	return value, nil
}

type retrySecretWriter struct {
	next service.AISecretWriter
	fail bool
}

func (s *retrySecretWriter) SetSecret(ctx context.Context, name, value string, id uint64) error {
	if s.fail {
		s.fail = false
		return errors.New("test write failure")
	}
	return s.next.SetSecret(ctx, name, value, id)
}

func TestHualongSelectionRetriesWithoutReprovisionAndEncryptsKey(t *testing.T) {
	for _, mode := range []string{"existing", "automatic"} {
		t.Run(mode, func(t *testing.T) {
			provisions := 0
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/api/v1/satellite/token":
					_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"test-pending-token","user":{"id":42,"username":"boss","role":"admin"}}}`))
				case "/api/v1/satellite/key-options":
					_, _ = w.Write([]byte(`{"code":0,"data":{"api_keys":[{"id":9,"name":"已有","masked_key":"***1234","group_ids":[2,3],"group_names":["A","B"]}],"groups":[{"id":2,"name":"A"}]}}`))
				case "/api/v1/satellite/provision-key":
					provisions++
					var got model.HualongKeyChoice
					_ = json.NewDecoder(r.Body).Decode(&got)
					if mode == "existing" && (got.APIKeyID == nil || *got.APIKeyID != 9) {
						t.Error("未透传已有 Key")
					}
					if mode == "automatic" && (got.GroupID == nil || *got.GroupID != 2) {
						t.Error("未透传自动建分组")
					}
					_, _ = w.Write([]byte(`{"code":0,"data":{"key":"test-user-api-key"}}`))
				}
			}))
			defer srv.Close()
			repo := newFakeUserRepo()
			users, _, _, _ := newUserSvc(repo, nil)
			secretRepo := aiconfigfake.NewMemRepo()
			secrets := service.NewAIConfigService(secretRepo, secretRepo, secretRepo, "test-master")
			writer := &retrySecretWriter{next: secrets, fail: true}
			gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL}, secrets, writer)
			pending := &pendingMemory{values: map[string]string{}}
			selection := service.NewHualongSelectionService(gateway, users, pending)
			id, view, err := selection.Prepare(context.Background(), "test-code", 0)
			if err != nil {
				t.Fatal(err)
			}
			raw, _ := json.Marshal(view)
			if strings.Contains(string(raw), "test-pending-token") || provisions != 0 || len(repo.users) != 0 || pending.ttl > 5*time.Minute {
				t.Fatal("确认前只能展示公开选项")
			}
			if len(view.KeyOptions.APIKeys[0].GroupNames) != 2 {
				t.Fatal("应保留多分组")
			}
			if _, err := selection.Read(context.Background(), "another-browser"); err == nil {
				t.Fatal("不允许跨浏览器")
			}
			keyID, groupID := int64(9), int64(2)
			choice := model.HualongKeyChoice{APIKeyID: &keyID}
			if mode == "automatic" {
				choice = model.HualongKeyChoice{GroupID: &groupID}
			}
			if _, err = selection.Complete(context.Background(), id, choice, service.ClientMeta{}); err == nil {
				t.Fatal("首次保存失败应允许重试")
			}
			login, err := selection.Complete(context.Background(), id, choice, service.ClientMeta{})
			if err != nil || login.Token == "" || login.Role != model.RoleSuperAdmin || provisions != 1 {
				t.Fatalf("重试必须复用已开 Key 并同步管理员: %v provisions=%d", err, provisions)
			}
			saved := secretRepo.Secrets[service.UserGatewaySecretName(repo.users[0].ID)]
			if saved == nil || bytes.Contains(saved.Ciphertext, []byte("test-user-api-key")) || len(saved.Nonce) != 12 {
				t.Fatal("必须加密保存用户 Key")
			}
			if _, err = selection.Complete(context.Background(), id, choice, service.ClientMeta{}); err == nil {
				t.Fatal("成功后不允许重放")
			}
		})
	}
}

func TestHualongAutoProvisionRetryReusesMainCredentialID(t *testing.T) {
	provisions := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/satellite/token":
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"single-use-token","scope":"image","user":{"id":42,"username":"artist","role":"user"}}}`))
		case "/api/v1/satellite/key-options":
			if r.URL.Query().Get("usage") != "image" {
				t.Errorf("key-options 应显式携带 image scope: %s", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"api_keys":[],"groups":[{"id":42,"name":"生图组"}]}}`))
		case "/api/v1/satellite/provision-key":
			provisions++
			var body struct {
				GroupID int64  `json:"group_id"`
				Usage   string `json:"usage"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.GroupID != 42 || body.Usage != "image" {
				t.Errorf("自动建 Key 请求不正确: %+v", body)
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"key":"auto-secret","credential":{"id":987654321,"name":"生图组 Key","masked_key":"sk-****cret","group_ids":[42],"group_names":["生图组"],"usages":["image"]}}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	userRepo := newFakeUserRepo()
	users, _, _, _ := newUserSvc(userRepo, nil)
	secrets := credentialSecrets{}
	credentialRepo := newCredentialMemoryRepo()
	credentialRepo.failDefaultsOnce = true
	credentials := service.NewHualongCredentialService(credentialRepo, secrets, secrets)
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL}, secrets, secrets)
	gateway.SetCredentialService(credentials)
	selection := service.NewHualongSelectionService(gateway, users, &pendingMemory{values: map[string]string{}}, credentials)
	id, _, err := selection.PrepareForUsage(context.Background(), "single-use-code", 0, model.HualongUsageImage)
	if err != nil {
		t.Fatal(err)
	}
	groupID := int64(42)
	choice := model.HualongKeyChoice{GroupID: &groupID, Usage: model.HualongUsageImage}
	if _, err := selection.Complete(context.Background(), id, choice, service.ClientMeta{}); err == nil {
		t.Fatal("首次 StoreSSO 后读取默认值失败应进入可重试路径")
	}
	login, err := selection.Complete(context.Background(), id, choice, service.ClientMeta{})
	if err != nil || login.Token == "" {
		t.Fatalf("重试应完成登录: login=%+v err=%v", login, err)
	}
	if provisions != 1 {
		t.Fatalf("一次性 token 已消费，自动 provision 只能调用一次: %d", provisions)
	}
	if len(userRepo.users) != 1 {
		t.Fatalf("应创建一个画布用户: %d", len(userRepo.users))
	}
	items, err := credentialRepo.ListCredentials(context.Background(), userRepo.users[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].ExternalID != "987654321" {
		t.Fatalf("重试必须复用主站 credential.id 且不能生成重复凭据: %+v", items)
	}
}

func TestHualongPendingExpiresAndRejectsConcurrentConfirmation(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/satellite/token":
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"test-token","expires_in":1,"user":{"id":42,"username":"test","role":"user"}}}`))
		case "/api/v1/satellite/key-options":
			_, _ = w.Write([]byte(`{"code":0,"data":{"api_keys":[],"groups":[{"id":2,"name":"A"}]}}`))
		case "/api/v1/satellite/provision-key":
			close(started)
			<-release
			_, _ = w.Write([]byte(`{"code":0,"data":{"key":"test-created-key"}}`))
		}
	}))
	defer srv.Close()
	repo := newFakeUserRepo()
	users, _, _, _ := newUserSvc(repo, nil)
	writer := &gatewayTestSetter{}
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL}, nil, writer)
	selection := service.NewHualongSelectionService(gateway, users, &pendingMemory{values: map[string]string{}})
	ctx := context.Background()
	expiredID, _, err := selection.Prepare(ctx, "expires", 0)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.NewTimer(2 * time.Second)
	defer deadline.Stop()
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		_, err = selection.Read(ctx, expiredID)
		if err != nil {
			break
		}
		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatal("pending 必须在主站到期时失效")
		}
	}
	id, _, err := selection.Prepare(ctx, "concurrent", 0)
	if err != nil {
		t.Fatal(err)
	}
	group := int64(2)
	choice := model.HualongKeyChoice{GroupID: &group}
	done := make(chan error, 1)
	go func() { _, err := selection.Complete(ctx, id, choice, service.ClientMeta{}); done <- err }()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		close(release)
		t.Fatal("确认请求未抵达主站")
	}
	if _, err = selection.Complete(ctx, id, choice, service.ClientMeta{}); err == nil {
		close(release)
		t.Fatal("并发确认只能有一个成功")
	}
	close(release)
	if err = <-done; err != nil {
		t.Fatal(err)
	}
	if _, err = selection.Read(ctx, id); err == nil {
		t.Fatal("完成后的 pending 不得再次读取")
	}
}
