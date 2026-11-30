package response_test

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/config"
	"video-canvas/internal/middleware"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/pkg/response"
)

// responseLog 把 app.log 写到临时目录，并返回读取 JSON 行的函数。
func responseLog(t *testing.T) func() []map[string]any {
	t.Helper()
	path := filepath.Join(t.TempDir(), "app.log")
	if err := logger.Init(config.Log{Level: "debug", Format: "json", Filename: path, MaxSize: 10}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	return func() []map[string]any {
		logger.Close()
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		var lines []map[string]any
		scanner := bufio.NewScanner(f)
		for scanner.Scan() {
			var line map[string]any
			if err := json.Unmarshal(scanner.Bytes(), &line); err != nil {
				t.Fatalf("不是合法 JSON：%s", scanner.Text())
			}
			lines = append(lines, line)
		}
		return lines
	}
}

// TestFailPrivateInternalErrorDoesNotLogOriginal 验证私密链路的非业务错误只记固定类型。
func TestFailPrivateInternalErrorDoesNotLogOriginal(t *testing.T) {
	read := responseLog(t)
	const secret = "private-response-fail-content"
	gin.SetMode(gin.TestMode)
	r := gin.New()
	fail := func(c *gin.Context) {
		response.Fail(c, errors.New(secret))
	}
	r.GET("/private", middleware.LocalContentPrivacy(), fail)
	r.GET("/normal", fail)

	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/private", nil))
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/normal", nil))
	lines := read()
	var privateLine, normalLine map[string]any
	for _, line := range lines {
		switch line["path"] {
		case "/private":
			privateLine = line
		case "/normal":
			normalLine = line
		}
	}
	if privateLine == nil || normalLine == nil {
		t.Fatalf("应记录私密与普通各一条：%v", lines)
	}
	if privateLine["error_type"] != "private_content_error" {
		t.Errorf("私密错误应只记固定类型：%v", privateLine)
	}
	if _, exists := privateLine["error"]; exists {
		t.Errorf("私密错误不能记录原文：%v", privateLine)
	}
	privateRaw, _ := json.Marshal(privateLine)
	if bytes.Contains(privateRaw, []byte(secret)) {
		t.Fatalf("私密错误原文泄漏：%s", privateRaw)
	}
	normalRaw, _ := json.Marshal(normalLine)
	if !bytes.Contains(normalRaw, []byte(secret)) {
		t.Fatalf("普通链路应保留错误原文：%s", normalRaw)
	}
}
