package plugin_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/provider/plugin"
	"video-canvas/internal/provider/pluginmeta"
	"video-canvas/internal/provider/pluginproto"
	"video-canvas/internal/provider/pluginrunner"
	"video-canvas/plugins"
)

// newAPIVideoEnv 用真实 runner 预检并装载内置 new-api-video.js（华龙网关方言），元数据取自预检结果。
type newAPIVideoEnv struct {
	exec   *plugin.Executor
	meta   *pluginmeta.Meta
	sha    string
	runner plugin.RunnerClient
	code   string
}

func newNewAPIVideoEnv(t *testing.T, mod func(*plugin.Options)) *newAPIVideoEnv {
	t.Helper()
	return newNewAPIVideoEnvBySource(t, "new-api-video", mod)
}

// newNewAPIVideoV3Env 装载统一接口 3.0.0，文件名 new-api-video-v3.js，meta.key 仍保持 new-api-video。
func newNewAPIVideoV3Env(t *testing.T, mod func(*plugin.Options)) *newAPIVideoEnv {
	t.Helper()
	return newNewAPIVideoEnvBySource(t, "new-api-video-v3", mod)
}

func newNewAPIVideoEnvBySource(t *testing.T, source string, mod func(*plugin.Options)) *newAPIVideoEnv {
	t.Helper()
	src, err := plugins.Source(source)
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
		t.Fatalf("内置 %s.js 预检没有通过：%+v", source, pre.Issues)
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
	return &newAPIVideoEnv{exec: plugin.New(opts), meta: meta, sha: pre.SHA256, runner: runner, code: code}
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

// callHook 装载当前插件后直接调用一个钩子，用于验证宿主规范化之前的插件输出。
func (e *newAPIVideoEnv) callHook(t *testing.T, hook string, args ...any) json.RawMessage {
	t.Helper()
	ctx := context.Background()
	loaded, err := e.runner.Load(ctx, e.sha, e.code)
	if err != nil || loaded == nil || !loaded.OK || loaded.Error != nil {
		t.Fatalf("装载插件失败：%+v %v", loaded, err)
	}
	rawArgs := make([]json.RawMessage, 0, len(args))
	for _, arg := range args {
		raw, err := json.Marshal(arg)
		if err != nil {
			t.Fatal(err)
		}
		rawArgs = append(rawArgs, raw)
	}
	resp, err := e.runner.Call(ctx, e.sha, hook, rawArgs, time.Second)
	if err != nil || resp == nil || resp.Error != nil {
		t.Fatalf("调用钩子 %s 失败：%+v %v", hook, resp, err)
	}
	return resp.Result
}

// newAPIVideoCaps 是网关侧视频模型的能力：文生、图生（首帧 / 首尾帧）、全能参考，时长 5–30 秒。
func newAPIVideoCaps() modelcfg.Capabilities {
	minSec, maxSec := 5, 30
	return modelcfg.Capabilities{
		Ops: []string{modelcfg.OpT2V, modelcfg.OpI2V, modelcfg.OpOmni, modelcfg.OpFlf},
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
	if env.meta.Key != "new-api-video" || env.meta.Version != "2.3.0" || env.meta.Auth.Type != pluginmeta.AuthBearer || env.meta.Vendor != "new-api" {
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

// 华龙当前只确认 duration / resolution / aspect_ratio / images 这几个视频字段。
// 官方 xAI 文档里的首尾帧、关键帧、参考音频和音频开关不能被当前插件静默丢弃。
func TestNewAPIVideoSubmitRejectsUnsupportedInputs(t *testing.T) {
	cases := []struct {
		name  string
		input map[string]any
	}{
		{"首帧", map[string]any{"first_frame": "input:images.0"}},
		{"尾帧", map[string]any{"last_frame": "input:images.1"}},
		{"关键帧", map[string]any{"keyframes": []any{map[string]any{"timestamp_s": 1, "image": "input:images.0"}}}},
		{"参考图别名", map[string]any{"reference_images": []any{"input:images.0"}}},
		{"参考音频", map[string]any{"reference_audios": []any{"input:audios.0"}}},
		{"音频开关", map[string]any{"generate_audio": false}},
		{"视频参考", map[string]any{"videos": []uint64{3}}},
		{"音频素材", map[string]any{"audios": []uint64{1}}},
		{"旧元数据", map[string]any{"metadata": map[string]any{"content": []any{"x"}}}},
		{"未知参数", map[string]any{"camera_motion": "pan"}},
		{"原型键参数", map[string]any{"constructor": "must-not-pass"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"should_not_submit"}`))
			e := newNewAPIVideoEnv(t, nil)
			input := map[string]any{"prompt": "测试", "op": "omni"}
			for key, value := range tc.input {
				input[key] = value
			}
			_, err := e.exec.Submit(context.Background(), e.snapshot(srv.URL), provider.SubmitInput{
				Task: provider.TaskRef{ID: 1, UserID: 9}, Input: input,
			})
			if err == nil {
				t.Fatalf("%s 未被明确拒绝，上游请求：%+v", tc.name, up.last())
			}
			if !strings.Contains(err.Error(), fieldName(tc.input)) {
				t.Fatalf("%s 的拒绝原因应包含字段名 %q：%v", tc.name, fieldName(tc.input), err)
			}
			if len(up.requests) != 0 {
				t.Fatalf("%s 应在收费提交前拒绝，实际请求：%+v", tc.name, up.requests)
			}
		})
	}
}

func TestNewAPIVideoSubmitRejectsOperationMediaMismatch(t *testing.T) {
	cases := []struct {
		name  string
		input map[string]any
	}{
		{"文生视频不能带图", map[string]any{"prompt": "没有首帧的文生视频", "op": "t2v", "images": []uint64{1}}},
		{"图生视频必须有图", map[string]any{"prompt": "缺少首帧", "op": "i2v"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"should_not_submit"}`))
			e := newNewAPIVideoEnv(t, nil)
			_, err := e.exec.Submit(context.Background(), e.snapshot(srv.URL), provider.SubmitInput{
				Task: provider.TaskRef{ID: 2, UserID: 9}, Input: tc.input,
			})
			if err == nil {
				t.Fatalf("%s 未被明确拒绝，上游请求：%+v", tc.name, up.last())
			}
			if len(up.requests) != 0 {
				t.Fatalf("%s 应在提交前拒绝，实际请求：%+v", tc.name, up.requests)
			}
		})
	}
}

func fieldName(input map[string]any) string {
	for key := range input {
		return key
	}
	return ""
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

// 图生视频：真实签名地址放在 images[].url，网关与上游均要求扁平字符串，不能嵌套 image_url.url。
func TestNewAPIVideoSubmitImageRefs(t *testing.T) {
	srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"nv_2"}`))
	env := newNewAPIVideoEnv(t, nil)
	_, err := env.exec.Submit(context.Background(), env.snapshot(srv.URL), provider.SubmitInput{
		Task: provider.TaskRef{ID: 2, UserID: 9},
		Input: map[string]any{
			"prompt": "两个人在跳舞", "op": "i2v", "duration": float64(15),
			"images": []uint64{1, 2},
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
		if m["url"] != newAPIVideoRefURL {
			t.Fatalf("第 %d 张图的签名地址不符：%v", i, item)
		}
		if _, nested := m["image_url"]; nested {
			t.Fatalf("第 %d 张图不能使用网关不支持的嵌套 image_url：%v", i, item)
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

// 在途任务必须继续使用提交时冻结的 Key；多轮轮询和最终取片都不能重新提交收费任务。
func TestNewAPIVideoQueryLifecycleUsesFrozenKeyAndNeverResubmits(t *testing.T) {
	const frozenName = "user-gwkey:9:frozen-video"
	keys := mapSecrets{
		"user-gwkey:9":              "rotated-current-key",
		"user-gwkey:9:frozen-video": "original-video-key",
	}
	env := newNewAPIVideoEnv(t, func(o *plugin.Options) {
		o.UseCallerKey = true
		o.Secrets = keys
		o.Saver = &fakeSaver{}
	})
	var mu sync.Mutex
	var requests []recordedRequest
	up := &fakeNewAPI{}
	up.handler = func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		mu.Lock()
		requests = append(requests, recordedRequest{
			Method: r.Method, Path: r.URL.Path, Auth: r.Header.Get("Authorization"), Body: body,
		})
		mu.Unlock()
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/videos":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"frozen-task"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/videos/generations/frozen-task":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"done","video":{"url":"https://upstream.example/frozen.mp4"}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/videos/generations/frozen-task/content":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write([]byte("FROZEN-MP4"))
		default:
			http.NotFound(w, r)
		}
	}
	srv := httptest.NewServer(up)
	t.Cleanup(srv.Close)

	snap := env.snapshot(srv.URL)
	ref := provider.TaskRef{ID: 3, UserID: 9, UserSecretName: frozenName}
	sub, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
		Task: ref, Input: map[string]any{"prompt": "冻结密钥", "op": "t2v"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ref.ProviderTaskID = sub.ProviderTaskID

	done, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || done.Status != provider.StatusRunning {
		t.Fatalf("完成态应先进入取片阶段：%+v %v", done, err)
	}
	ref.State = done.State
	finished, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || finished.Status != provider.StatusSucceeded {
		t.Fatalf("取片后应成功：%+v %v", finished, err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 3 {
		t.Fatalf("提交后只应有一次状态查询和一次取片，实际请求：%+v", requests)
	}
	if requests[0].Method != http.MethodPost || requests[0].Path != "/v1/videos" {
		t.Fatalf("第一次请求应为唯一一次提交：%+v", requests[0])
	}
	for index, request := range requests {
		if request.Auth != "Bearer original-video-key" {
			t.Fatalf("第 %d 次请求没有使用冻结 Key：%+v", index+1, request)
		}
	}
	for _, request := range requests[1:] {
		if request.Method != http.MethodGet || !strings.Contains(request.Path, "frozen-task") {
			t.Fatalf("轮询/取片必须复用 provider 任务 id：%+v", request)
		}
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

// snapshotWithSettings 按协议设置项构造快照：dialect 决定素材字段写成哪种方言。
func (e *newAPIVideoEnv) snapshotWithSettings(baseURL string, settings map[string]any) *provider.Snapshot {
	snap := e.snapshot(baseURL)
	snap.Channel.Settings = settings
	return snap
}

// 协议设置项：素材传输格式 as 之外，新增接口方言 dialect（jws = images 数组，默认；jws-full = 完整接口；xai = image / last_frame / reference_images）。
func TestNewAPIVideoMetaDialectSetting(t *testing.T) {
	env := newNewAPIVideoEnv(t, nil)
	field, ok := env.meta.ChannelSettings.Get("dialect")
	if !ok {
		t.Fatalf("缺少 dialect 协议设置项：%+v", env.meta.ChannelSettings)
	}
	if field.Type != "enum" || field.Default != "jws" || len(field.Options) != 3 {
		t.Fatalf("dialect 应是 jws / jws-full / xai 的枚举，默认 jws：%+v", field)
	}
	if _, ok := env.meta.ChannelSettings.Get("as"); !ok {
		t.Fatal("缺少 as 协议设置项")
	}
}

// xAI 方言（grok-imagine-video 系列）：图生用 image（首帧），没有 images 字段；参考图用 reference_images。
func TestNewAPIVideoXAITextImageAndReferenceImages(t *testing.T) {
	cases := []struct {
		name  string
		input map[string]any
		check func(t *testing.T, b map[string]any)
	}{
		{"图生：image 是首帧", map[string]any{"prompt": "让这张图动起来", "op": "i2v", "images": []uint64{1}},
			func(t *testing.T, b map[string]any) {
				image, _ := b["image"].(map[string]any)
				if image["url"] != newAPIVideoRefURL {
					t.Fatalf("image.url 应是签名地址：%v", b["image"])
				}
				for _, k := range []string{"images", "reference_images", "last_frame"} {
					if _, ok := b[k]; ok {
						t.Fatalf("不应有 %s：%v", k, b)
					}
				}
			}},
		{"全能参考：reference_images 按顺序", map[string]any{"prompt": "穿上这件衣服", "op": "omni", "images": []uint64{2, 1}},
			func(t *testing.T, b map[string]any) {
				refs, _ := b["reference_images"].([]any)
				if len(refs) != 2 {
					t.Fatalf("reference_images 应有 2 张：%v", b)
				}
				for i, item := range refs {
					m, _ := item.(map[string]any)
					if m["url"] != newAPIVideoRefURL {
						t.Fatalf("第 %d 张参考图地址不符：%v", i, item)
					}
				}
				for _, k := range []string{"images", "image", "last_frame"} {
					if _, ok := b[k]; ok {
						t.Fatalf("不应有 %s：%v", k, b)
					}
				}
			}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"request_id":"xai_1","status":"pending"}`))
			env := newNewAPIVideoEnv(t, nil)
			snap := env.snapshotWithSettings(srv.URL, map[string]any{"as": "url", "dialect": "xai"})
			snap.Model.UpstreamModel = "grok-imagine-video-1.5"
			if _, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
				Task: provider.TaskRef{ID: 3, UserID: 9}, Input: tc.input,
			}); err != nil {
				t.Fatal(err)
			}
			if got := up.last(); got.Path != "/v1/videos" || got.Body["model"] != "grok-imagine-video-1.5" {
				t.Fatalf("上游请求不符：%+v", got)
			}
			tc.check(t, up.last().Body)
		})
	}
}

