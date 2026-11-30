package router_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/handler"
	"video-canvas/internal/middleware"
	"video-canvas/internal/model"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/pkg/utils"
	"video-canvas/internal/router"
	"video-canvas/internal/service"
)

type privateRuntimeStub struct {
	handler.LocalRuntimeAPI
	t       *testing.T
	userID  uint64
	signed  bool
	lookups int
}

func (s *privateRuntimeStub) ListTasks(ctx context.Context, userID uint64, _ *model.LocalRuntimeTaskListReq) ([]model.LocalRuntimeTaskView, error) {
	if !logger.PrivateContent(ctx) {
		s.t.Error("计算请求必须传递私密内容上下文")
	}
	s.userID = userID
	s.lookups++
	return []model.LocalRuntimeTaskView{}, nil
}

func (s *privateRuntimeStub) OpenAsset(ctx context.Context, userID, _ uint64) (*service.LocalRuntimeMedia, error) {
	if !logger.PrivateContent(ctx) {
		s.t.Error("登录用户领取产物必须传递私密内容上下文")
	}
	s.userID = userID
	s.lookups++
	return &service.LocalRuntimeMedia{Meta: model.Asset{MimeType: "image/png"}, Body: []byte("image")}, nil
}

func (s *privateRuntimeStub) OpenSignedAsset(ctx context.Context, _ string, _ uint64) (*service.LocalRuntimeMedia, error) {
	if !logger.PrivateContent(ctx) {
		s.t.Error("签名素材路由必须传递私密内容上下文")
	}
	s.signed = true
	s.lookups++
	return &service.LocalRuntimeMedia{Meta: model.Asset{MimeType: "image/png"}, Body: []byte("image")}, nil
}

func localContentRouter(t *testing.T, status string) (*gin.Engine, string, *privateRuntimeStub) {
	t.Helper()
	stub := &privateRuntimeStub{t: t}
	token, _, err := utils.GenerateToken(42, "alice", 1, proxyJWTSecret, "test", 1)
	if err != nil {
		t.Fatal(err)
	}
	r := router.New("test", proxyJWTSecret, router.Handlers{
		Health:       &handler.HealthHandler{},
		LocalRuntime: handler.NewLocalRuntimeHandler(stub),
		UserState: func(context.Context, uint64) (*middleware.UserState, error) {
			return &middleware.UserState{Status: status, Role: "user", TokenVersion: 1}, nil
		},
	})
	return r, token, stub
}

func TestLocalContentRouterBlocksLegacyCreativeWritesBeforeTheirHandlers(t *testing.T) {
	r, token, stub := localContentRouter(t, "active")
	for _, route := range []struct{ method, path string }{
		{"POST", "/api/v1/assets"},
		{"PUT", "/api/v1/canvas/1"},
		{"POST", "/api/v1/canvas/1/storyboard/split"},
		{"POST", "/api/v1/conversations/new/records"},
		{"POST", "/api/v1/generation-tasks"},
		{"POST", "/api/v1/agent/sessions/1/runs"},
		{"POST", "/api/v1/admin/assistant/sessions"},
		{"POST", "/api/v1/virtual-humans"},
		{"PATCH", "/api/v1/virtual-humans/1"},
		{"POST", "/api/v1/virtual-humans/1/images"},
		{"PUT", "/api/v1/virtual-humans/1/cover"},
		{"POST", "/api/v1/virtual-human-images/1/retry"},
		{"DELETE", "/api/v1/virtual-human-images/1"},
		{"POST", "/api/v1/dramas"},
		{"POST", "/api/v1/marketing-projects"},
	} {
		req := httptest.NewRequest(route.method, route.path, strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Errorf("%s %s: want 403 before old storage handler, got %d: %s", route.method, route.path, w.Code, w.Body.String())
		}
	}
	if stub.lookups != 0 {
		t.Fatal("旧写接口不能调用新的计算通道")
	}
}

func TestLocalContentRouterKeepsIdentityAndPrivacyAtComputeBoundary(t *testing.T) {
	r, token, stub := localContentRouter(t, "active")
	req := httptest.NewRequest(http.MethodGet, "/api/v1/local-runtime/tasks?idempotency_key=click", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK || stub.userID != 42 || stub.lookups != 1 {
		t.Fatalf("authenticated compute: status=%d user=%d lookups=%d", w.Code, stub.userID, stub.lookups)
	}
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/v1/local-runtime/tasks", nil))
	if w.Code != http.StatusUnauthorized || stub.lookups != 1 {
		t.Fatal("未登录请求必须在计算 handler 之前拒绝")
	}
}

func TestLocalContentAssetRouteUsesSignedOrActiveUserAuthentication(t *testing.T) {
	r, token, stub := localContentRouter(t, "active")
	req := httptest.NewRequest(http.MethodGet, "/api/v1/local-runtime/assets/9", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK || stub.userID != 42 || stub.signed {
		t.Fatalf("浏览器领取必须使用当前用户: status=%d user=%d signed=%v", w.Code, stub.userID, stub.signed)
	}
	if w.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatal("临时产物不能进入 HTTP 持久缓存")
	}
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/v1/local-runtime/assets/9?token=short-token", nil))
	if w.Code != http.StatusOK || !stub.signed {
		t.Fatal("上游素材拉取必须进入服务端签名校验入口")
	}

	disabled, disabledToken, disabledStub := localContentRouter(t, "disabled")
	req = httptest.NewRequest(http.MethodGet, "/api/v1/local-runtime/assets/9", nil)
	req.Header.Set("Authorization", "Bearer "+disabledToken)
	w = httptest.NewRecorder()
	disabled.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden || disabledStub.lookups != 0 {
		t.Fatal("停用用户不能通过 JWT 领取临时产物")
	}
}
