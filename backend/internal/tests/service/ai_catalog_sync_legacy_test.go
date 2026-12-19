package service_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
)

const legacyCatalogOldCaps = `{"ops":["t2v"],"refs":{"image":{"on":false,"max":0,"max_mb":0},"video":{"on":false,"max":0,"max_mb":0},"audio":{"on":false,"max":0,"max_mb":0}},"prompt":{"max_length":10000},"params":{"duration":{"type":"number","label":"时长","open":true,"min":1,"max":15,"default":5,"unit":"秒"}}}`

func legacyCatalogDurationWithOptions() provider.VideoCatalogParam {
	return provider.VideoCatalogParam{
		Name: "duration", Type: "number", Label: "时长", Open: true,
		Min: catalogIntPtr(4), Max: catalogIntPtr(12), Step: catalogIntPtr(4),
		Options: []any{4, 8, 12}, Default: 8, Unit: "秒",
	}
}

func legacyCatalogAspectRatio() provider.VideoCatalogParam {
	return provider.VideoCatalogParam{
		Name: "aspect_ratio", Type: "enum", Label: "画面比例", Open: true,
		Options: []any{"16:9", "9:16"}, Default: "16:9",
	}
}

func decodeCatalogBody(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var body map[string]any
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Fatalf("模型正文不是合法 JSON：%v", err)
	}
	return body
}

func catalogBodyProtocol(t *testing.T, body map[string]any) map[string]any {
	t.Helper()
	channels, ok := body["channels"].([]any)
	if !ok || len(channels) == 0 {
		t.Fatalf("模型缺少 channels：%v", body)
	}
	channel, _ := channels[0].(map[string]any)
	protocol, ok := channel["protocol"].(map[string]any)
	if !ok {
		t.Fatalf("模型缺少 protocol：%v", body)
	}
	return protocol
}

func TestCatalogSyncLegacy230CompatibleUpdateKeepsProtocol(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	settings := []map[string]any{
		{"as": "url", "dialect": "jws"},
		{"as": "dataUrl", "dialect": "jws-full"},
		{"as": "base64", "dialect": "xai"},
	}
	keys := []string{"legacy-jws", "legacy-jws-full", "legacy-xai"}
	upstreams := []string{"Legacy JWS", "Legacy JWS Full", "Legacy XAI"}
	for i := range keys {
		seedCatalogModelWithSettings(t, env.repo, keys[i], upstreams[i], upstreams[i], 10+i*10,
			false, legacyCatalogOldCaps, "new-api-video", "2.3.0", settings[i])
	}
	env.provider.Catalog = &provider.VideoCatalog{
		Object: "list", Revision: 2,
		Models: []provider.VideoCatalogModel{
			{
				ID: "Legacy JWS", DisplayName: "Legacy JWS",
				Capabilities: provider.VideoCatalogCapabilities{
					Ops:    []string{"t2v", "i2v"},
					Refs:   catalogRefs(4, 0, 0),
					Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
					Params: []provider.VideoCatalogParam{
						legacyCatalogDurationWithOptions(), catalogOption("720p", "1080p"), legacyCatalogAspectRatio(),
					},
				},
			},
			{
				ID: "Legacy JWS Full", DisplayName: "Legacy JWS Full",
				Capabilities: provider.VideoCatalogCapabilities{
					Ops:    []string{"t2v", "i2v", "omni", "flf"},
					Refs:   catalogRefs(4, 2, 2),
					Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
					Params: []provider.VideoCatalogParam{
						legacyCatalogDurationWithOptions(), catalogOption("720p", "1080p"), legacyCatalogAspectRatio(),
					},
				},
			},
			{
				ID: "Legacy XAI", DisplayName: "Legacy XAI",
				Capabilities: provider.VideoCatalogCapabilities{
					Ops:    []string{"t2v", "i2v", "omni", "flf"},
					Refs:   catalogRefs(4, 0, 0),
					Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
					Params: []provider.VideoCatalogParam{
						legacyCatalogDurationWithOptions(), catalogOption("720p", "1080p"), legacyCatalogAspectRatio(),
					},
				},
			},
		},
	}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Summary.Update != 3 || preview.Summary.Skipped != 0 {
		t.Fatalf("兼容的 2.3.0 模型应全部更新：%+v", preview.Summary)
	}
	applied, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
	if err != nil || applied.Updated != 3 || applied.Skipped != 0 {
		t.Fatalf("应用兼容 2.3.0 更新失败：%+v %v", applied, err)
	}
	for i, key := range keys {
		rev, err := env.repo.GetModelConfig(ctx, key)
		if err != nil {
			t.Fatal(err)
		}
		body := decodeCatalogBody(t, rev.BodyJSON)
		protocol := catalogBodyProtocol(t, body)
		if protocol["version"] != "2.3.0" {
			t.Fatalf("%s 不应被自动升级协议版本：%v", key, protocol)
		}
		savedSettings, _ := protocol["settings"].(map[string]any)
		if savedSettings["dialect"] != settings[i]["dialect"] || savedSettings["as"] != settings[i]["as"] {
			t.Fatalf("%s 协议设置应保留：%v", key, savedSettings)
		}
		caps, _ := body["capabilities"].(map[string]any)
		if len(caps["ops"].([]any)) < 2 {
			t.Fatalf("%s 能力应已更新：%v", key, caps)
		}
	}
}