// 首尾帧（xAI 方言）：第 1 张是 image 首帧，第 2 张是 last_frame 尾帧；数量不是 2 的在提交前拒绝。
func TestNewAPIVideoXAIFirstLastFrame(t *testing.T) {
	srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"request_id":"xai_flf","status":"pending"}`))
	env := newNewAPIVideoEnv(t, nil)
	snap := env.snapshotWithSettings(srv.URL, map[string]any{"as": "url", "dialect": "xai"})
	snap.Model.UpstreamModel = "grok-imagine-video-1.5"
	if _, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
		Task:  provider.TaskRef{ID: 4, UserID: 9},
		Input: map[string]any{"prompt": "从首帧过渡到尾帧", "op": "flf", "images": []uint64{1, 2}},
	}); err != nil {
		t.Fatal(err)
	}
	b := up.last().Body
	if first, _ := b["image"].(map[string]any); first["url"] != newAPIVideoRefURL {
		t.Fatalf("image 应是首帧签名地址：%v", b)
	}
	if last, _ := b["last_frame"].(map[string]any); last["url"] != newAPIVideoRefURL {
		t.Fatalf("last_frame 应是尾帧签名地址：%v", b)
	}
	for _, k := range []string{"images", "reference_images"} {
		if _, ok := b[k]; ok {
			t.Fatalf("首尾帧不应有 %s：%v", k, b)
		}
	}

	for name, images := range map[string][]uint64{"一张图": {1}, "三张图": {1, 2, 3}} {
		t.Run(name, func(t *testing.T) {
			srv2, up2 := newAPIVideoUpstream(t, newAPIVideoJSON(`{"request_id":"nope"}`))
			_, err := env.exec.Submit(context.Background(), env.snapshotWithSettings(srv2.URL, map[string]any{"as": "url", "dialect": "xai"}), provider.SubmitInput{
				Task:  provider.TaskRef{ID: 6, UserID: 9},
				Input: map[string]any{"prompt": "首尾帧", "op": "flf", "images": images},
			})
			// 宿主先按能力校验（首尾帧恰好 2 张），到不了插件；插件里同一规则是第二道闸
			if err == nil {
				t.Fatalf("首尾帧 %d 张图应在提交前拒绝", len(images))
			}
			if len(up2.requests) != 0 {
				t.Fatalf("应在提交前拒绝，实际请求：%+v", up2.requests)
			}
		})
	}
}

// JWS 标准方言（Muse / Seedance）没有首尾帧字段：能力里勾了 flf 也必须在提交前明确拒绝，不能悄悄降成图生。
func TestNewAPIVideoJWSRejectsFirstLastFrame(t *testing.T) {
	srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"should_not_submit"}`))
	env := newNewAPIVideoEnv(t, nil)
	_, err := env.exec.Submit(context.Background(), env.snapshot(srv.URL), provider.SubmitInput{
		Task:  provider.TaskRef{ID: 5, UserID: 9},
		Input: map[string]any{"prompt": "首尾帧", "op": "flf", "images": []uint64{1, 2}},
	})
	if err == nil || !strings.Contains(err.Error(), "首尾帧") {
		t.Fatalf("JWS 方言应明确拒绝首尾帧，实际：%v", err)
	}
	if len(up.requests) != 0 {
		t.Fatalf("应在提交前拒绝，实际请求：%+v", up.requests)
	}
}

