package service_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/handler"
	"video-canvas/internal/middleware"
	"video-canvas/internal/model"
	"video-canvas/internal/provider"
	"video-canvas/internal/service"
)

const localRuntimeHTTPImageURL = "https://cdn.invalid/http-result.png"

type localRuntimeHTTPEnvelope struct {
	Code int             `json:"code"`
	Data json.RawMessage `json:"data"`
}

func localRuntimeHTTPRouter(svc *service.LocalRuntimeService) http.Handler {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	h := handler.NewLocalRuntimeHandler(svc)
	auth := router.Group("/local-runtime", func(c *gin.Context) {
		c.Set(middleware.CtxUserIDKey, uint(7))
		c.Next()
	})
	auth.POST("/tasks", h.SubmitTask)
	auth.GET("/tasks/:id", h.GetTask)
	auth.GET("/assets/:id", h.GetAsset)
	return router
}

func localRuntimeHTTPJSON(
	t *testing.T,
	client *http.Client,
	method, url, idempotencyKey, body string,
	wantStatus int,
) (json.RawMessage, time.Duration) {
	t.Helper()
	var bodyReader io.Reader
	if body != "" {
		bodyReader = strings.NewReader(body)
	}
	request, err := http.NewRequest(method, url, bodyReader)
	if err != nil {
		t.Fatalf("创建 HTTP 请求失败：%v", err)
	}
	if body != "" {
		request.Header.Set("Content-Type", "application/json")
	}
	if idempotencyKey != "" {
		request.Header.Set("Idempotency-Key", idempotencyKey)
	}
	started := time.Now()
	response, err := client.Do(request)
	elapsed := time.Since(started)
	if err != nil {
		t.Fatalf("HTTP 请求失败：%v", err)
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("读取 HTTP 响应失败：%v", err)
	}
	if response.StatusCode != wantStatus {
		t.Fatalf("HTTP 状态=%d，期望=%d：%s", response.StatusCode, wantStatus, raw)
	}
	var envelope localRuntimeHTTPEnvelope
	if err := json.Unmarshal(raw, &envelope); err != nil {
		t.Fatalf("解析 HTTP 响应失败：%v body=%s", err, raw)
	}
	if envelope.Code != 0 {
		t.Fatalf("HTTP 业务失败：code=%d body=%s", envelope.Code, raw)
	}
	return envelope.Data, elapsed
}

func localRuntimeHTTPSubmit(
	t *testing.T,
	client *http.Client,
	baseURL, idempotencyKey string,
) (model.LocalRuntimeTaskView, time.Duration) {
	t.Helper()
	raw, elapsed := localRuntimeHTTPJSON(t, client, http.MethodPost,
		baseURL+"/local-runtime/tasks", idempotencyKey,
		`{"model_key":"image-1","credential_ref":"cred-image","input":{"prompt":"draw"}}`,
		http.StatusAccepted)
	var view model.LocalRuntimeTaskView
	if err := json.Unmarshal(raw, &view); err != nil {
		t.Fatalf("解析提交任务响应失败：%v body=%s", err, raw)
	}
	return view, elapsed
}

func localRuntimeHTTPGetTask(
	t *testing.T,
	client *http.Client,
	baseURL string,
	id uint64,
) model.LocalRuntimeTaskView {
	t.Helper()
	raw, _ := localRuntimeHTTPJSON(t, client, http.MethodGet,
		baseURL+"/local-runtime/tasks/"+strconv.FormatUint(id, 10), "", "", http.StatusOK)
	var view model.LocalRuntimeTaskView
	if err := json.Unmarshal(raw, &view); err != nil {
		t.Fatalf("解析任务响应失败：%v body=%s", err, raw)
	}
	return view
}

