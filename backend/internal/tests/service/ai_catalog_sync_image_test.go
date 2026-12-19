package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
	"video-canvas/internal/repository"
	. "video-canvas/internal/service"
	"video-canvas/internal/service/aiconfigfake"
)

func seedCatalogImageModel(t *testing.T, repo *aiconfigfake.MemRepo, key, upstream, plugin, version string, enabled bool) {
	t.Helper()
	body := map[string]any{
		"key": key, "kind": "image", "label": "旧 " + upstream,
		"hint": "人工保留提示", "vendor": "custom-vendor", "deadline": "10m",
		"enabled": enabled, "sort": 40,
		"channels": []any{map[string]any{
			"channel": "main", "upstream_model": upstream,
			"protocol": map[string]any{
				"plugin": plugin, "version": version,
				"settings": map[string]any{"pathPrefix": "/v1"},
			},
		}},
		"capabilities": map[string]any{
			"ops": []any{"t2i", "i2i"},
			"refs": map[string]any{
				"image": map[string]any{"on": true, "max": 4, "max_mb": 50},
				"video": map[string]any{"on": false, "max": 0, "max_mb": 0},
				"audio": map[string]any{"on": false, "max": 0, "max_mb": 0},
			},
			"prompt": map[string]any{"max_length": 1023},
			"params": map[string]any{},
		},
		"pricing": map[string]any{"billing": "per_call", "external_billing": true, "unit": 0},
	}
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.SaveModel(context.Background(), repository.SaveModelInput{
		Pointer:        repository.ConfigPointer{Target: model.ConfigTargetModel, Key: key, Kind: "image"},
		Body:           raw,
		CreatedBy:      1,
		InitialEnabled: enabled,
		InitialSort:    40,
	}); err != nil {
		t.Fatal(err)
	}
}

func imageCatalogFixture() *provider.ImageCatalog {
	rich := provider.ImageCatalogModel{
		ID: "nano-banana-3", DisplayName: "Nano Banana 3", Enabled: true,
		Billing: provider.ImageCatalogBilling{
			PricingMode: "fixed", CountUnit: "image", ResolutionSKU: true, DefaultResolution: "1K",
		},
		Capabilities: provider.ImageCatalogCapabilities{
			Ops:   []string{"t2i", "i2i"},
			Sizes: []string{"auto", "1:1"}, Resolutions: []string{"1K", "2K", "4K", "8K"},
			Qualities: []string{"auto"}, OutputFormats: []string{"png", "jpeg", "webp", "gif", "svg"},
			Moderations: []string{"auto", "low"}, ThinkingLevels: []string{"minimal", "medium", "high"},
			MaxInputImages: 14, MaxOutputImages: 1,
			SupportsMask: true, SupportsBackground: true, SupportsCustomSize: true,
			SupportsMarkup: true, SupportsParameterPassthrough: true,
			PassthroughParameters: []string{"size", "output_format", "output_compression", "background", "moderation"},
			Parameters: []provider.ImageCatalogParameter{
				{Name: "background", Type: "string", Description: "背景选择"},
				{Name: "layer_decomposition", Type: "boolean", Description: "开启图层拆分"},
				{Name: "thinking_level", Type: "string", Description: "思考强度"},
			},
			Description: "支持透明背景、思考强度和图层拆分",
		},
		Defaults: map[string]any{"resolution": "1K"},
	}
	existing := provider.ImageCatalogModel{
		ID: "seedream-5.5", DisplayName: "Seedream 5.5", Enabled: true,
		Billing: provider.ImageCatalogBilling{
			PricingMode: "fixed", CountUnit: "image", ResolutionSKU: true, DefaultResolution: "1K",
		},
		Capabilities: provider.ImageCatalogCapabilities{
			Ops: []string{"t2i", "i2i"}, Sizes: []string{"auto", "1:1"},
			Resolutions: []string{"1K", "1.5K", "2K"}, Qualities: []string{"auto"},
			MaxInputImages: 10, MaxOutputImages: 1,
			SupportsParameterPassthrough: true,
			PassthroughParameters:        []string{"size", "output_format", "output_compression", "background", "moderation"},
		},
		Defaults: map[string]any{"resolution": "1K"},
	}
	return &provider.ImageCatalog{
		Object: "list", Revision: 8, ETag: `"image-etag"`,
		Models: []provider.ImageCatalogModel{rich, existing},
	}
}