func TestCatalogSyncLegacy230RejectsUnsupportedCapabilities(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name      string
		dialect   string
		caps      provider.VideoCatalogCapabilities
		wantIssue []string
	}{
		{
			name: "不支持源视频操作", dialect: "jws-full",
			caps: provider.VideoCatalogCapabilities{
				Ops:    []string{"t2v", "edit", "extend", "upscale"},
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
			},
			wantIssue: []string{"edit", "extend", "upscale", "3.0.0", "人工升级"},
		},
		{
			name: "jws 不支持首尾帧", dialect: "",
			caps: provider.VideoCatalogCapabilities{
				Ops: []string{"flf"}, Refs: catalogRefs(2, 0, 0),
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
			},
			wantIssue: []string{"flf", "jws", "3.0.0", "人工升级"},
		},
		{
			name: "jws 不接收参考视频", dialect: "jws",
			caps: provider.VideoCatalogCapabilities{
				Ops: []string{"omni"}, Refs: catalogRefs(2, 2, 0),
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
			},
			wantIssue: []string{"refs.video", "参考视频", "3.0.0", "人工升级"},
		},
		{
			name: "jws 不接收参考音频", dialect: "jws",
			caps: provider.VideoCatalogCapabilities{
				Ops: []string{"omni"}, Refs: catalogRefs(2, 0, 2),
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
			},
			wantIssue: []string{"refs.audio", "参考音频", "3.0.0", "人工升级"},
		},
		{
			name: "xai 不接收参考视频", dialect: "xai",
			caps: provider.VideoCatalogCapabilities{
				Ops: []string{"omni"}, Refs: catalogRefs(2, 2, 0),
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
			},
			wantIssue: []string{"xai", "refs.video", "参考视频", "3.0.0", "人工升级"},
		},
		{
			name: "xai 不接收参考音频", dialect: "xai",
			caps: provider.VideoCatalogCapabilities{
				Ops: []string{"omni"}, Refs: catalogRefs(2, 0, 2),
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
			},
			wantIssue: []string{"xai", "refs.audio", "参考音频", "3.0.0", "人工升级"},
		},
		{
			name: "不支持 generate_audio", dialect: "jws-full",
			caps: provider.VideoCatalogCapabilities{
				Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{
					catalogDuration(2, 10, 5),
					{Name: "generate_audio", Type: "boolean", Label: "生成音频", Open: true, Default: true},
				},
			},
			wantIssue: []string{"generate_audio", "3.0.0", "人工升级"},
		},
		{
			name: "不支持 string 参数", dialect: "jws-full",
			caps: provider.VideoCatalogCapabilities{
				Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{
					catalogDuration(2, 10, 5),
					{Name: "style", Type: "string", Label: "风格", Open: true, Default: "写实"},
				},
			},
			wantIssue: []string{"string", "style", "3.0.0", "人工升级"},
		},
		{
			name: "不支持额外 number 参数", dialect: "jws-full",
			caps: provider.VideoCatalogCapabilities{
				Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{
					catalogDuration(2, 10, 5),
					{
						Name: "seed", Type: "number", Label: "随机种子", Open: true,
						Min: catalogIntPtr(1), Max: catalogIntPtr(10), Default: 1, Options: []any{1, 5, 10},
					},
				},
			},
			wantIssue: []string{"seed", "3.0.0", "人工升级"},
		},
		{
			name: "resolution 类型不匹配", dialect: "jws-full",
			caps: provider.VideoCatalogCapabilities{
				Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{
					catalogDuration(2, 10, 5),
					{
						Name: "resolution", Type: "number", Label: "清晰度", Open: true,
						Min: catalogIntPtr(1), Max: catalogIntPtr(2), Default: 1,
					},
				},
			},
			wantIssue: []string{"resolution", "3.0.0", "人工升级"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := newCatalogSyncEnv(t)
			settings := map[string]any{}
			if tc.dialect != "" {
				settings["dialect"] = tc.dialect
			}
			seedCatalogModelWithSettings(t, env.repo, "legacy-model", "Legacy Model", "Legacy Model", 10,
				true, legacyCatalogOldCaps, "new-api-video", "2.3.0", settings)
			before, err := env.repo.GetModelConfig(ctx, "legacy-model")
			if err != nil {
				t.Fatal(err)
			}
			env.provider.Catalog = &provider.VideoCatalog{
				Object: "list", Revision: 3,
				Models: []provider.VideoCatalogModel{{
					ID: "Legacy Model", DisplayName: "Legacy Model", Capabilities: tc.caps,
				}},
			}
			preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
			if err != nil {
				t.Fatal(err)
			}
			if preview.Summary.Skipped != 1 || preview.Summary.Update != 0 || len(preview.Models) != 1 {
				t.Fatalf("不兼容的旧协议模型必须跳过：%+v", preview)
			}
			item := preview.Models[0]
			if item.Action != "skipped" || len(item.Draft) != 0 || item.After != nil {
				t.Fatalf("旧协议模型不应生成更新草稿：%+v", item)
			}
			for _, want := range tc.wantIssue {
				if !strings.Contains(item.Issue, want) {
					t.Fatalf("issue 缺少 %q：%s", want, item.Issue)
				}
			}
			applied, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
			if err != nil {
				t.Fatal(err)
			}
			if applied.Skipped != 1 || applied.Applied != 0 || applied.Updated != 0 {
				t.Fatalf("应用批次必须跳过不兼容模型：%+v", applied)
			}
			ptr, err := env.repo.GetModelPointer(ctx, "legacy-model")
			if err != nil || !ptr.Enabled || ptr.Sort != 10 {
				t.Fatalf("原启用状态与排序不能被改动：%+v %v", ptr, err)
			}
			after, err := env.repo.GetModelConfig(ctx, "legacy-model")
			if err != nil {
				t.Fatal(err)
			}
			if string(after.BodyJSON) != string(before.BodyJSON) {
				t.Fatalf("跳过模型的配置不能被改动：\nbefore=%s\nafter=%s", before.BodyJSON, after.BodyJSON)
			}
		})
	}
}

