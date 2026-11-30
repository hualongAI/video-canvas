package middleware_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	. "video-canvas/internal/middleware"
)

// TestAccessLogPrivateErrorsDoNotIncludeOriginal 验证私密请求的 Gin 错误集合只记数量。
func TestAccessLogPrivateErrorsDoNotIncludeOriginal(t *testing.T) {
	read := accessLog(t)
	const secret = "private-gin-error-content"
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(RequestID(), Logger())
	handler := func(c *gin.Context) {
		_ = c.Error(errors.New(secret))
		c.Status(http.StatusInternalServerError)
	}
	r.GET("/private", LocalContentPrivacy(), handler)
	r.GET("/normal", handler)

	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/private", nil))
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/normal", nil))
	lines := read()
	var privateLine, normalLine map[string]any
	for _, line := range lines {
		if line["event"] != "http.request" {
			continue
		}
		switch line["path"] {
		case "/private":
			privateLine = line
		case "/normal":
			normalLine = line
		}
	}
	if privateLine == nil || normalLine == nil {
		t.Fatalf("应有私密与普通两条访问日志：%v", lines)
	}
	if privateLine["error_type"] != "private_content_error" || privateLine["error_count"] != float64(1) {
		t.Errorf("私密错误只应记录固定类型和数量：%v", privateLine)
	}
	if _, exists := privateLine["errors"]; exists {
		t.Errorf("私密错误集合不能记录原文：%v", privateLine)
	}
	privateRaw, _ := json.Marshal(privateLine)
	if bytes.Contains(privateRaw, []byte(secret)) {
		t.Fatalf("私密 Gin 错误原文泄漏：%s", privateRaw)
	}
	normalRaw, _ := json.Marshal(normalLine)
	if !bytes.Contains(normalRaw, []byte(secret)) {
		t.Fatalf("普通请求应保留 Gin 错误原文：%s", normalRaw)
	}
}

// TestRecoveryPrivatePanicDoesNotIncludeOriginal 验证异常路径也不把创作正文写入日志。
func TestRecoveryPrivatePanicDoesNotIncludeOriginal(t *testing.T) {
	read := accessLog(t)
	const secret = "private-panic-content-canary"
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(RequestID(), Logger(), Recovery())
	handler := func(*gin.Context) { panic(secret) }
	r.GET("/private-panic", LocalContentPrivacy(), handler)
	r.GET("/normal-panic", handler)
	for _, path := range []string{"/private-panic", "/normal-panic"} {
		recorder := httptest.NewRecorder()
		r.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, path, nil))
		if recorder.Code != http.StatusInternalServerError {
			t.Fatalf("%s: status=%d", path, recorder.Code)
		}
	}
	var privateLine, normalLine map[string]any
	for _, line := range read() {
		if line["msg"] != "panic recovered" {
			continue
		}
		switch line["path"] {
		case "/private-panic":
			privateLine = line
		case "/normal-panic":
			normalLine = line
		}
	}
	if privateLine == nil || normalLine == nil {
		t.Fatalf("缺少 panic 诊断日志：private=%v normal=%v", privateLine, normalLine)
	}
	privateRaw, _ := json.Marshal(privateLine)
	if bytes.Contains(privateRaw, []byte(secret)) {
		t.Fatalf("私密异常原文泄漏：%s", privateRaw)
	}
	if privateLine["error_type"] != "private_content_panic" || privateLine["stack"] == nil {
		t.Fatalf("私密异常应保留固定类型与堆栈：%v", privateLine)
	}
	normalRaw, _ := json.Marshal(normalLine)
	if !bytes.Contains(normalRaw, []byte(secret)) {
		t.Fatalf("普通请求应保留异常诊断：%s", normalRaw)
	}
}
