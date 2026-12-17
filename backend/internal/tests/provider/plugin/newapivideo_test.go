package plugin_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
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
