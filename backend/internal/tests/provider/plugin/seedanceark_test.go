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

// seedanceEnv 用真实 runner 预检并装载内置 seedance-ark.js（火山 Ark 方言），元数据取自预检结果。
type seedanceEnv struct {
	exec *plugin.Executor
	meta *pluginmeta.Meta
	sha  string
}

func newSeedanceEnv(t *testing.T, mod func(*plugin.Options)) *seedanceEnv {
	t.Helper()
	src, err := plugins.Source("seedance-ark")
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
		t.Fatalf("内置 seedance-ark.js 预检没有通过：%+v", pre.Issues)
	}
	meta, err := pluginmeta.Parse(pre.Meta)
	if err != nil {
		t.Fatal(err)
	}
	assets := &fakeAssets{userID: 9, files: map[uint64][]byte{1: []byte("a"), 2: []byte("b")}}
	opts := plugin.Options{
		Runner: runner, Codes: codeStore{"code": code}, Secrets: secretResolver{value: "sd-key"},
		Assets: assets, IPAllowed: allowLoopback,
	}
	if mod != nil {
		mod(&opts)
	}
	return &seedanceEnv{exec: plugin.New(opts), meta: meta, sha: pre.SHA256}
}

func (e *seedanceEnv) snapshot(baseURL string) *provider.Snapshot {
	return &provider.Snapshot{
		Model: provider.ModelSnapshot{Key: "m", Kind: "video", UpstreamModel: "doubao-seedance-1-6", Capabilities: seedanceCaps()},
		Channel: provider.ChannelSnapshot{
			Key: "hualong-seedance", PluginKey: "seedance-ark", PluginVersionID: 1, BaseURL: baseURL,
		},
		Plugin:          provider.PluginSnapshot{Key: "seedance-ark", Version: e.meta.Version, SHA256: e.sha, Meta: *e.meta},
		ModelRevisionID: 1,
	}
}

// seedanceCaps 是 Seedance 模型的能力：文生、图生（首尾帧），时长 5–10 秒。
func seedanceCaps() modelcfg.Capabilities {
	minSec, maxSec := 5, 10
	return modelcfg.Capabilities{
		Ops: []string{modelcfg.OpT2V, modelcfg.OpI2V},
		Refs: modelcfg.Refs{
			Image: modelcfg.RefSpec{On: true, Max: 2, MaxMB: 10},
		},
		Prompt: modelcfg.PromptSpec{MaxLength: 10000},
		Params: modelcfg.ParamSet{
			{Name: "duration", ParamField: modelcfg.ParamField{Type: modelcfg.ParamNumber, Label: "时长", Open: true, Min: &minSec, Max: &maxSec, Default: 5.0}},
			{Name: "aspect_ratio", ParamField: modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "画幅", Open: true, Options: []any{"16:9", "9:16"}, Default: "16:9"}},
			{Name: "resolution", ParamField: modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "分辨率", Open: true, Options: []any{"480p", "720p", "1080p"}, Default: "720p"}},
			{Name: "generate_audio", ParamField: modelcfg.ParamField{Type: modelcfg.ParamBoolean, Label: "生成音频", Open: true, Default: false}},
		},
	}
}

func TestSeedancePrecheckAndMeta(t *testing.T) {
	env := newSeedanceEnv(t, nil)
	if env.meta.Key != "seedance-ark" || env.meta.Version != "1.0.0" || env.meta.Auth.Type != pluginmeta.AuthBearer {
		t.Fatalf("meta 不符合预期：%+v", env.meta)
	}
	if ep, ok := env.meta.Endpoint("video"); !ok || ep.Mode != pluginmeta.ModeAsync || ep.Method != "POST" || ep.Path != "/api/v3/contents/generations/tasks" {
		t.Fatalf("video 应是 async POST /api/v3/contents/generations/tasks：%+v", ep)
	}
}

// 文生视频：prompt 进 content[0]，duration/ratio/resolution/generate_audio 顶层。
func TestSeedanceSubmitTextToVideo(t *testing.T) {
	srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"cgt-1"}`))
	env := newSeedanceEnv(t, nil)
	sub, err := env.exec.Submit(context.Background(), env.snapshot(srv.URL), provider.SubmitInput{
		Task: provider.TaskRef{ID: 1, UserID: 9},
		Input: map[string]any{"prompt": "海边日落", "op": "t2v", "duration": float64(10),
			"aspect_ratio": "16:9", "resolution": "1080p", "generate_audio": true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if sub.ProviderTaskID != "cgt-1" {
		t.Fatalf("提交结果不符：%+v", sub)
	}
	got := up.last()
	if got.Method != "POST" || got.Path != "/api/v3/contents/generations/tasks" || got.Auth != "Bearer sd-key" {
		t.Fatalf("上游请求不符：%+v", got)
	}
	b := got.Body
	if b["model"] != "doubao-seedance-1-6" || b["duration"] != float64(10) || b["ratio"] != "16:9" ||
		b["resolution"] != "1080p" || b["generate_audio"] != true {
		t.Fatalf("请求体不符：%v", b)
	}
	content, _ := b["content"].([]any)
	if len(content) != 1 {
		t.Fatalf("content 应只有 prompt 一项：%v", b["content"])
	}
	if item, _ := content[0].(map[string]any); item["type"] != "text" || item["text"] != "海边日落" {
		t.Fatalf("content[0] 应是 text：%v", content[0])
	}
}

// 图生视频：一张=不带 role 的参考（首帧语义），两张=first_frame + last_frame。
func TestSeedanceSubmitImageRefs(t *testing.T) {
	cases := []struct {
		name  string
		ids   []uint64
		roles []any
	}{
		{"一张参考图", []uint64{1}, []any{nil}},
		{"两张首尾帧", []uint64{1, 2}, []any{"first_frame", "last_frame"}},
	}
	env := newSeedanceEnv(t, nil)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, up := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"cgt-2"}`))
			_, err := env.exec.Submit(context.Background(), env.snapshot(srv.URL), provider.SubmitInput{
				Task:  provider.TaskRef{ID: 1, UserID: 9},
				Input: map[string]any{"prompt": "动起来", "op": "i2v", "duration": float64(5), "images": tc.ids},
			})
			if err != nil {
				t.Fatal(err)
			}
			content, _ := up.last().Body["content"].([]any)
			if len(content) != 1+len(tc.ids) {
				t.Fatalf("content 应是 prompt + %d 图：%v", len(tc.ids), content)
			}
			for i, want := range tc.roles {
				item, _ := content[i+1].(map[string]any)
				inner, _ := item["image_url"].(map[string]any)
				if item["type"] != "image_url" || inner["url"] != newAPIVideoRefURL || item["role"] != want {
					t.Fatalf("第 %d 张图应是 image_url/%v：%v", i, want, item)
				}
			}
		})
	}
}

