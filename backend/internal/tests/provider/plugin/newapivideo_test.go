package plugin_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/provider/plugin"
	"video-canvas/internal/provider/pluginmeta"
	"video-canvas/internal/provider/pluginrunner"
	"video-canvas/plugins"
)

// newAPIVideoEnv 用真实 runner 预检并装载内置 new-api-video.js（华龙网关方言），元数据取自预检结果。
type newAPIVideoEnv struct {
	exec *plugin.Executor
	meta *pluginmeta.Meta
	sha  string
}

func newNewAPIVideoEnv(t *testing.T, mod func(*plugin.Options)) *newAPIVideoEnv {
	t.Helper()
	src, err := plugins.Source("new-api-video")
	if err != nil {
		t.Fatal(err)
	}
	code := string(src)
	runner := plugin.NewInProcessRunnerClient(pluginrunner.NewServer(pluginrunner.Options{}).Handler())
	pre, err := runner.Precheck(context.Background(), code)
	if err != nil {
		t.Fatal(err)
	}
	if !pre.OK {
		t.Fatalf("内置 new-api-video.js 预检没有通过：%+v", pre.Issues)
	}
	meta, err := pluginmeta.Parse(pre.Meta)
	if err != nil {
		t.Fatal(err)
	}
	assets := &fakeAssets{userID: 9, files: map[uint64][]byte{1: []byte("a"), 2: []byte("b"), 3: []byte("c")}}
	opts := plugin.Options{
		Runner: runner, Codes: codeStore{"code": code}, Secrets: secretResolver{value: "nv-key"},
		Assets: assets, IPAllowed: allowLoopback,
	}
	if mod != nil {
		mod(&opts)
	}
	return &newAPIVideoEnv{exec: plugin.New(opts), meta: meta, sha: pre.SHA256}
}

func (e *newAPIVideoEnv) snapshot(baseURL string) *provider.Snapshot {
	return &provider.Snapshot{
		Model: provider.ModelSnapshot{Key: "m", Kind: "video", UpstreamModel: "grok-imagine-video", Capabilities: newAPIVideoCaps()},
		Channel: provider.ChannelSnapshot{
			Key: "hualong-main", PluginKey: "new-api-video", PluginVersionID: 1, BaseURL: baseURL,
		},
		Plugin:          provider.PluginSnapshot{Key: "new-api-video", Version: e.meta.Version, SHA256: e.sha, Meta: *e.meta},
		ModelRevisionID: 1,
	}
}

// newAPIVideoCaps 是网关侧视频模型的能力：文生、图生（首帧 / 首尾帧），时长 5–30 秒。
func newAPIVideoCaps() modelcfg.Capabilities {
	minSec, maxSec := 5, 30
	return modelcfg.Capabilities{
		Ops: []string{modelcfg.OpT2V, modelcfg.OpI2V, modelcfg.OpOmni},
		Refs: modelcfg.Refs{
			Image: modelcfg.RefSpec{On: true, Max: 30, MaxMB: 10},
		},
		Prompt: modelcfg.PromptSpec{MaxLength: 10000},
		Params: modelcfg.ParamSet{
			{Name: "duration", ParamField: modelcfg.ParamField{Type: modelcfg.ParamNumber, Label: "时长", Open: true, Min: &minSec, Max: &maxSec, Default: 5.0}},
			{Name: "aspect_ratio", ParamField: modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "画幅", Open: true, Options: []any{"16:9", "9:16"}, Default: "16:9"}},
			{Name: "resolution", ParamField: modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "分辨率", Open: true, Options: []any{"480p", "720p", "1080p"}, Default: "720p"}},
		},
	}
}

const newAPIVideoRefURL = "https://cdn.example.com/a.png" // fakeAssets 把所有素材都解析成这个签名地址

// newAPIVideoUpstream 模拟网关的视频接口：记录每次请求的方法、路径、鉴权、请求体。
func newAPIVideoUpstream(t *testing.T, handler func(w http.ResponseWriter, r *http.Request, body map[string]any)) (*httptest.Server, *fakeNewAPI) {
	t.Helper()
	up := &fakeNewAPI{handler: handler}
	srv := httptest.NewServer(up)
	t.Cleanup(srv.Close)
	return srv, up
}