func TestCatalogSyncImagePreviewApplyAndRollback(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	seedCatalogImageModel(t, env.repo, "existing-image", "seedream-5.5", "openai-image", "1.4.1", false)
	env.image.Catalog = imageCatalogFixture()

	preview, err := env.cfg.PreviewCatalogSyncKind(ctx, 7, "main", "image")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Kind != "image" || preview.CatalogRevision != 8 || preview.CatalogETag != `"image-etag"` {
		t.Fatalf("预览头信息不对：%+v", preview)
	}
	if preview.Summary != (CatalogSyncSummary{Create: 1, Update: 1}) {
		t.Fatalf("summary = %+v", preview.Summary)
	}
	byAction := map[string]CatalogSyncPreviewModel{}
	for _, item := range preview.Models {
		byAction[item.Action] = item
	}
	created := byAction["create"]
	if created.Key == "" || created.UpstreamModel != "nano-banana-3" || len(created.Draft) == 0 {
		t.Fatalf("新图片模型预览不对：%+v", created)
	}
	var draft map[string]any
	if err := json.Unmarshal(created.Draft, &draft); err != nil {
		t.Fatal(err)
	}
	if draft["kind"] != "image" || draft["enabled"] != false {
		t.Fatalf("新图片模型应为未启用 image：%v", draft)
	}
	channels := draft["channels"].([]any)
	protocol := channels[0].(map[string]any)["protocol"].(map[string]any)
	if protocol["plugin"] != "openai-image" || protocol["version"] != "1.4.2" {
		t.Fatalf("新图片模型协议不对：%v", protocol)
	}
	if protocol["settings"].(map[string]any)["pathPrefix"] != "/v1" {
		t.Fatalf("新图片模型路径前缀不对：%v", protocol["settings"])
	}
	caps := draft["capabilities"].(map[string]any)
	params := caps["params"].(map[string]any)
	for _, name := range []string{
		"size", "width", "height", "resolution", "quality", "n",
		"output_format", "background", "output_compression",
		"moderation", "thinking_level", "layer_decomposition", "mask", "markup",
	} {
		if _, ok := params[name]; !ok {
			t.Fatalf("缺少图片参数 %s：%v", name, params)
		}
	}
	outputFormat := params["output_format"].(map[string]any)
	formatOptions := outputFormat["options"].([]any)
	if len(formatOptions) != 5 || formatOptions[0] != "auto" || formatOptions[4] != "gif" ||
		!strings.Contains(outputFormat["hint"].(string), "svg") {
		t.Fatalf("输出格式应保留安全格式并明确隐藏 SVG：%v", outputFormat)
	}
	resolution := params["resolution"].(map[string]any)
	options := resolution["options"].([]any)
	if resolution["default"] != "auto" || len(options) != 5 || options[4] != "8K" {
		t.Fatalf("分辨率参数应包含 auto + 四档：%v", resolution)
	}
	refs := caps["refs"].(map[string]any)["image"].(map[string]any)
	if refs["on"] != true || refs["max"] != float64(14) || refs["max_mb"] != float64(50) {
		t.Fatalf("参考图能力不对：%v", refs)
	}

	updated := byAction["update"]
	if updated.Key != "existing-image" || updated.Before == nil || updated.After == nil ||
		updated.Before.PluginVersion != "1.4.1" || updated.After.PluginVersion != "1.4.2" {
		t.Fatalf("已有图片模型更新预览不对：%+v", updated)
	}

	if _, err := env.cfg.ApplyCatalogSync(ctx, 7, preview.Token, false); err == nil {
		t.Fatal("未确认不能应用图片目录同步")
	}
	applied, err := env.cfg.ApplyCatalogSync(ctx, 7, preview.Token, true)
	if err != nil {
		t.Fatal(err)
	}
	if applied.Applied != 2 || applied.Created != 1 || applied.Updated != 1 || applied.Skipped != 0 {
		t.Fatalf("应用结果不对：%+v", applied)
	}
	newPtr, err := env.repo.GetModelPointer(ctx, created.Key)
	if err != nil || newPtr.Kind != "image" || newPtr.Enabled {
		t.Fatalf("新图片模型落库不对：%+v %v", newPtr, err)
	}
	existingBody, err := env.repo.GetModelConfig(ctx, "existing-image")
	if err != nil {
		t.Fatal(err)
	}
	var updatedBody map[string]any
	if err := json.Unmarshal(existingBody.BodyJSON, &updatedBody); err != nil {
		t.Fatal(err)
	}
	if updatedBody["hint"] != "人工保留提示" || updatedBody["vendor"] != "custom-vendor" {
		t.Fatalf("更新不应覆盖人工提示和 vendor：%v", updatedBody)
	}
	if updatedBody["pricing"].(map[string]any)["external_billing"] != true {
		t.Fatalf("更新不应覆盖外部计费占位：%v", updatedBody["pricing"])
	}
	updatedCaps := updatedBody["capabilities"].(map[string]any)
	if updatedCaps["prompt"].(map[string]any)["max_length"] != float64(1023) {
		t.Fatalf("应保留人工配置的提示词上限：%v", updatedCaps["prompt"])
	}
	updatedParams := updatedCaps["params"].(map[string]any)
	for _, name := range []string{"output_format", "background", "output_compression", "moderation"} {
		if _, ok := updatedParams[name]; !ok {
			t.Fatalf("透传声明参数 %s 应映射到已有模型：%v", name, updatedParams)
		}
	}

	rolled, err := env.cfg.RollbackCatalogSync(ctx, 7, preview.Token)
	if err != nil {
		t.Fatal(err)
	}
	if rolled.Deleted != 1 || rolled.Restored != 1 || rolled.Skipped != 0 {
		t.Fatalf("回滚结果不对：%+v", rolled)
	}
	if _, err := env.repo.GetModelPointer(ctx, created.Key); !errors.Is(err, repository.ErrNotFound) {
		t.Fatalf("回滚应删除本次新建模型：%v", err)
	}
	restored, err := env.repo.GetModelConfig(ctx, "existing-image")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(restored.BodyJSON), `"version":"1.4.1"`) {
		t.Fatalf("回滚应恢复原图片模型：%s", restored.BodyJSON)
	}
}