func TestCatalogSyncVersion300UpdatesNewCapabilities(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	seedCatalogModelWithSettings(t, env.repo, "modern-model", "Modern Model", "Modern Model", 10,
		false, legacyCatalogOldCaps, "new-api-video", "3.0.0", map[string]any{})
	env.provider.Catalog = &provider.VideoCatalog{
		Object: "list", Revision: 4,
		Models: []provider.VideoCatalogModel{{
			ID: "Modern Model", DisplayName: "Modern Model",
			Capabilities: provider.VideoCatalogCapabilities{
				Ops:    []string{"t2v", "i2v", "omni", "flf", "edit", "extend", "upscale"},
				Refs:   catalogRefs(4, 2, 2),
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{
					legacyCatalogDurationWithOptions(),
					catalogOption("720p", "1080p"),
					legacyCatalogAspectRatio(),
					{Name: "generate_audio", Type: "boolean", Label: "生成音频", Open: true, Default: true},
					{Name: "style", Type: "string", Label: "风格", Open: true, Default: "电影感"},
					{
						Name: "seed", Type: "number", Label: "随机种子", Open: true,
						Min: catalogIntPtr(1), Max: catalogIntPtr(10), Default: 1, Options: []any{1, 5, 10},
					},
				},
			},
		}},
	}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Summary.Update != 1 || preview.Summary.Skipped != 0 {
		t.Fatalf("3.0.0 模型应正常更新：%+v", preview.Summary)
	}
	applied, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
	if err != nil || applied.Updated != 1 || applied.Skipped != 0 {
		t.Fatalf("应用 3.0.0 更新失败：%+v %v", applied, err)
	}
	rev, err := env.repo.GetModelConfig(ctx, "modern-model")
	if err != nil {
		t.Fatal(err)
	}
	body := decodeCatalogBody(t, rev.BodyJSON)
	protocol := catalogBodyProtocol(t, body)
	if protocol["version"] != "3.0.0" {
		t.Fatalf("3.0.0 模型协议版本应保持不变：%v", protocol)
	}
	caps, _ := body["capabilities"].(map[string]any)
	ops, _ := caps["ops"].([]any)
	if len(ops) != 7 {
		t.Fatalf("3.0.0 模型应写入完整 ops：%v", caps)
	}
	params, _ := caps["params"].(map[string]any)
	for _, name := range []string{"generate_audio", "style", "seed"} {
		if _, ok := params[name]; !ok {
			t.Fatalf("3.0.0 模型缺少新参数 %s：%v", name, params)
		}
	}
	if params["style"].(map[string]any)["type"] != modelcfg.ParamString {
		t.Fatalf("string 参数应保留：%v", params["style"])
	}
}

func TestCatalogSyncFutureVersionDoesNotUseLegacyGuard(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	seedCatalogModelWithSettings(t, env.repo, "future-model", "Future Model", "Future Model", 10,
		false, legacyCatalogOldCaps, "new-api-video", "3.1.0", map[string]any{})
	env.provider.Catalog = &provider.VideoCatalog{
		Object: "list", Revision: 5,
		Models: []provider.VideoCatalogModel{{
			ID: "Future Model", DisplayName: "Future Model",
			Capabilities: provider.VideoCatalogCapabilities{
				Ops:    []string{"t2v", "edit"},
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{
					legacyCatalogDurationWithOptions(),
					{Name: "generate_audio", Type: "boolean", Label: "生成音频", Open: true, Default: true},
				},
			},
		}},
	}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Summary.Update != 1 || preview.Summary.Skipped != 0 {
		t.Fatalf("3.x 后续版本不应套用 2.3.0 旧协议限制：%+v", preview.Summary)
	}
}