func localRuntimeHTTPWaitTask(
	t *testing.T,
	client *http.Client,
	baseURL string,
	id uint64,
	want func(model.LocalRuntimeTaskView) bool,
) model.LocalRuntimeTaskView {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		view := localRuntimeHTTPGetTask(t, client, baseURL, id)
		if want(view) {
			return view
		}
		if time.Now().After(deadline) {
			t.Fatalf("等待任务完成超时：%+v", view)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func localRuntimeHTTPGetAsset(
	t *testing.T,
	client *http.Client,
	baseURL string,
	id uint64,
) []byte {
	t.Helper()
	response, err := client.Get(baseURL + "/local-runtime/assets/" + strconv.FormatUint(id, 10))
	if err != nil {
		t.Fatalf("读取任务素材失败：%v", err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("读取素材正文失败：%v", err)
	}
	if response.StatusCode != http.StatusOK || response.Header.Get("Content-Type") != "image/png" {
		t.Fatalf("素材响应异常：status=%d type=%q body=%q",
			response.StatusCode, response.Header.Get("Content-Type"), body)
	}
	return body
}

func newLocalRuntimeHTTPBlockingEnv(t *testing.T) (*localRuntimeEnv, <-chan struct{}, func(), <-chan string) {
	t.Helper()
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseSubmit := func() {
		releaseOnce.Do(func() { close(release) })
	}
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, func(ctx context.Context, _ *provider.Snapshot, in provider.SubmitInput) (*provider.SubmitResult, error) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-release:
			return localRuntimeImmediate(provider.Output{
				Type: provider.OutputURL, URL: localRuntimeHTTPImageURL, MediaType: model.KindImage,
			})(ctx, nil, in)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	downloadURLs := make(chan string, 1)
	env.executor.downloadFn = func(_ context.Context, _ *provider.Snapshot, rawURL string) (*provider.Download, error) {
		downloadURLs <- rawURL
		return &provider.Download{
			Body: io.NopCloser(bytes.NewReader(localRuntimePNG)), ContentType: "image/png",
		}, nil
	}
	return env, started, releaseSubmit, downloadURLs
}

func TestLocalRuntimeAsyncHTTPSubmitAndAssetRoundTrip(t *testing.T) {
	env, started, releaseSubmit, downloadURLs := newLocalRuntimeHTTPBlockingEnv(t)
	server := httptest.NewServer(localRuntimeHTTPRouter(env.svc))
	defer server.Close()
	// defer 先解除上游阻塞；newLocalRuntimeEnv 注册的 svc.Close 会在其后等待任务退出。
	defer releaseSubmit()
	client := &http.Client{Timeout: 900 * time.Millisecond}

	first, elapsed := localRuntimeHTTPSubmit(t, client, server.URL, "http-idem-1")
	if elapsed >= 500*time.Millisecond {
		t.Fatalf("初始 HTTP 受理耗时 %s，超过 500ms", elapsed)
	}
	if first.ID == 0 || first.TaskRef == "" {
		t.Fatalf("初始受理没有稳定任务 ID：%+v", first)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("后台上游 Submit 未启动")
	}
	second, _ := localRuntimeHTTPSubmit(t, client, server.URL, "http-idem-1")
	if second.ID != first.ID || second.TaskRef != first.TaskRef {
		t.Fatalf("重复 HTTP 提交没有复用任务：first=%+v second=%+v", first, second)
	}
	if submits, _, _ := env.executor.counts(); submits != 1 {
		t.Fatalf("重复 HTTP 提交调用了 %d 次上游", submits)
	}
	inProgress := localRuntimeHTTPGetTask(t, client, server.URL, first.ID)
	if inProgress.Status != model.TaskRunning || model.IsTerminalStatus(inProgress.Status) {
		t.Fatalf("上游阻塞期间应看到进行中任务：%+v", inProgress)
	}

	releaseSubmit()
	completed := localRuntimeHTTPWaitTask(t, client, server.URL, first.ID, func(view model.LocalRuntimeTaskView) bool {
		return view.Status == model.TaskSucceeded && view.GenerationStatus == model.LocalRuntimeGenerationSucceeded
	})
	if len(completed.Outputs) != 1 || completed.Outputs[0].AssetID == 0 ||
		!strings.Contains(completed.Outputs[0].URL, "/api/v1/local-runtime/assets/") {
		t.Fatalf("GET 领取后没有素材产物：%+v", completed)
	}
	if submits, _, downloads := env.executor.counts(); submits != 1 || downloads != 1 {
		t.Fatalf("后台提交与领取次数错误：submit=%d download=%d", submits, downloads)
	}
	select {
	case downloadURL := <-downloadURLs:
		if downloadURL != localRuntimeHTTPImageURL {
			t.Fatalf("下载地址不匹配：%q", downloadURL)
		}
	case <-time.After(time.Second):
		t.Fatal("没有调用 fake Download")
	}
	body := localRuntimeHTTPGetAsset(t, client, server.URL, completed.Outputs[0].AssetID)
	if !bytes.Equal(body, localRuntimePNG) {
		t.Fatalf("HTTP 读取到的素材正文不一致：%q", body)
	}
}
