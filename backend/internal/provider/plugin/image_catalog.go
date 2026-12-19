package plugin

import (
	"context"
	"fmt"

	"video-canvas/internal/provider"
)

// ListImageCatalog 实现 provider.ModelLister：GET {base_url}/v1/image-models。
// 请求、限流、SSRF 防护、渠道自定义头和鉴权与普通模型拉取一致；错误信息不回显响应原文和 Key。
func (e *Executor) ListImageCatalog(ctx context.Context, ch provider.ChannelSnapshot, apiKey string) (*provider.ImageCatalog, error) {
	spec := catalogFetchSpec{
		resource: "image-models", label: "图片模型",
		maxBytes: provider.MaxImageCatalogBytes, maxModels: provider.MaxImageCatalogModels,
	}
	body, err := e.fetchCatalog(ctx, ch, apiKey, spec)
	if err != nil {
		return nil, err
	}
	var catalog provider.ImageCatalog
	if err := decodeCatalogJSON(body, &catalog); err != nil || catalog.Models == nil {
		return nil, &provider.PullError{Reason: provider.PullFormat, Message: "上游返回的不是图片模型目录（缺少 data 数组）"}
	}
	if len(catalog.Models) > spec.maxModels {
		return nil, &provider.PullError{Reason: provider.PullTooLarge,
			Message: fmt.Sprintf("上游返回了 %d 个图片模型，超过上限 %d", len(catalog.Models), spec.maxModels)}
	}
	return &catalog, nil
}