// jws-full 方言（Seedance 系完整接口）：能力里开了参考视频 / 音频，提交时把它们写成顶层字符串数组并显式写 mode。
func newAPIVideoJWSFullSnapshot(env *newAPIVideoEnv, baseURL string) *provider.Snapshot {
	snap := env.snapshotWithSettings(baseURL, map[string]any{"as": "url", "dialect": "jws-full"})
	snap.Model.UpstreamModel = "Seedance 2.5 ·原生过脸"
	snap.Model.Capabilities = newAPIVideoCaps()
	snap.Model.Capabilities.Refs = modelcfg.Refs{
		Image: modelcfg.RefSpec{On: true, Max: 30, MaxMB: 10},
		Video: modelcfg.RefSpec{On: true, Max: 10, MaxMB: 50},
		Audio: modelcfg.RefSpec{On: true, Max: 3, MaxMB: 50},
	}
	return snap
}

func refURLStrings(t *testing.T, value any) []string {
	t.Helper()
	items, _ := value.([]any)
	out := make([]string, 0, len(items))
	for i, item := range items {
		s, ok := item.(string)
		if !ok {
			t.Fatalf("第 %d 项应是字符串地址，实际 %T：%v", i, item, item)
		}
		out = append(out, s)
	}
	return out
}

func TestNewAPIVideoJWSFullWritesReferenceMediaAndMode(t *testing.T) {
	cases := []struct {
		name  string
		input map[string]any
		check func(t *testing.T, b map[string]any)
	}{
		{"全能参考带视频：reference-video，视频 / 音频 / 图片都在顶层", map[string]any{
			"prompt": "参考视频里的人物跟着音频说话", "op": "omni", "duration": float64(5), "resolution": "720p",
			"images": []uint64{1}, "videos": []uint64{2}, "audios": []uint64{3},
		}, func(t *testing.T, b map[string]any) {
			if b["mode"] != "reference-video" {
				t.Fatalf("mode 应是 reference-video：%v", b)
			}
			if got := refURLStrings(t, b["video_urls"]); len(got) != 1 || got[0] != newAPIVideoRefURL {
				t.Fatalf("video_urls 应是签名地址字符串数组：%v", b["video_urls"])
			}
			if got := refURLStrings(t, b["audio_urls"]); len(got) != 1 || got[0] != newAPIVideoRefURL {
				t.Fatalf("audio_urls 应是签名地址字符串数组：%v", b["audio_urls"])
			}
			images, _ := b["images"].([]any)
			if len(images) != 1 {
				t.Fatalf("images 应仍有 1 张：%v", b)
			}
			for _, k := range []string{"image", "reference_images", "last_frame"} {
				if _, ok := b[k]; ok {
					t.Fatalf("不应有 xai 方言的 %s：%v", k, b)
				}
			}
		}},
		{"全能参考只有音频 + 一张图：reference-audio", map[string]any{
			"prompt": "跟着音频说话", "op": "omni", "images": []uint64{1}, "audios": []uint64{3},
		}, func(t *testing.T, b map[string]any) {
			if b["mode"] != "reference-audio" || len(refURLStrings(t, b["audio_urls"])) != 1 {
				t.Fatalf("应是 reference-audio + audio_urls：%v", b)
			}
			if _, ok := b["video_urls"]; ok {
				t.Fatalf("不应有 video_urls：%v", b)
			}
		}},
		{"首尾帧：first-last-frame，两张图仍在 images", map[string]any{
			"prompt": "从首帧过渡到尾帧", "op": "flf", "images": []uint64{1, 2},
		}, func(t *testing.T, b map[string]any) {
			if b["mode"] != "first-last-frame" {
				t.Fatalf("mode 应是 first-last-frame：%v", b)
			}
			images, _ := b["images"].([]any)
			if len(images) != 2 {
				t.Fatalf("images 应有 2 张：%v", b)
			}
			for _, k := range []string{"video_urls", "audio_urls", "image", "last_frame"} {
				if _, ok := b[k]; ok {
					t.Fatalf("不应有 %s：%v", k, b)
				}
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"data":{"id":"video:11111111-2222-4333-8444-555555555555","status":"queued"}}`))
			env := newNewAPIVideoEnv(t, nil)
			sub, err := env.exec.Submit(context.Background(), newAPIVideoJWSFullSnapshot(env, srv.URL), provider.SubmitInput{
				Task: provider.TaskRef{ID: 7, UserID: 9}, Input: tc.input,
			})
			if err != nil {
				t.Fatal(err)
			}
			if sub.ProviderTaskID != "video:11111111-2222-4333-8444-555555555555" {
				t.Fatalf("任务号应是 data.id 原文：%+v", sub)
			}
			if got := up.last(); got.Path != "/v1/videos" || got.Body["model"] != "Seedance 2.5 ·原生过脸" {
				t.Fatalf("上游请求不符：%+v", got)
			}
			tc.check(t, up.last().Body)
		})
	}
}

// jws-full 方言下，不带视频 / 音频 / 首尾帧的请求形状必须和 jws 完全一致（不写 mode），网关照旧走标准接口。
func TestNewAPIVideoJWSFullPlainRequestsKeepStandardShape(t *testing.T) {
	for name, input := range map[string]map[string]any{
		"文生视频":    {"prompt": "海边日落", "op": "t2v", "duration": float64(5), "resolution": "720p", "aspect_ratio": "16:9"},
		"图生视频":    {"prompt": "动起来", "op": "i2v", "images": []uint64{1, 2}},
		"全能参考只有图": {"prompt": "参考这两张图", "op": "omni", "images": []uint64{1, 2}},
	} {
		t.Run(name, func(t *testing.T) {
			srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"nv_std"}`))
			env := newNewAPIVideoEnv(t, nil)
			if _, err := env.exec.Submit(context.Background(), newAPIVideoJWSFullSnapshot(env, srv.URL), provider.SubmitInput{
				Task: provider.TaskRef{ID: 8, UserID: 9}, Input: input,
			}); err != nil {
				t.Fatal(err)
			}
			b := up.last().Body
			for _, k := range []string{"mode", "video_urls", "audio_urls"} {
				if _, ok := b[k]; ok {
					t.Fatalf("标准形状不应有 %s：%v", k, b)
				}
			}
			if input["op"] == "omni" {
				if images, _ := b["images"].([]any); len(images) != 2 {
					t.Fatalf("只有图的 omni 仍应是 images 数组：%v", b)
				}
			}
		})
	}
}

