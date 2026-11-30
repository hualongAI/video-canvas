package handler_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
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
	"video-canvas/internal/service"
)

type localRuntimeAPIStub struct {
	uploadUser  uint64
	uploadFile  []byte
	uploadName  string
	submitUser  uint64
	submitKey   string
	submitReq   *model.LocalRuntimeSubmitReq
	getAssetID  uint64
	signedToken string
	assetBody   []byte
	taskView    *model.LocalRuntimeTaskView
	taskErr     error
	maxUpload   int64
	runSubmit   func(context.Context, uint64, string, *model.LocalRuntimeSubmitReq) (*model.LocalRuntimeTaskView, error)
}

func (s *localRuntimeAPIStub) MaxAssetBytes() int64 {
	if s.maxUpload > 0 {
		return s.maxUpload
	}
	return 1 << 20
}
func (s *localRuntimeAPIStub) MaxTaskBodyBytes() int64 { return 128 }

func (s *localRuntimeAPIStub) UploadAsset(_ context.Context, userID uint64, in service.LocalRuntimeAssetInput) (*model.AssetView, error) {
	s.uploadUser, s.uploadName = userID, in.FileName
	s.uploadFile, _ = io.ReadAll(in.Body)
	return &model.AssetView{ID: 9, Kind: "image", URL: "/local-runtime/assets/9", MimeType: "image/png", ByteSize: int64(len(s.uploadFile)), FileName: in.FileName}, nil
}

func (s *localRuntimeAPIStub) OpenAsset(context.Context, uint64, uint64) (*service.LocalRuntimeMedia, error) {
	return &service.LocalRuntimeMedia{Meta: model.Asset{MimeType: "image/png", FileName: "image.png"}, Body: s.assetBody}, nil
}

func (s *localRuntimeAPIStub) OpenSignedAsset(_ context.Context, token string, id uint64) (*service.LocalRuntimeMedia, error) {
	s.signedToken, s.getAssetID = token, id
	return &service.LocalRuntimeMedia{Meta: model.Asset{MimeType: "image/png", FileName: "signed.png"}, Body: s.assetBody}, nil
}

func (s *localRuntimeAPIStub) SubmitTask(ctx context.Context, userID uint64, key string, req *model.LocalRuntimeSubmitReq) (*model.LocalRuntimeTaskView, error) {
	s.submitUser, s.submitKey, s.submitReq = userID, key, req
	if s.runSubmit != nil {
		return s.runSubmit(ctx, userID, key, req)
	}
	if s.taskErr != nil {
		return nil, s.taskErr
	}
	return s.taskView, nil
}

func (s *localRuntimeAPIStub) GetTask(context.Context, uint64, uint64) (*model.LocalRuntimeTaskView, error) {
	if s.taskErr != nil {
		return nil, s.taskErr
	}
	return s.taskView, nil
}

func (s *localRuntimeAPIStub) ListTasks(context.Context, uint64, *model.LocalRuntimeTaskListReq) ([]model.LocalRuntimeTaskView, error) {
	return []model.LocalRuntimeTaskView{*s.taskView}, nil
}

func (s *localRuntimeAPIStub) CancelTask(context.Context, uint64, uint64) (*model.LocalRuntimeTaskView, error) {
	return s.taskView, nil
}

func localRuntimeRouter(stub *localRuntimeAPIStub, signedPublic bool) *gin.Engine {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	handler := NewLocalRuntimeHandler(stub)
	auth := router.Group("/local-runtime", func(c *gin.Context) {
		c.Set(middleware.CtxUserIDKey, uint(7))
		c.Next()
	})
	auth.POST("/assets", handler.UploadAsset)
	if signedPublic {
		router.GET("/local-runtime/assets/:id", handler.GetAsset)
	} else {
		auth.GET("/assets/:id", handler.GetAsset)
	}
	auth.POST("/tasks", handler.SubmitTask)
	auth.GET("/tasks/:id", handler.GetTask)
	auth.POST("/tasks/:id/cancel", handler.CancelTask)
	return router
}

func TestLocalRuntimeHandlerUploadUsesMultipartReader(t *testing.T) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", "sample.png")
	if err != nil {
		t.Fatal(err)
	}
	want := []byte("\x89PNG\r\n\x1a\nhandler-image")
	if _, err := part.Write(want); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	stub := &localRuntimeAPIStub{}
	request := httptest.NewRequest(http.MethodPost, "/local-runtime/assets", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	response := httptest.NewRecorder()
	localRuntimeRouter(stub, false).ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("上传状态=%d body=%s", response.Code, response.Body.String())
	}
	if stub.uploadUser != 7 || stub.uploadName != "sample.png" || !bytes.Equal(stub.uploadFile, want) {
		t.Fatalf("Handler 未流式传递文件：user=%d name=%s body=%q", stub.uploadUser, stub.uploadName, stub.uploadFile)
	}
}

