package service_test

import (
	"context"
	"encoding/json"
	"os"
	"testing"

	"video-canvas/internal/provider"
	. "video-canvas/internal/service"
)

// TestCatalogSyncImageMatchesSub2APICatalogFixture 用 sub2api 公开 /v1/image-models 响应校验所有模型都能生成有效草稿。
// fixture 必须是公开目录结构，不是 JWS 原始 catalog/models 响应；默认跳过，设置 SUB2API_IMAGE_CATALOG_FIXTURE 即可运行。
func TestCatalogSyncImageMatchesSub2APICatalogFixture(t *testing.T) {
	path := os.Getenv("SUB2API_IMAGE_CATALOG_FIXTURE")
	if path == "" {
		t.Skip("未设置 SUB2API_IMAGE_CATALOG_FIXTURE")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var catalog provider.ImageCatalog
	if err := json.Unmarshal(raw, &catalog); err != nil {
		t.Fatal(err)
	}
	if len(catalog.Models) == 0 {
		t.Fatal("fixture 没有图片模型")
	}
	env := newCatalogSyncEnv(t)
	env.image.Catalog = &catalog
	preview, err := env.cfg.PreviewCatalogSyncKind(context.Background(), 1, "main", "image")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Kind != "image" || preview.Summary.Create != len(catalog.Models) || preview.Summary.Skipped != 0 {
		t.Fatalf("真实图片目录未全部生成有效草稿：summary=%+v models=%d", preview.Summary, len(catalog.Models))
	}
	byUpstream := make(map[string]CatalogSyncPreviewModel, len(preview.Models))
	for _, item := range preview.Models {
		byUpstream[item.UpstreamModel] = item
	}
	hasPassthrough := func(item provider.ImageCatalogModel, name string) bool {
		for _, value := range item.Capabilities.PassthroughParameters {
			if value == name {
				return true
			}
		}
		return false
	}
	for _, item := range catalog.Models {
		previewItem := byUpstream[item.ID]
		var draft struct {
			Capabilities struct {
				Params map[string]any `json:"params"`
			} `json:"capabilities"`
		}
		if err := json.Unmarshal(previewItem.Draft, &draft); err != nil {
			t.Fatalf("%s 草稿解析失败：%v", item.ID, err)
		}
		want := make([]string, 0)
		if len(item.Capabilities.OutputFormats) > 0 || hasPassthrough(item, "output_format") {
			want = append(want, "output_format")
		}
		if item.Capabilities.SupportsBackground || hasPassthrough(item, "background") {
			want = append(want, "background")
		}
		if len(item.Capabilities.Moderations) > 0 || hasPassthrough(item, "moderation") {
			want = append(want, "moderation")
		}
		if hasPassthrough(item, "output_compression") {
			want = append(want, "output_compression")
		}
		if item.Capabilities.SupportsMarkup {
			want = append(want, "markup")
		}
		for _, param := range item.Capabilities.Parameters {
			want = append(want, param.Name)
		}
		for _, name := range want {
			if _, ok := draft.Capabilities.Params[name]; !ok {
				t.Fatalf("%s 草稿缺少目录已声明参数 %s", item.ID, name)
			}
		}
	}
}