// jws-full 的素材规则：只有音频没有图 / 视频在提交前拒绝；文生 / 图生带视频音频也拒绝。
func TestNewAPIVideoJWSFullRejectsUnsupportedMediaCombos(t *testing.T) {
	cases := map[string]map[string]any{
		"参考音频没有图": {"prompt": "x", "op": "omni", "audios": []uint64{3}},
		"文生视频带视频": {"prompt": "x", "op": "t2v", "videos": []uint64{2}},
		"图生视频带音频": {"prompt": "x", "op": "i2v", "images": []uint64{1}, "audios": []uint64{3}},
		"首尾帧带音频":  {"prompt": "x", "op": "flf", "images": []uint64{1, 2}, "audios": []uint64{3}},
		"首尾帧带视频":  {"prompt": "x", "op": "flf", "images": []uint64{1, 2}, "videos": []uint64{2}},
	}
	for name, input := range cases {
		t.Run(name, func(t *testing.T) {
			srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"should_not_submit"}`))
			env := newNewAPIVideoEnv(t, nil)
			if _, err := env.exec.Submit(context.Background(), newAPIVideoJWSFullSnapshot(env, srv.URL), provider.SubmitInput{
				Task: provider.TaskRef{ID: 9, UserID: 9}, Input: input,
			}); err == nil {
				t.Fatalf("%s 应在提交前拒绝", name)
			}
			if len(up.requests) != 0 {
				t.Fatalf("应在提交前拒绝，实际请求：%+v", up.requests)
			}
		})
	}
	// xai 方言同样不接受 videos / audios
	srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"should_not_submit"}`))
	env := newNewAPIVideoEnv(t, nil)
	snap := env.snapshotWithSettings(srv.URL, map[string]any{"as": "url", "dialect": "xai"})
	snap.Model.Capabilities = newAPIVideoCaps()
	snap.Model.Capabilities.Refs.Video = modelcfg.RefSpec{On: true, Max: 10, MaxMB: 50}
	_, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
		Task: provider.TaskRef{ID: 10, UserID: 9}, Input: map[string]any{"prompt": "x", "op": "omni", "videos": []uint64{2}},
	})
	if err == nil || !strings.Contains(err.Error(), "videos") {
		t.Fatalf("xai 方言应明确拒绝 videos，实际：%v", err)
	}
	if len(up.requests) != 0 {
		t.Fatalf("应在提交前拒绝，实际请求：%+v", up.requests)
	}
}