func TestLocalRuntimeHandlerRejectsUploadBeyond95MiB(t *testing.T) {
	stub := &localRuntimeAPIStub{maxUpload: 95 << 20}
	request := httptest.NewRequest(http.MethodPost, "/local-runtime/assets", nil)
	request.ContentLength = (95 << 20) + (1 << 20) + 1
	response := httptest.NewRecorder()
	localRuntimeRouter(stub, false).ServeHTTP(response, request)
	if response.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("上传应返回 413，实际 %d body=%s", response.Code, response.Body.String())
	}
	if !strings.Contains(response.Body.String(), "95 MiB") || stub.uploadName != "" {
		t.Fatalf("应明确报告 95 MiB 且不进入 service：%s", response.Body.String())
	}
}

func TestLocalRuntimeHandlerTaskBindingAndErrors(t *testing.T) {
	stub := &localRuntimeAPIStub{taskView: &model.LocalRuntimeTaskView{
		GenerationTaskView: model.GenerationTaskView{ID: 12, Status: model.TaskQueued, Kind: model.KindImage, ModelID: "image-1", Outputs: []model.TaskOutput{}},
		GenerationStatus:   model.TaskQueued,
		MemoryStatus:       model.LocalRuntimeMemoryPending,
	}}
	router := localRuntimeRouter(stub, false)

	body := bytes.NewBufferString(`{"model_key":"image-1","credential_ref":"cred-image","idempotency_key":"body-key","input":{"prompt":"draw"}}`)
	request := httptest.NewRequest(http.MethodPost, "/local-runtime/tasks", body)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Idempotency-Key", "header-key")
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != http.StatusAccepted {
		t.Fatalf("提交状态=%d body=%s", response.Code, response.Body.String())
	}
	if stub.submitUser != 7 || stub.submitKey != "header-key" || stub.submitReq.ModelKey != "image-1" ||
		stub.submitReq.CredentialRef != "cred-image" {
		t.Fatalf("提交参数未正确传给 service：%+v", stub)
	}

	response = httptest.NewRecorder()
	router.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/local-runtime/tasks", bytes.NewBufferString(`{}`)))
	if response.Code != http.StatusBadRequest || localRuntimeResponseCode(t, response) != errcode.ErrInvalidParams.Code {
		t.Fatalf("参数校验失败应为 400/10001，实际 %d body=%s", response.Code, response.Body.String())
	}

	large := `{"model_key":"image-1","input":{"prompt":"` + strings.Repeat("x", 256) + `"}}`
	request = httptest.NewRequest(http.MethodPost, "/local-runtime/tasks", bytes.NewBufferString(large))
	request.Header.Set("Content-Type", "application/json")
	response = httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != http.StatusBadRequest || localRuntimeResponseCode(t, response) != errcode.ErrTaskInput.Code {
		t.Fatalf("超限 JSON 应被 400/40006 拒绝，实际 %d body=%s", response.Code, response.Body.String())
	}

	stub.taskErr = errcode.ErrTaskNotFound
	response = httptest.NewRecorder()
	router.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/local-runtime/tasks/99", nil))
	if response.Code != http.StatusNotFound || localRuntimeResponseCode(t, response) != errcode.ErrTaskNotFound.Code {
		t.Fatalf("业务错误应为 404/40004，实际 %d body=%s", response.Code, response.Body.String())
	}
}

func TestLocalRuntimeSubmitCancellationStopsWork(t *testing.T) {
	started := make(chan struct{})
	exited := make(chan struct{})
	stub := &localRuntimeAPIStub{runSubmit: func(ctx context.Context, _ uint64, _ string, _ *model.LocalRuntimeSubmitReq) (*model.LocalRuntimeTaskView, error) {
		close(started)
		<-ctx.Done()
		close(exited)
		return nil, ctx.Err()
	}}
	requestCtx, cancel := context.WithCancel(context.Background())
	request := httptest.NewRequest(http.MethodPost, "/local-runtime/tasks",
		bytes.NewBufferString(`{"model_key":"image-1","input":{"prompt":"draw"}}`)).WithContext(requestCtx)
	request.Header.Set("Content-Type", "application/json")
	done := make(chan struct{})
	go func() {
		defer close(done)
		localRuntimeRouter(stub, false).ServeHTTP(httptest.NewRecorder(), request)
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
	if stub.submitUser != 7 {
		t.Fatalf("handler 未把捕获的用户 ID 传给 work：%d", stub.submitUser)
	}
}

func TestLocalRuntimeHandlerSignedAsset(t *testing.T) {
	stub := &localRuntimeAPIStub{assetBody: []byte("signed-body")}
	request := httptest.NewRequest(http.MethodGet, "/local-runtime/assets/42?token=abc.def", nil)
	response := httptest.NewRecorder()
	localRuntimeRouter(stub, true).ServeHTTP(response, request)
	if response.Code != http.StatusOK || response.Body.String() != "signed-body" {
		t.Fatalf("签名素材读取失败：%d %s", response.Code, response.Body.String())
	}
	if stub.getAssetID != 42 || stub.signedToken != "abc.def" {
		t.Fatalf("签名参数未透传：id=%d token=%q", stub.getAssetID, stub.signedToken)
	}
	if response.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("素材响应不能被共享缓存：%q", response.Header().Get("Cache-Control"))
	}
}

func localRuntimeResponseCode(t *testing.T, response *httptest.ResponseRecorder) int {
	t.Helper()
	var body struct {
		Code int `json:"code"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析响应失败：%v body=%s", err, response.Body.String())
	}
	return body.Code
}