func newAPIVideoJSON(body string) func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
	return func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}
}

func TestNewAPIVideoPrecheckAndMeta(t *testing.T) {
	env := newNewAPIVideoEnv(t, nil)
	if env.meta.Key != "new-api-video" || env.meta.Version != "2.0.0" || env.meta.Auth.Type != pluginmeta.AuthBearer || env.meta.Vendor != "new-api" {
		t.Fatalf("meta 不符合预期：%+v", env.meta)
	}
	if ep, ok := env.meta.Endpoint("video"); !ok || ep.Mode != pluginmeta.ModeAsync || ep.Method != "POST" || ep.Path != "/v1/videos" {
		t.Fatalf("video 应是 async POST /v1/videos：%+v", ep)
	}
	for _, kind := range []string{"text", "image", "audio"} {
		if _, ok := env.meta.Endpoint(kind); ok {
			t.Fatalf("不应声明 %s", kind)
		}
	}
}

// 文生视频：duration 是数字秒；resolution / aspect_ratio 是顶层键（网关直接解析，不进 metadata）。
func TestNewAPIVideoSubmitTextToVideo(t *testing.T) {
	srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"nv_1","status":"queued"}`))
	env := newNewAPIVideoEnv(t, nil)
	sub, err := env.exec.Submit(context.Background(), env.snapshot(srv.URL), provider.SubmitInput{
		Task: provider.TaskRef{ID: 1, UserID: 9},
		Input: map[string]any{"prompt": "海边日落", "op": "t2v", "duration": float64(10), "aspect_ratio": "16:9",
			"resolution": "720p"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if sub.ProviderTaskID != "nv_1" || sub.Immediate != nil {
		t.Fatalf("提交结果不符：%+v", sub)
	}
	got := up.last()
	if got.Method != "POST" || got.Path != "/v1/videos" || got.Auth != "Bearer nv-key" {
		t.Fatalf("上游请求不符：%+v", got)
	}
	b := got.Body
	if b["model"] != "grok-imagine-video" || b["prompt"] != "海边日落" || b["duration"] != float64(10) {
		t.Fatalf("请求体不符：%v", b)
	}
	if b["resolution"] != "720p" || b["aspect_ratio"] != "16:9" {
		t.Fatalf("resolution / aspect_ratio 应是顶层键：%v", b)
	}
	for _, k := range []string{"seconds", "metadata", "images", "generate_audio"} {
		if _, ok := b[k]; ok {
			t.Fatalf("不应有 %s：%v", k, b)
		}
	}
}

// 图生视频：参考图放顶层 images（OpenAI image_url 形状），多余的 videos / audios 素材被忽略（网关视频接口不收）。
func TestNewAPIVideoSubmitImageRefs(t *testing.T) {
	srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"nv_2"}`))
	env := newNewAPIVideoEnv(t, nil)
	_, err := env.exec.Submit(context.Background(), env.snapshot(srv.URL), provider.SubmitInput{
		Task: provider.TaskRef{ID: 2, UserID: 9},
		Input: map[string]any{
			"prompt": "两个人在跳舞", "op": "i2v", "duration": float64(15),
			"images": []uint64{1, 2}, "videos": []uint64{3}, "audios": []uint64{1},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	b := up.last().Body
	if b["duration"] != float64(15) {
		t.Fatalf("duration 应是数字 15：%#v", b["duration"])
	}
	images, _ := b["images"].([]any)
	if len(images) != 2 {
		t.Fatalf("顶层 images 应有 2 张参考图：%v", b["images"])
	}
	for i, item := range images {
		m, _ := item.(map[string]any)
		inner, _ := m["image_url"].(map[string]any)
		if inner["url"] != newAPIVideoRefURL {
			t.Fatalf("第 %d 张图的签名地址不符：%v", i, item)
		}
	}
	for _, k := range []string{"videos", "audios", "metadata"} {
		if _, ok := b[k]; ok {
			t.Fatalf("不应有 %s：%v", k, b)
		}
	}
}

// 任务 id：网关透传不同上游的响应，id 提取顺序与网关一致。
func TestNewAPIVideoTaskIDShapes(t *testing.T) {
	cases := []struct {
		name string
		body string
		id   string
	}{
		{"顶层 id（xAI 风格）", `{"id":"xai_1"}`, "xai_1"},
		{"顶层 request_id", `{"request_id":"req_1"}`, "req_1"},
		{"data.id（Seedance 风格）", `{"data":{"id":"sd_1"}}`, "sd_1"},
		{"video.request_id", `{"video":{"request_id":"vr_1"}}`, "vr_1"},
	}
	env := newNewAPIVideoEnv(t, nil)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, _ := newAPIVideoUpstream(t, newAPIVideoJSON(tc.body))
			sub, err := env.exec.Submit(context.Background(), env.snapshot(srv.URL), provider.SubmitInput{
				Task: provider.TaskRef{ID: 1, UserID: 9}, Input: map[string]any{"prompt": "x"},
			})
			if err != nil {
				t.Fatal(err)
			}
			if sub.ProviderTaskID != tc.id {
				t.Fatalf("任务 id 应是 %s：%+v", tc.id, sub)
			}
		})
	}
}

