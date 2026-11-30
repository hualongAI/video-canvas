package middleware_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/middleware"
	"video-canvas/internal/pkg/logger"
)

func TestLocalContentOnly(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		method string
		path   string
		block  bool
	}{
		{"POST", "/api/v1/assets", true},
		{"PUT", "/api/v1/canvas/101", true},
		{"POST", "/api/v1/agent/sessions/1/runs", true},
		{"POST", "/api/v1/admin/assistant/sessions", true},
		{"POST", "/api/v1/virtual-humans", true},
		{"PATCH", "/api/v1/virtual-humans/1", true},
		{"POST", "/api/v1/virtual-humans/1/images", true},
		{"POST", "/api/v1/virtual-human-images/1/retry", true},
		{"DELETE", "/api/v1/virtual-human-images/1", true},
		{"POST", "/api/v1/dramas", true},
		{"GET", "/api/v1/canvas", false},
		{"GET", "/api/v1/admin/assistant/sessions", false},
		{"GET", "/api/v1/virtual-humans", false},
		{"GET", "/api/v1/virtual-humans/1/references", false},
		{"POST", "/api/v1/local-runtime/tasks", false},
		{"POST", "/api/v1/payment/orders", false},
		{"PUT", "/api/v1/admin/settings/register", false},
	} {
		t.Run(tc.method+tc.path, func(t *testing.T) {
			called := false
			r := gin.New()
			r.Use(middleware.LocalContentOnly())
			r.Any(tc.path, func(c *gin.Context) { called = true; c.Status(http.StatusNoContent) })
			r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(tc.method, tc.path, nil))
			if called == tc.block {
				t.Fatalf("handler called=%v, blocked=%v", called, tc.block)
			}
		})
	}
}

// TestLocalContentPrivacy 验证本地运行时中间件只在请求 context 上打私密标记。
func TestLocalContentPrivacy(t *testing.T) {
	gin.SetMode(gin.TestMode)
	called := false
	r := gin.New()
	r.Use(middleware.LocalContentPrivacy())
	r.POST("/local-runtime/tasks", func(c *gin.Context) {
		called = true
		if !logger.PrivateContent(c.Request.Context()) {
			t.Error("本地运行时请求应带私密内容标记")
		}
		c.Status(http.StatusNoContent)
	})

	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/local-runtime/tasks", nil))
	if !called {
		t.Fatal("handler 应正常执行")
	}
}