func TestCatalogSyncImageSkipsUnknownOps(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	env.image.Catalog = &provider.ImageCatalog{
		Object: "list", Models: []provider.ImageCatalogModel{{
			ID: "future-image-op", DisplayName: "Future Image Op",
			Capabilities: provider.ImageCatalogCapabilities{
				Ops: []string{"t2i", "animate"}, Sizes: []string{"1:1"},
				MaxInputImages: 1, MaxOutputImages: 1,
			},
		}},
	}
	preview, err := env.cfg.PreviewCatalogSyncKind(ctx, 1, "main", "image")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Summary.Skipped != 1 || preview.Summary.Create != 0 || len(preview.Models) != 1 ||
		!strings.Contains(preview.Models[0].Issue, "生成方式") {
		t.Fatalf("未知图片生成方式必须 fail-closed 跳过：%+v", preview)
	}
}

func TestCatalogSyncImageSkipsUnsupportedParamsAndWrongProtocol(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	seedCatalogImageModel(t, env.repo, "wrong-plugin", "Model X", "other-image", "1.0.0", false)
	unsupported := imageCatalogFixture().Models[0]
	unsupported.ID, unsupported.DisplayName = "Model Unsupported", "Model Unsupported"
	unsupported.Capabilities.PassthroughParameters = append(unsupported.Capabilities.PassthroughParameters, "unknown_param")
	wrongProtocol := imageCatalogFixture().Models[1]
	wrongProtocol.ID, wrongProtocol.DisplayName = "Model X", "Model X"
	env.image.Catalog = &provider.ImageCatalog{
		Object: "list", Models: []provider.ImageCatalogModel{unsupported, wrongProtocol},
	}
	preview, err := env.cfg.PreviewCatalogSyncKind(ctx, 1, "main", "image")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Summary.Skipped != 2 || preview.Summary.Create != 0 || preview.Summary.Update != 0 {
		t.Fatalf("不支持的图片目录应整体跳过：%+v", preview)
	}
	for _, item := range preview.Models {
		if item.Issue == "" {
			t.Fatalf("跳过项必须说明原因：%+v", item)
		}
	}
}

func TestCatalogSyncImageKindValidationAndFetchError(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	if _, err := env.cfg.PreviewCatalogSyncKind(ctx, 1, "main", "audio"); err == nil {
		t.Fatal("不支持的 kind 必须拒绝")
	}
	env.image.Err = errors.New("upstream failed with sk-secret")
	_, err := env.cfg.PreviewCatalogSyncKind(ctx, 1, "main", "image")
	var be *errcode.Error
	if !errors.As(err, &be) || be.Code != errcode.ErrChannelPullFailed.Code {
		t.Fatalf("应包装成拉取失败业务错误：%v", err)
	}
	if strings.Contains(be.Msg, "sk-secret") || strings.Contains(be.Msg, "upstream failed") {
		t.Fatalf("错误信息不能泄露内部细节：%s", be.Msg)
	}
}

func TestAIChannelServiceFetchImageCatalogUsesChannelAccessAndRedactsKey(t *testing.T) {
	ctx := context.Background()
	env := newAchEnv(t)
	if _, err := env.svc.Create(ctx, createInput()); err != nil {
		t.Fatal(err)
	}
	if err := env.svc.SetSecret(ctx, 1, "main", "sk-image-catalog-secret"); err != nil {
		t.Fatal(err)
	}
	env.lister.ImageCatalog = &provider.ImageCatalog{
		Object: "list", Revision: 3, ETag: `"image-etag"`,
		Models: []provider.ImageCatalogModel{{ID: "seedream-5.5", DisplayName: "Seedream 5.5"}},
	}
	catalog, err := env.svc.FetchImageCatalog(ctx, "main")
	if err != nil {
		t.Fatal(err)
	}
	if catalog.Revision != 3 || len(catalog.Models) != 1 || env.lister.ImageCalls != 1 {
		t.Fatalf("图片目录读取结果不对：%+v calls=%d", catalog, env.lister.ImageCalls)
	}
	if env.lister.APIKey != "sk-image-catalog-secret" {
		t.Fatal("应把渠道 Key 作为 Bearer 传给拉取器")
	}
	env.lister.ImageErr = errors.New("upstream failed with sk-image-catalog-secret")
	_, err = env.svc.FetchImageCatalog(ctx, "main")
	var be *errcode.Error
	if !errors.As(err, &be) || be.Code != errcode.ErrChannelPullFailed.Code {
		t.Fatalf("应包装成拉取失败业务错误：%v", err)
	}
	if strings.Contains(be.Msg, "sk-image-catalog-secret") {
		t.Fatalf("错误信息不能泄露 Key：%s", be.Msg)
	}
}