// video:<uuid> 任务号：查询 / 取片路径与普通任务一致（encodeURIComponent 后网关按前缀分流），轮询到 done 再取片。
func TestNewAPIVideoJWSFullTaskLifecycle(t *testing.T) {
	const taskID = "video:11111111-2222-4333-8444-555555555555"
	up := &fakeNewAPI{}
	up.handler = func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/videos":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":{"id":"` + taskID + `","status":"queued"}}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/content"):
			if r.URL.EscapedPath() != "/v1/videos/generations/video%3A11111111-2222-4333-8444-555555555555/content" {
				t.Fatalf("取片路径应 encodeURIComponent 任务号：%s", r.URL.EscapedPath())
			}
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write([]byte("JWS-MP4"))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/videos/generations/"):
			if r.URL.EscapedPath() != "/v1/videos/generations/video%3A11111111-2222-4333-8444-555555555555" {
				t.Fatalf("查询路径应 encodeURIComponent 任务号：%s", r.URL.EscapedPath())
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"` + taskID + `","status":"done","video":{"url":"/v1/videos/` + taskID + `/content"}}`))
		default:
			http.NotFound(w, r)
		}
	}
	srv := httptest.NewServer(up)
	defer srv.Close()

	saver := &fakeSaver{}
	env := newNewAPIVideoEnv(t, func(o *plugin.Options) { o.Saver = saver })
	snap := newAPIVideoJWSFullSnapshot(env, srv.URL)
	ref := provider.TaskRef{ID: 11, UserID: 9}
	sub, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
		Task: ref, Input: map[string]any{"prompt": "x", "op": "omni", "videos": []uint64{2}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if sub.ProviderTaskID != taskID {
		t.Fatalf("任务号不符：%+v", sub)
	}
	ref.ProviderTaskID = sub.ProviderTaskID
	done, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || done.Status != provider.StatusRunning {
		t.Fatalf("done 的第一轮应先返回 running：%+v %v", done, err)
	}
	ref.State = done.State
	finished, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || finished.Status != provider.StatusSucceeded {
		t.Fatalf("取片后应成功：%+v %v", finished, err)
	}
	if saver.body != "JWS-MP4" {
		t.Fatalf("应取到 mp4 内容：%q", saver.body)
	}
}

func newAPIVideoV3Caps() modelcfg.Capabilities {
	caps := newAPIVideoCaps()
	caps.Refs.Video = modelcfg.RefSpec{On: true, Max: 10, MaxMB: 50}
	caps.Refs.Audio = modelcfg.RefSpec{On: true, Max: 3, MaxMB: 50}
	minSeed, maxSeed := 0, 4294967295
	caps.Params = append(caps.Params,
		modelcfg.ParamEntry{Name: "generate_audio", ParamField: modelcfg.ParamField{Type: modelcfg.ParamBoolean, Label: "生成音频", Open: true}},
		modelcfg.ParamEntry{Name: "seed", ParamField: modelcfg.ParamField{Type: modelcfg.ParamNumber, Label: "随机种子", Open: true, Min: &minSeed, Max: &maxSeed}},
		modelcfg.ParamEntry{Name: "watermark", ParamField: modelcfg.ParamField{Type: modelcfg.ParamBoolean, Label: "水印", Open: true}},
		modelcfg.ParamEntry{Name: "keep_original_sound", ParamField: modelcfg.ParamField{Type: modelcfg.ParamBoolean, Label: "保留原声", Open: true}},
		modelcfg.ParamEntry{Name: "variant", ParamField: modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "版本", Open: true, Options: []any{"pro", "standard"}}},
		modelcfg.ParamEntry{Name: "scale", ParamField: modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "倍率", Open: true, Options: []any{"1k", "2k"}}},
		modelcfg.ParamEntry{Name: "camera_motion", ParamField: modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "镜头运动", Open: true, Options: []any{"pan", "zoom"}}},
		modelcfg.ParamEntry{Name: "output_format", ParamField: modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "输出格式", Open: true, Options: []any{"mp4", "mov"}}},
	)
	return caps
}

// newAPIVideoV3SecondsCaps 模拟旧模型只声明 seconds 时长参数的情形。
func newAPIVideoV3SecondsCaps() modelcfg.Capabilities {
	caps := newAPIVideoV3Caps()
	for i := range caps.Params {
		if caps.Params[i].Name == "duration" {
			caps.Params[i].Name = "seconds"
		}
	}
	return caps
}

func decodeV3Submit(t *testing.T, raw json.RawMessage) (string, string, map[string]any) {
	t.Helper()
	var desc struct {
		Method string         `json:"method"`
		Path   string         `json:"path"`
		JSON   map[string]any `json:"json"`
	}
	if err := json.Unmarshal(raw, &desc); err != nil {
		t.Fatalf("提交请求描述不是合法 JSON：%v（%s）", err, raw)
	}
	return desc.Method, desc.Path, desc.JSON
}

func assertFileRefList(t *testing.T, value any, wantRefs []string) {
	t.Helper()
	list, ok := value.([]any)
	if !ok || len(list) != len(wantRefs) {
		t.Fatalf("文件引用数组长度不符，期望 %d：%#v", len(wantRefs), value)
	}
	for i, want := range wantRefs {
		item, ok := list[i].(map[string]any)
		if !ok || len(item) != 2 || item["__fileRef"] != want || item["as"] != "url" {
			t.Fatalf("第 %d 项应为 {__fileRef:%q, as:\"url\"}：%#v", i, want, list[i])
		}
	}
}

func assertResolvedURLList(t *testing.T, value any, want int) {
	t.Helper()
	list, ok := value.([]any)
	if !ok || len(list) != want {
		t.Fatalf("宿主替换后的素材数组应有 %d 项：%#v", want, value)
	}
	for i, item := range list {
		if item != newAPIVideoRefURL {
			t.Fatalf("第 %d 项应替换成签名地址：%#v", i, item)
		}
	}
}

func TestNewAPIVideoV3PrecheckAndMeta(t *testing.T) {
	env := newNewAPIVideoV3Env(t, nil)
	if env.meta.Key != "new-api-video" || env.meta.Version != "3.0.0" || env.meta.Auth.Type != pluginmeta.AuthBearer || env.meta.Vendor != "new-api" {
		t.Fatalf("meta 不符合预期：%+v", env.meta)
	}
	if ep, ok := env.meta.Endpoint("video"); !ok || ep.Mode != pluginmeta.ModeAsync || ep.Method != "POST" || ep.Path != "/v1/videos" {
		t.Fatalf("video 应是 async POST /v1/videos：%+v", ep)
	}
	asField, ok := env.meta.ChannelSettings.Get("as")
	if !ok || asField.Default != "url" {
		t.Fatalf("应保留 as 协议设置兼容旧模型：%+v", env.meta.ChannelSettings)
	}
	if _, ok := env.meta.ChannelSettings.Get("dialect"); ok {
		t.Fatalf("3.0.0 不应再声明 dialect：%+v", env.meta.ChannelSettings)
	}
}

// 直接调用插件钩子，验证宿主替换前的完整透传、文件引用和 false/0 保留。
func TestNewAPIVideoV3BuildSubmitPassthroughAndFileRefs(t *testing.T) {
	env := newNewAPIVideoV3Env(t, nil)
	raw := env.callHook(t, pluginproto.HookBuildSubmitRequest, map[string]any{
		"model": map[string]any{"upstreamModel": "Seedance 2.5 ·原生过脸"},
		"input": map[string]any{
			"model": "should-not-override", "prompt": "参考图和视频一起生成", "op": "omni",
			"duration": float64(5), "seconds": "8",
			"resolution": "720p", "aspect_ratio": "16:9",
			"generate_audio": false, "seed": float64(0), "watermark": false,
			"variant": "pro", "scale": "1k", "camera_motion": "pan",
			"unset_null": nil, "unset_blank": "", "unset_empty": []any{},
			"images": []any{"input:images.0", "input:images.1"},
			"videos": []any{"input:videos.0"},
			"audios": []any{"input:audios.0", "input:audios.1"},
		},
	})
	method, path, body := decodeV3Submit(t, raw)
	if method != "POST" || path != "/v1/videos" {
		t.Fatalf("提交请求描述不符：%s %s", method, path)
	}
	if body["model"] != "Seedance 2.5 ·原生过脸" || body["prompt"] != "参考图和视频一起生成" || body["op"] != "omni" {
		t.Fatalf("标准字段不符：%#v", body)
	}
	if body["duration"] != float64(5) || body["resolution"] != "720p" || body["aspect_ratio"] != "16:9" {
		t.Fatalf("时长与规格字段不符：%#v", body)
	}
	if _, ok := body["seconds"]; ok {
		t.Fatalf("不应把 seconds 透传到请求体：%#v", body)
	}
	if v, ok := body["generate_audio"].(bool); !ok || v {
		t.Fatalf("generate_audio=false 应原样保留：%#v", body["generate_audio"])
	}
	if v, ok := body["seed"].(float64); !ok || v != 0 {
		t.Fatalf("seed=0 应原样保留：%#v", body["seed"])
	}
	if v, ok := body["watermark"].(bool); !ok || v {
		t.Fatalf("watermark=false 应原样保留：%#v", body["watermark"])
	}
	if body["variant"] != "pro" || body["scale"] != "1k" || body["camera_motion"] != "pan" {
		t.Fatalf("额外能力参数应原样透传：%#v", body)
	}
	for _, key := range []string{"unset_null", "unset_blank", "unset_empty"} {
		if _, ok := body[key]; ok {
			t.Fatalf("%s 视为未提供，不应进入请求体：%#v", key, body)
		}
	}
	assertFileRefList(t, body["images"], []string{"input:images.0", "input:images.1"})
	assertFileRefList(t, body["videos"], []string{"input:videos.0"})
	assertFileRefList(t, body["audios"], []string{"input:audios.0", "input:audios.1"})
}

func TestNewAPIVideoV3SecondsAliasToDuration(t *testing.T) {
	cases := []struct {
		name        string
		input       map[string]any
		want        float64
		wantPresent bool
	}{
		{"seconds 数字", map[string]any{"seconds": float64(8)}, 8, true},
		{"seconds 数字字符串", map[string]any{"seconds": "12"}, 12, true},
		{"seconds=0 保留", map[string]any{"seconds": float64(0)}, 0, true},
		{"duration 优先", map[string]any{"duration": float64(5), "seconds": "8"}, 5, true},
		{"duration 字符串转数字", map[string]any{"duration": "6"}, 6, true},
		{"duration 空串回退 seconds", map[string]any{"duration": "", "seconds": "9"}, 9, true},
		{"duration 为 null 回退 seconds", map[string]any{"duration": nil, "seconds": "7"}, 7, true},
		{"duration 非法回退 seconds", map[string]any{"duration": "abc", "seconds": "8"}, 8, true},
		{"duration 非有限数回退 seconds", map[string]any{"duration": "Infinity", "seconds": float64(6)}, 6, true},
		{"seconds 无效时不生成 duration", map[string]any{"seconds": "abc"}, 0, false},
		{"duration 与 seconds 都非法时不生成", map[string]any{"duration": "abc", "seconds": "bad"}, 0, false},
	}
	env := newNewAPIVideoV3Env(t, nil)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			input := map[string]any{"prompt": "x", "op": "t2v"}
			for k, v := range tc.input {
				input[k] = v
			}
			raw := env.callHook(t, pluginproto.HookBuildSubmitRequest, map[string]any{
				"model": map[string]any{"upstreamModel": "m"}, "input": input,
			})
			_, _, body := decodeV3Submit(t, raw)
			got, ok := body["duration"]
			if ok != tc.wantPresent {
				t.Fatalf("duration 是否出现不符：present=%v body=%#v", ok, body)
			}
			if ok && got != tc.want {
				t.Fatalf("duration 应为 %v：%#v", tc.want, got)
			}
			if _, hasSeconds := body["seconds"]; hasSeconds {
				t.Fatalf("请求体不应出现 seconds：%#v", body)
			}
		})
	}
}

func TestNewAPIVideoV3SubmitPassesExtraParamsAndResolvedMedia(t *testing.T) {
	srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"data":{"id":"video:11111111-2222-4333-8444-555555555555","status":"queued"}}`))
	env := newNewAPIVideoV3Env(t, nil)
	snap := env.snapshot(srv.URL)
	snap.Model.UpstreamModel = "Seedance 2.5 ·原生过脸"
	snap.Model.Capabilities = newAPIVideoV3Caps()
	sub, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
		Task: provider.TaskRef{ID: 21, UserID: 9},
		Input: map[string]any{
			"prompt": "参考图视频和音频", "op": "omni",
			"duration": float64(10), "resolution": "1080p", "aspect_ratio": "9:16",
			"generate_audio": false, "seed": float64(0), "watermark": false,
			"keep_original_sound": true, "variant": "pro", "scale": "2k",
			"camera_motion": "zoom", "output_format": "mp4",
			"images": []uint64{1, 2}, "videos": []uint64{3}, "audios": []uint64{1, 3},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if sub.ProviderTaskID != "video:11111111-2222-4333-8444-555555555555" {
		t.Fatalf("任务 id 应从 data.id 提取：%+v", sub)
	}
	got := up.last()
	if got.Method != "POST" || got.Path != "/v1/videos" || got.Auth != "Bearer nv-key" {
		t.Fatalf("上游请求不符：%+v", got)
	}
	b := got.Body
	if b["model"] != "Seedance 2.5 ·原生过脸" || b["op"] != "omni" || b["duration"] != float64(10) ||
		b["resolution"] != "1080p" || b["aspect_ratio"] != "9:16" {
		t.Fatalf("标准字段不符：%#v", b)
	}
	if v, ok := b["generate_audio"].(bool); !ok || v {
		t.Fatalf("generate_audio=false 应透传：%#v", b["generate_audio"])
	}
	if v, ok := b["seed"].(float64); !ok || v != 0 {
		t.Fatalf("seed=0 应透传：%#v", b["seed"])
	}
	if v, ok := b["watermark"].(bool); !ok || v {
		t.Fatalf("watermark=false 应透传：%#v", b["watermark"])
	}
	if b["keep_original_sound"] != true || b["variant"] != "pro" || b["scale"] != "2k" ||
		b["camera_motion"] != "zoom" || b["output_format"] != "mp4" {
		t.Fatalf("额外参数未完整透传：%#v", b)
	}
	assertResolvedURLList(t, b["images"], 2)
	assertResolvedURLList(t, b["videos"], 1)
	assertResolvedURLList(t, b["audios"], 2)
	for _, key := range []string{"mode", "image", "last_frame", "reference_images", "video_urls", "audio_urls"} {
		if _, ok := b[key]; ok {
			t.Fatalf("3.0.0 不应做方言字段改写，发现 %s：%#v", key, b)
		}
	}
}

