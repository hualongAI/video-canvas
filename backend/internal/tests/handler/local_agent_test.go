package handler_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	. "video-canvas/internal/handler"
	"video-canvas/internal/middleware"
	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
)

type localAgentAPIStub struct {
	user uint64
	key  string
	req  *model.LocalAgentExecuteReq
	view *model.LocalAgentExecuteResp
	err  error
	run  func(context.Context, uint64, string, *model.LocalAgentExecuteReq) (*model.LocalAgentExecuteResp, error)
}

func (s *localAgentAPIStub) MaxRequestBodyBytes() int64 { return 4096 }

func (s *localAgentAPIStub) Execute(ctx context.Context, userID uint64, key string, req *model.LocalAgentExecuteReq) (*model.LocalAgentExecuteResp, error) {
	s.user, s.key, s.req = userID, key, req
	if s.run != nil {
		return s.run(ctx, userID, key, req)
	}
	return s.view, s.err
}

func localAgentRouter(stub *localAgentAPIStub) *gin.Engine {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	handler := NewLocalAgentHandler(stub)
	group := router.Group("/local-agent", func(c *gin.Context) {
		c.Set(middleware.CtxUserIDKey, uint(7))
		c.Next()
	})
	group.POST("/execute", handler.Execute)
	return router
}

func TestLocalAgentHandlerExecute(t *testing.T) {
	stub := &localAgentAPIStub{view: &model.LocalAgentExecuteResp{
		ID: "r1", Status: "succeeded", Action: "agent.chat", Result: map[string]any{"text": "你好"},
	}}
	body := bytes.NewBufferString(`{"action":"agent.chat","credential_ref":"cred-text","input":{"message":"你好"}}`)
	request := httptest.NewRequest(http.MethodPost, "/local-agent/execute", body)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Idempotency-Key", "header-key")
	response := httptest.NewRecorder()
	localAgentRouter(stub).ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("状态=%d body=%s", response.Code, response.Body.String())
	}
	if stub.user != 7 || stub.key != "header-key" || stub.req.Action != "agent.chat" ||
		stub.req.CredentialRef != "cred-text" {
		t.Fatalf("参数未传给 service：%+v", stub)
	}
}

func TestLocalAgentHandlerValidationAndBusinessError(t *testing.T) {
	stub := &localAgentAPIStub{}
	response := httptest.NewRecorder()
	localAgentRouter(stub).ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/local-agent/execute", bytes.NewBufferString(`{}`)))
	if response.Code != http.StatusBadRequest {
		t.Fatalf("参数校验应为 400，实际 %d", response.Code)
	}
	var parsed struct {
		Code int `json:"code"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &parsed); err != nil || parsed.Code != errcode.ErrInvalidParams.Code {
		t.Fatalf("参数错误码不对：%v body=%s", err, response.Body.String())
	}

	large := `{"action":"agent.chat","input":{"message":"` + strings.Repeat("x", 5000) + `"}}`
	response = httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/local-agent/execute", bytes.NewBufferString(large))
	request.Header.Set("Content-Type", "application/json")
	localAgentRouter(stub).ServeHTTP(response, request)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("超大请求体应被拒绝，实际 %d body=%s", response.Code, response.Body.String())
	}

	stub.err = errcode.ErrAgentModelNA
	response = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodPost, "/local-agent/execute", bytes.NewBufferString(`{"action":"agent.chat","input":{"message":"hi"}}`))
	request.Header.Set("Content-Type", "application/json")
	localAgentRouter(stub).ServeHTTP(response, request)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("业务错误应为 400，实际 %d", response.Code)
	}
}

func TestLocalAgentHandlerCancellationStopsWork(t *testing.T) {
	started := make(chan struct{})
	exited := make(chan struct{})
	stub := &localAgentAPIStub{run: func(ctx context.Context, _ uint64, _ string, _ *model.LocalAgentExecuteReq) (*model.LocalAgentExecuteResp, error) {
		close(started)
		<-ctx.Done()
		close(exited)
		return nil, ctx.Err()
	}}
	requestCtx, cancel := context.WithCancel(context.Background())
	request := httptest.NewRequest(http.MethodPost, "/local-agent/execute",
		bytes.NewBufferString(`{"action":"agent.chat","input":{"message":"hi"}}`)).WithContext(requestCtx)
	request.Header.Set("Content-Type", "application/json")
	done := make(chan struct{})
	go func() {
		defer close(done)
		localAgentRouter(stub).ServeHTTP(httptest.NewRecorder(), request)
	}()

	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("service 调用未启动")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("请求取消后 handler 未退出")
	}
	select {
	case <-exited:
	default:
		t.Fatal("请求取消后 service work 仍在后台运行")
	}
	if stub.user != 7 {
		t.Fatalf("handler 未把捕获的用户 ID 传给 work：%d", stub.user)
	}
}