// 轮询：queued -> in_progress（带进度）-> done（xAI 方言）；done 先返回 running 并记 ready，
// 再取 /v1/videos/generations/{id}/content 落库成 video 素材。
func TestNewAPIVideoQueryLifecycle(t *testing.T) {
	var polls int
	up := &fakeNewAPI{}
	up.handler = func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch r.URL.Path {
		case "/v1/videos/generations/nv_1/content":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write([]byte("MP4DATA"))
		case "/v1/videos/generations/nv_1":
			polls++
			w.Header().Set("Content-Type", "application/json")
			switch polls {
			case 1:
				_, _ = w.Write([]byte(`{"id":"nv_1","status":"queued","progress":0}`))
			case 2:
				_, _ = w.Write([]byte(`{"id":"nv_1","status":"in_progress","progress":42}`))
			default:
				_, _ = w.Write([]byte(`{"status":"done","video":{"url":"https://upstream.example/v.mp4"}}`))
			}
		default:
			http.NotFound(w, r)
		}
	}
	srv := httptest.NewServer(up)
	defer srv.Close()

	saver := &fakeSaver{}
	env := newNewAPIVideoEnv(t, func(o *plugin.Options) { o.Saver = saver })
	snap := env.snapshot(srv.URL)
	ref := provider.TaskRef{ID: 3, UserID: 9, ProviderTaskID: "nv_1"}

	q1, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || q1.Status != provider.StatusQueued {
		t.Fatalf("第一次应是排队：%+v %v", q1, err)
	}
	q2, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || q2.Status != provider.StatusRunning || q2.Progress == nil || *q2.Progress != 42 {
		t.Fatalf("第二次应是进行中 42%%：%+v %v", q2, err)
	}
	q3, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || q3.Status != provider.StatusRunning {
		t.Fatalf("done 的第一轮应先返回 running：%+v %v", q3, err)
	}
	ref.State = q3.State
	q4, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || q4.Status != provider.StatusSucceeded || len(q4.Outputs) != 1 {
		t.Fatalf("第四次应取到内容并成功：%+v %v", q4, err)
	}
	if out := q4.Outputs[0]; out.Type != provider.OutputAsset || out.AssetID != 77 || out.MediaType != "video" {
		t.Fatalf("产物应是落库的 video 素材：%+v", out)
	}
	if got := up.last(); got.Path != "/v1/videos/generations/nv_1/content" || got.Auth != "Bearer nv-key" {
		t.Fatalf("取内容请求不符：%+v", got)
	}
	if saver.body != "MP4DATA" || saver.got.Kind != "video" || saver.got.UserID != 9 {
		t.Fatalf("二进制应按 video 落库：%+v %q", saver.got, saver.body)
	}
}

