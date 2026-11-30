package response_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/pkg/errcode"
	. "video-canvas/internal/pkg/response"
)

func runtimeWaitRouter(t *testing.T, handler gin.HandlerFunc) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/wait", handler)
	return router
}

func TestRuntimeHeartbeatProducesFlushAndValidJSON(t *testing.T) {
	router := runtimeWaitRouter(t, func(c *gin.Context) {
		result := AwaitRuntimeResultForTest(c.Request.Context(), c.Writer, 5*time.Millisecond,
			func(context.Context) (map[string]any, error) {
				time.Sleep(24 * time.Millisecond)
				return map[string]any{"id": 9}, nil
			})
		if result.Err != nil {
			Fail(c, result.Err)
			return
		}
		if !result.HeartbeatStarted {
			t.Error("长计算应已发送心跳")
		}
		OK(c, result.Value)
	})

	response := httptest.NewRecorder()
	router.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/wait", nil))
	raw := response.Body.Bytes()
	if response.Code != http.StatusOK || !response.Flushed {
		t.Fatalf("应 Flush HTTP 200，实际 code=%d flushed=%v", response.Code, response.Flushed)
	}
	if len(bytes.TrimSpace(raw)) == len(raw) {
		t.Fatalf("最终 JSON 前应有可 Flush 的空白心跳：%q", raw)
	}
	if response.Header().Get("Cache-Control") != "private, no-store" ||
		response.Header().Get("X-Accel-Buffering") != "no" {
		t.Fatalf("缺少流式响应头：%v", response.Header())
	}
	var body Body
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Fatalf("心跳后的最终响应不是合法 JSON：%v body=%q", err, raw)
	}
	if body.Code != 0 {
		t.Fatalf("最终 envelope code=%d", body.Code)
	}
	if strings.Contains(string(raw), `"http_status"`) {
		t.Fatalf("成功 envelope 不应包含 http_status：%s", raw)
	}
}

func TestRuntimeHeartbeatErrorKeepsBusinessCodeAndOriginalStatus(t *testing.T) {
	router := runtimeWaitRouter(t, func(c *gin.Context) {
		result := AwaitRuntimeResultForTest(c.Request.Context(), c.Writer, 5*time.Millisecond,
			func(context.Context) (any, error) {
				time.Sleep(18 * time.Millisecond)
				return nil, errcode.ErrTaskNotFound
			})
		if !result.HeartbeatStarted {
			t.Fatal("错误返回前应已发送心跳")
		}
		FailAfterRuntimeHeartbeat(c, result.Err)
	})

	response := httptest.NewRecorder()
	router.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/wait", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("已 Flush 后 HTTP 必须保持 200，实际 %d", response.Code)
	}
	var body struct {
		Code       int `json:"code"`
		HTTPStatus int `json:"http_status"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatalf("错误 envelope 不是合法 JSON：%v body=%q", err, response.Body.String())
	}
	if body.Code != errcode.ErrTaskNotFound.Code || body.HTTPStatus != http.StatusNotFound {
		t.Fatalf("错误 envelope=%+v", body)
	}
}

func TestRuntimeFailureBeforeHeartbeatKeepsOriginalHTTPStatus(t *testing.T) {
	router := runtimeWaitRouter(t, func(c *gin.Context) {
		result := AwaitRuntimeResultForTest(c.Request.Context(), c.Writer, time.Hour,
			func(context.Context) (any, error) {
				return nil, errcode.ErrTaskNotFound
			})
		if result.HeartbeatStarted {
			t.Fatal("快速失败不应发送心跳")
		}
		Fail(c, result.Err)
	})

	response := httptest.NewRecorder()
	router.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/wait", nil))
	if response.Code != http.StatusNotFound {
		t.Fatalf("未心跳错误应保留 404，实际 %d body=%s", response.Code, response.Body.String())
	}
	if strings.Contains(response.Body.String(), `"http_status"`) {
		t.Fatalf("普通错误 envelope 不应增加 http_status：%s", response.Body.String())
	}
}

func TestRuntimeWaitCancellationCancelsWorkAndWaitsExit(t *testing.T) {
	started := make(chan struct{})
	exited := make(chan struct{})
	outcome := make(chan RuntimeWaitResult[string], 1)
	router := runtimeWaitRouter(t, func(c *gin.Context) {
		outcome <- AwaitRuntimeResultForTest(c.Request.Context(), c.Writer, time.Hour,
			func(ctx context.Context) (string, error) {
				close(started)
				<-ctx.Done()
				close(exited)
				return "", ctx.Err()
			})
	})

	requestCtx, cancel := context.WithCancel(context.Background())
	request := httptest.NewRequest(http.MethodPost, "/wait", nil).WithContext(requestCtx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		router.ServeHTTP(httptest.NewRecorder(), request)
	}()

	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("work 未启动")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("取消后 handler 未退出")
	}
	select {
	case <-exited:
	default:
		t.Fatal("helper 只取消调用方 context，未等待 work 退出")
	}
	result := <-outcome
	if result.HeartbeatStarted || !errors.Is(result.Err, context.Canceled) {
		t.Fatalf("取消结果异常：%+v", result)
	}
}

func TestRuntimeWorkPanicReturnsInternalWithoutLoggingPayload(t *testing.T) {
	readLog := responseLog(t)
	const secret = "runtime-panic-private-payload"
	router := runtimeWaitRouter(t, func(c *gin.Context) {
		result := AwaitRuntimeResultForTest(c.Request.Context(), c.Writer, 5*time.Millisecond,
			func(context.Context) (string, error) {
				time.Sleep(18 * time.Millisecond)
				panic(secret)
			})
		if !result.HeartbeatStarted || !errors.Is(result.Err, errcode.ErrInternal) {
			t.Errorf("panic 应返回固定内部错误：%+v", result)
		}
		FailAfterRuntimeHeartbeat(c, result.Err)
	})

	response := httptest.NewRecorder()
	router.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/wait", nil))
	var body struct {
		Code       int `json:"code"`
		HTTPStatus int `json:"http_status"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatalf("panic 后 envelope 不是合法 JSON：%v body=%q", err, response.Body.String())
	}
	if response.Code != http.StatusOK || body.Code != errcode.ErrInternal.Code ||
		body.HTTPStatus != http.StatusInternalServerError {
		t.Fatalf("panic 响应异常：http=%d body=%+v", response.Code, body)
	}

	logs := readLog()
	var panicLine map[string]any
	for _, line := range logs {
		if line["event"] == "runtime.work.panic" {
			panicLine = line
			break
		}
	}
	if panicLine == nil || panicLine["stack"] == "" {
		t.Fatalf("应记录固定 panic 事件与堆栈：%v", logs)
	}
	rawLogs, _ := json.Marshal(logs)
	if bytes.Contains(rawLogs, []byte(secret)) {
		t.Fatalf("panic payload 不得进入日志：%s", rawLogs)
	}
}