// 轮询：queued -> running -> succeeded（拿到 content.video_url 后返回 running 记直链），
// 下一轮直接 GET 绝对直链下载 mp4 落库。
func TestSeedanceQueryLifecycle(t *testing.T) {
	var polls int
	up := &fakeNewAPI{}
	up.handler = func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch r.URL.Path {
		case "/cdn/video.mp4":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write([]byte("MP4DATA"))
		case "/api/v3/contents/generations/tasks/cgt-1":
			polls++
			w.Header().Set("Content-Type", "application/json")
			switch polls {
			case 1:
				_, _ = w.Write([]byte(`{"id":"cgt-1","status":"queued"}`))
			case 2:
				_, _ = w.Write([]byte(`{"id":"cgt-1","status":"running"}`))
			default:
				_, _ = w.Write([]byte(`{"id":"cgt-1","status":"succeeded","content":{"video_url":"` + srvBase(r.Host) + `/cdn/video.mp4"},"usage":{"completion_tokens":10800}}`))
			}
		default:
			http.NotFound(w, r)
		}
	}
	srv := httptest.NewServer(up)
	defer srv.Close()

	saver := &fakeSaver{}
	env := newSeedanceEnv(t, func(o *plugin.Options) { o.Saver = saver })
	snap := env.snapshot(srv.URL)
	ref := provider.TaskRef{ID: 3, UserID: 9, ProviderTaskID: "cgt-1"}

	q1, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || q1.Status != provider.StatusQueued {
		t.Fatalf("第一次应是排队：%+v %v", q1, err)
	}
	q2, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || q2.Status != provider.StatusRunning {
		t.Fatalf("第二次应是进行中：%+v %v", q2, err)
	}
	q3, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || q3.Status != provider.StatusRunning {
		t.Fatalf("succeeded 的第一轮应记直链返回 running：%+v %v", q3, err)
	}
	ref.State = q3.State
	q4, err := env.exec.Query(context.Background(), snap, ref)
	if err != nil || q4.Status != provider.StatusSucceeded || len(q4.Outputs) != 1 {
		t.Fatalf("第四次应下载直链并成功：%+v %v", q4, err)
	}
	if out := q4.Outputs[0]; out.Type != provider.OutputAsset || out.AssetID != 77 || out.MediaType != "video" {
		t.Fatalf("产物应是落库的 video 素材：%+v", out)
	}
	if saver.body != "MP4DATA" || saver.got.Kind != "video" || saver.got.UserID != 9 {
		t.Fatalf("二进制应按 video 落库：%+v %q", saver.got, saver.body)
	}
}

// succeeded 但没有 video_url：按失败处理，不能死循环轮询。
func TestSeedanceSucceededWithoutURL(t *testing.T) {
	srv, _ := newAPIVideoUpstream(t, newAPIVideoJSON(`{"id":"cgt-x","status":"succeeded"}`))
	env := newSeedanceEnv(t, nil)
	q, err := env.exec.Query(context.Background(), env.snapshot(srv.URL), provider.TaskRef{ID: 1, ProviderTaskID: "x"})
	if err != nil {
		t.Fatal(err)
	}
	if q.Status != provider.StatusFailed || q.ErrorMessage == "" {
		t.Fatalf("无 video_url 的 succeeded 应按失败处理：%+v", q)
	}
}

// HTTP 非 2xx 分类：Ark 的 {code,message} 顶层错误要带出原文；限流 / 5xx 交给宿主重试。
func TestSeedanceClassifyHTTPErrors(t *testing.T) {
	cases := []struct {
		name    string
		status  int
		body    string
		class   provider.ErrorClass
		code    string
		message string
	}{
		{"Ark 参数错误", 400, `{"code":"InvalidParameter.VideoDuration","message":"duration must be 5-10"}`,
			provider.ClassTerminal, "InvalidParameter.VideoDuration", "duration must be 5-10"},
		{"额度不足", 429, `{"code":"AccessDenied.Arrears","message":"account is in arrears"}`, provider.ClassProviderBalance, "", ""},
		{"限流重试", 429, `{"code":"Throttling.RateQuota","message":"too many requests"}`, provider.ClassRetryable, "", ""},
		{"上游 5xx 重试", 503, `bad gateway`, provider.ClassRetryable, "", ""},
	}
	env := newSeedanceEnv(t, nil)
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

// srvBase 由请求 Host 拼 http 绝对地址（测试里的成品直链要指向同一个 httptest 服务）。
func srvBase(host string) string {
	return "http://" + host
}