func TestNewAPIVideoV3SecondsAliasThroughExecutor(t *testing.T) {
	srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"legacy_seconds_task"}`))
	env := newNewAPIVideoV3Env(t, nil)
	snap := env.snapshot(srv.URL)
	snap.Model.Capabilities = newAPIVideoV3SecondsCaps()
	if _, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
		Task:  provider.TaskRef{ID: 22, UserID: 9},
		Input: map[string]any{"prompt": "旧模型 seconds", "op": "t2v", "seconds": float64(8)},
	}); err != nil {
		t.Fatal(err)
	}
	b := up.last().Body
	if b["duration"] != float64(8) {
		t.Fatalf("旧模型 seconds 应兼容成 duration：%#v", b)
	}
	if _, ok := b["seconds"]; ok {
		t.Fatalf("旧模型 seconds 不应同时透传：%#v", b)
	}
}

// channelSettings.as 声明的三种素材格式必须真正写进 __fileRef 的 as，默认 url。
func TestNewAPIVideoV3MediaAsSetting(t *testing.T) {
	env := newNewAPIVideoV3Env(t, nil)
	cases := []struct {
		name     string
		settings map[string]any
		want     string
	}{
		{"默认 url", nil, "url"},
		{"url", map[string]any{"as": "url"}, "url"},
		{"dataUrl", map[string]any{"as": "dataUrl"}, "dataUrl"},
		{"base64", map[string]any{"as": "base64"}, "base64"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx := map[string]any{
				"model": map[string]any{"upstreamModel": "m"},
				"input": map[string]any{
					"prompt": "x", "op": "omni",
					"images": []any{"input:images.0"},
					"videos": []any{"input:videos.0"},
					"audios": []any{"input:audios.0"},
				},
			}
			if tc.settings != nil {
				ctx["channel"] = map[string]any{"settings": tc.settings}
			}
			raw := env.callHook(t, pluginproto.HookBuildSubmitRequest, ctx)
			_, _, body := decodeV3Submit(t, raw)
			for _, key := range []string{"images", "videos", "audios"} {
				list, ok := body[key].([]any)
				if !ok || len(list) != 1 {
					t.Fatalf("%s 应有 1 项：%#v", key, body[key])
				}
				item, ok := list[0].(map[string]any)
				if !ok || item["as"] != tc.want || item["__fileRef"] == nil {
					t.Fatalf("%s 引用应使用 as=%q：%#v", key, tc.want, list[0])
				}
			}
		})
	}
}

// 宿主按 as 解析文件引用：base64 得到纯 base64，dataUrl 得到 data URI，url 得到签名地址。
func TestNewAPIVideoV3MediaAsResolvedByHost(t *testing.T) {
	cases := []struct {
		as   string
		want string
	}{
		{"url", newAPIVideoRefURL},
		{"base64", "YQ=="},
		{"dataUrl", "data:image/png;base64,YQ=="},
	}
	for _, tc := range cases {
		t.Run(tc.as, func(t *testing.T) {
			srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"media_as_task"}`))
			env := newNewAPIVideoV3Env(t, nil)
			snap := env.snapshot(srv.URL)
			snap.Model.Capabilities = newAPIVideoV3Caps()
			snap.Channel.Settings = map[string]any{"as": tc.as}
			if _, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
				Task:  provider.TaskRef{ID: 31, UserID: 9},
				Input: map[string]any{"prompt": "x", "op": "i2v", "images": []uint64{1}},
			}); err != nil {
				t.Fatal(err)
			}
			list, ok := up.last().Body["images"].([]any)
			if !ok || len(list) != 1 || list[0] != tc.want {
				t.Fatalf("images 应解析成 %q：%#v", tc.want, up.last().Body["images"])
			}
		})
	}
}