// 失败：上游报 failed 与错误码 / 文案，按审核 / 额度 / 其它分类；缺字段的怪响应不崩。
func TestNewAPIVideoQueryFailedAndOddBodies(t *testing.T) {
	cases := []struct {
		name, body string
		status     string
		class      provider.ErrorClass
	}{
		{"审核拦截", `{"status":"failed","error":{"code":"moderation_blocked","message":"blocked by moderation"}}`, provider.StatusFailed, provider.ClassModeration},
		{"余额不足", `{"status":"failed","error":{"message":"insufficient balance"}}`, provider.StatusFailed, provider.ClassProviderBalance},
		{"其它失败", `{"status":"failed","error":{"message":"renderer crashed"}}`, provider.StatusFailed, provider.ClassTerminal},
		{"失败无原因", `{"status":"failed"}`, provider.StatusFailed, provider.ClassTerminal},
		{"没有状态", `{}`, provider.StatusQueued, ""},
		{"未知状态", `{"status":"weird"}`, provider.StatusQueued, ""},
	}
	env := newNewAPIVideoEnv(t, nil)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, _ := newAPIVideoUpstream(t, newAPIVideoJSON(tc.body))
			q, err := env.exec.Query(context.Background(), env.snapshot(srv.URL), provider.TaskRef{ID: 1, ProviderTaskID: "x"})
			if err != nil {
				t.Fatal(err)
			}
			if q.Status != tc.status || q.ErrorClass != tc.class || (tc.status == provider.StatusFailed && q.ErrorMessage == "") {
				t.Fatalf("结果不符：%+v", q)
			}
		})
	}
}

// HTTP 非 2xx 的分类：网关的 400 要把上游错误码和原文带出来（不能被默认规则吞成“平台繁忙”）；
// 余额 / 审核 / 限流 / 5xx 的分类不变。
func TestNewAPIVideoClassifyHTTPErrors(t *testing.T) {
	cases := []struct {
		name    string
		status  int
		body    string
		class   provider.ErrorClass
		code    string
		message string
	}{
		{"网关参数校验失败", 400, `{"code":"invalid_request_error","message":"duration must be a number","data":null}`,
			provider.ClassTerminal, "invalid_request_error", "duration must be a number"},
		{"error 对象里的 4xx", 400, `{"error":{"code":"invalid_resolution","message":"invalid resolution"}}`,
			provider.ClassTerminal, "invalid_resolution", "invalid resolution"},
		{"额度用尽", 429, `{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}`, provider.ClassProviderBalance, "", ""},
		{"审核拒绝", 400, `{"error":{"code":"moderation_blocked","message":"blocked"}}`, provider.ClassModeration, "", ""},
		{"限流重试", 429, `{"error":{"message":"Rate limit reached"}}`, provider.ClassRetryable, "", ""},
		{"上游 5xx 重试", 503, `bad gateway`, provider.ClassRetryable, "", ""},
		{"5xx 带 JSON 也重试", 502, `{"code":"upstream_error","message":"bad gateway"}`, provider.ClassRetryable, "", ""},
	}
	env := newNewAPIVideoEnv(t, nil)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, _ := newAPIVideoUpstream(t, func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			})
			_, err := env.exec.Submit(context.Background(), env.snapshot(srv.URL), provider.SubmitInput{
				Task: provider.TaskRef{ID: 1, UserID: 9}, Input: map[string]any{"prompt": "x"},
			})
			if err == nil || provider.ClassOf(err) != tc.class {
				t.Fatalf("分类应是 %s：%v", tc.class, err)
			}
			if tc.code != "" && provider.CodeOf(err) != tc.code {
				t.Fatalf("错误码应是 %s：%v", tc.code, err)
			}
			var pe *provider.Error
			if tc.message != "" && (!errors.As(err, &pe) || pe.Message != tc.message) {
				t.Fatalf("应带出上游原文 %q：%v", tc.message, err)
			}
		})
	}
}