func TestNewAPIVideoV3OpPassThroughWithoutDialectRewrite(t *testing.T) {
	cases := []struct {
		name   string
		op     string
		images []uint64
	}{
		{"首尾帧不改写为 last_frame", "flf", []uint64{1, 2}},
		{"图生视频不改写为 image", "i2v", []uint64{1}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"op_task"}`))
			env := newNewAPIVideoV3Env(t, nil)
			snap := env.snapshot(srv.URL)
			snap.Model.UpstreamModel = "unified-video-model"
			snap.Model.Capabilities = newAPIVideoV3Caps()
			if _, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
				Task: provider.TaskRef{ID: 23, UserID: 9},
				Input: map[string]any{
					"prompt": "原样透传 op", "op": tc.op, "images": tc.images,
				},
			}); err != nil {
				t.Fatal(err)
			}
			b := up.last().Body
			if b["op"] != tc.op || b["model"] != "unified-video-model" {
				t.Fatalf("op / model 应原样透传：%#v", b)
			}
			assertResolvedURLList(t, b["images"], len(tc.images))
			for _, key := range []string{"mode", "image", "last_frame", "reference_images"} {
				if _, ok := b[key]; ok {
					t.Fatalf("不应按 op=%s 改写字面字段 %s：%#v", tc.op, key, b)
				}
			}
		})
	}
}

func TestNewAPIVideoV3TaskIDShapes(t *testing.T) {
	cases := []struct {
		name string
		body string
		id   string
	}{
		{"顶层 id 优先于 data.id", `{"id":"top_1","data":{"id":"nested_1"}}`, "top_1"},
		{"顶层 request_id", `{"request_id":"req_1","id":"ignored"}`, "req_1"},
		{"data.request_id 优先于 data.id", `{"data":{"request_id":"dr_1","id":"di_1"}}`, "dr_1"},
		{"data.id（JWS / Seedance 风格）", `{"data":{"id":"video:11111111-2222-4333-8444-555555555555"}}`, "video:11111111-2222-4333-8444-555555555555"},
		{"video.request_id 优先于 video.id", `{"video":{"request_id":"vr_1","id":"vi_1"}}`, "vr_1"},
		{"顶层 task_id", `{"task_id":"task_1"}`, "task_1"},
	}
	env := newNewAPIVideoV3Env(t, nil)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, _ := newAPIVideoUpstream(t, newAPIVideoJSON(tc.body))
			snap := env.snapshot(srv.URL)
			snap.Model.Capabilities = newAPIVideoV3Caps()
			sub, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
				Task: provider.TaskRef{ID: 24, UserID: 9}, Input: map[string]any{"prompt": "x", "op": "t2v"},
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

func TestNewAPIVideoV3QueryLifecycle(t *testing.T) {
	const taskID = "video:11111111-2222-4333-8444-555555555555"
	var mu sync.Mutex
	var escapedPaths []string
	up := &fakeNewAPI{}
	up.handler = func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		mu.Lock()
		escapedPaths = append(escapedPaths, r.URL.EscapedPath())
		mu.Unlock()
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/videos":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":{"id":"` + taskID + `","status":"queued"}}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/content"):
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write([]byte("V3-MP4"))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/videos/generations/"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"` + taskID + `","status":"done","video":{"url":"/v1/videos/` + taskID + `/content"}}`))
		default:
			http.NotFound(w, r)
		}
	}
	srv := httptest.NewServer(up)
	defer srv.Close()

	saver := &fakeSaver{}
	env := newNewAPIVideoV3Env(t, func(o *plugin.Options) { o.Saver = saver })
	snap := env.snapshot(srv.URL)
	snap.Model.Capabilities = newAPIVideoV3Caps()
	ref := provider.TaskRef{ID: 25, UserID: 9}
	sub, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
		Task: ref, Input: map[string]any{"prompt": "统一视频查询", "op": "t2v"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if sub.ProviderTaskID != taskID {
		t.Fatalf("任务号不符：%+v", sub)
	}
	ref.ProviderTaskID = sub.ProviderTaskID
	done, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || done.Status != provider.StatusRunning {
		t.Fatalf("done 第一轮应先返回 running 并准备取片：%+v %v", done, err)
	}
	ref.State = done.State
	finished, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || finished.Status != provider.StatusSucceeded || len(finished.Outputs) != 1 {
		t.Fatalf("第二轮应取片成功：%+v %v", finished, err)
	}
	if out := finished.Outputs[0]; out.Type != provider.OutputAsset || out.AssetID != 77 || out.MediaType != "video" {
		t.Fatalf("产物应是落库的 video 素材：%+v", out)
	}
	if saver.body != "V3-MP4" || saver.got.Kind != "video" || saver.got.UserID != 9 {
		t.Fatalf("二进制应按 video 落库：%+v %q", saver.got, saver.body)
	}
	encoded := "/v1/videos/generations/video%3A11111111-2222-4333-8444-555555555555"
	mu.Lock()
	gotPaths := append([]string(nil), escapedPaths...)
	mu.Unlock()
	wantPaths := []string{"/v1/videos", encoded, encoded + "/content"}
	if strings.Join(gotPaths, ",") != strings.Join(wantPaths, ",") {
		t.Fatalf("请求路径（含 task id 编码）不符：%v，期望 %v", gotPaths, wantPaths)
	}
}

func TestNewAPIVideoV3QueryFailureClassification(t *testing.T) {
	cases := []struct {
		name  string
		body  string
		class provider.ErrorClass
	}{
		{"审核拦截", `{"status":"failed","error":{"code":"moderation_blocked","message":"blocked by moderation"}}`, provider.ClassModeration},
		{"余额不足", `{"status":"failed","error":{"message":"insufficient balance"}}`, provider.ClassProviderBalance},
		{"其它失败", `{"status":"failed","error":{"message":"renderer crashed"}}`, provider.ClassTerminal},
	}
	env := newNewAPIVideoV3Env(t, nil)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, _ := newAPIVideoUpstream(t, newAPIVideoJSON(tc.body))
			snap := env.snapshot(srv.URL)
			snap.Model.Capabilities = newAPIVideoV3Caps()
			q, err := env.exec.Query(context.Background(), snap, provider.TaskRef{ID: 26, UserID: 9, ProviderTaskID: "x"})
			if err != nil {
				t.Fatal(err)
			}
			if q.Status != provider.StatusFailed || q.ErrorClass != tc.class || q.ErrorMessage == "" {
				t.Fatalf("失败分类不符：%+v", q)
			}
		})
	}
}

func TestNewAPIVideoV3ClassifyHTTPErrors(t *testing.T) {
	cases := []struct {
		name    string
		status  int
		body    string
		class   provider.ErrorClass
		code    string
		message string
	}{
		{"审核拒绝", 400, `{"error":{"code":"moderation_blocked","message":"blocked"}}`, provider.ClassModeration, "", ""},
		{"额度用尽", 429, `{"error":{"code":"insufficient_quota","message":"quota exceeded"}}`, provider.ClassProviderBalance, "", ""},
		{"参数错误带原文", 400, `{"code":"invalid_request_error","message":"duration must be an integer"}`, provider.ClassTerminal, "invalid_request_error", "duration must be an integer"},
		{"限流重试", 429, `{"error":{"message":"Rate limit reached"}}`, provider.ClassRetryable, "", ""},
		{"上游 5xx 重试", 503, `bad gateway`, provider.ClassRetryable, "", ""},
	}
	env := newNewAPIVideoV3Env(t, nil)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, _ := newAPIVideoUpstream(t, func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			})
			snap := env.snapshot(srv.URL)
			snap.Model.Capabilities = newAPIVideoV3Caps()
			_, err := env.exec.Submit(context.Background(), snap, provider.SubmitInput{
				Task: provider.TaskRef{ID: 27, UserID: 9}, Input: map[string]any{"prompt": "x", "op": "t2v"},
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
