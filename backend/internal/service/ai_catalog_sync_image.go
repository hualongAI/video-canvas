package service

import (
	"context"
	"encoding/json"
	"strings"

	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
)

const (
	catalogSyncImagePromptMax = 32000
	catalogSyncImageRefMaxMB  = 50
)

// buildImageCatalogSyncPayload 读取现有图片模型并逐条比对 /v1/image-models，返回可确认的预览 payload。
func (s *AIConfigService) buildImageCatalogSyncPayload(ctx context.Context, channel string, catalog *provider.ImageCatalog) (*catalogSyncPayload, error) {
	existing, maxSort, taken, err := s.catalogSyncExistingModels(ctx, channel, catalogSyncKindImage)
	if err != nil {
		return nil, err
	}
	byUpstream := make(map[string]catalogSyncExisting, len(existing))
	for _, item := range existing {
		if _, ok := byUpstream[item.UpstreamModel]; !ok {
			byUpstream[item.UpstreamModel] = item
		}
	}
	payload := &catalogSyncPayload{
		Channel: channel, Kind: catalogSyncKindImage,
		CatalogRevision: catalog.Revision, CatalogETag: catalog.ETag,
		Models: make([]catalogSyncStoredModel, 0, len(catalog.Models)),
	}
	nextSort := maxSort + 10
	seenUpstream := make(map[string]bool, len(catalog.Models))
	for _, item := range catalog.Models {
		stored, err := s.catalogSyncPlanImageModel(ctx, channel, item, byUpstream, taken, &nextSort, seenUpstream)
		if err != nil {
			return nil, err
		}
		if stored.Action != "" {
			payload.Models = append(payload.Models, stored)
		}
	}
	payload.Summary = summarizeCatalogSync(payload.Models)
	return payload, nil
}

// catalogSyncPlanImageModel 为一条图片目录模型计算 create / update / unchanged / skipped。
func (s *AIConfigService) catalogSyncPlanImageModel(
	ctx context.Context,
	channel string,
	item provider.ImageCatalogModel,
	byUpstream map[string]catalogSyncExisting,
	taken map[string]bool,
	nextSort *int,
	seen map[string]bool,
) (catalogSyncStoredModel, error) {
	name := strings.TrimSpace(item.ID)
	if name == "" || seen[name] {
		return catalogSyncStoredModel{}, nil
	}
	seen[name] = true
	item.ID = name
	caps, issues := catalogSyncImageCapabilities(item)
	displayName := strings.TrimSpace(item.DisplayName)
	if displayName == "" {
		displayName = name
	}
	if existing, found := byUpstream[name]; found {
		return s.catalogSyncPlanExistingImage(ctx, existing, item, displayName, caps, issues), nil
	}
	return catalogSyncPlanNewImage(channel, item, displayName, caps, issues, taken, nextSort), nil
}

// catalogSyncPlanNewImage 生成未启用的图片模型草稿；新模型必须人工确认后再按需启用。
func catalogSyncPlanNewImage(
	channel string,
	item provider.ImageCatalogModel,
	displayName string,
	caps modelcfg.Capabilities,
	issues []modelcfg.Issue,
	taken map[string]bool,
	nextSort *int,
) catalogSyncStoredModel {
	key := importModelKey(item.ID, channel, taken)
	sortNo := *nextSort
	*nextSort += 10
	out := catalogSyncStoredModel{Key: key, UpstreamModel: item.ID, DisplayName: displayName}
	if len(issues) > 0 {
		out.Action, out.Issue = "skipped", aiFormatIssues(issues)
		return out
	}
	body, err := catalogSyncNewImageBody(key, displayName, channel, item.ID, sortNo, caps, item.Capabilities.Description)
	if err != nil {
		out.Action, out.Issue = "skipped", err.Error()
		return out
	}
	parsed, parseIssues := modelcfg.ParseModel(body)
	if len(parseIssues) > 0 || parsed == nil {
		out.Action, out.Issue = "skipped", "模型草稿校验未通过："+aiFormatIssues(parseIssues)
		return out
	}
	taken[key] = true
	out.Action = "create"
	out.AfterBody = body
	out.AfterFingerprint = catalogSyncFingerprint(body, false, sortNo)
	out.After = catalogSyncSummaryOf(*parsed, false, sortNo)
	return out
}

// catalogSyncPlanExistingImage 只更新已有图片模型的能力与协议版本，保留启停、排序、定价和渠道。
func (s *AIConfigService) catalogSyncPlanExistingImage(
	ctx context.Context,
	existing catalogSyncExisting,
	item provider.ImageCatalogModel,
	displayName string,
	caps modelcfg.Capabilities,
	issues []modelcfg.Issue,
) catalogSyncStoredModel {
	out := catalogSyncStoredModel{
		Key: existing.Key, UpstreamModel: item.ID, DisplayName: displayName,
		BeforeBody:        append(json.RawMessage(nil), existing.Body...),
		BeforeFingerprint: catalogSyncFingerprint(existing.Body, existing.Enabled, existing.Sort),
	}
	var before map[string]any
	if decodeCatalogJSON(existing.Body, &before) != nil {
		out.Action, out.Issue = "skipped", "现有模型正文不是合法 JSON 对象"
		return out
	}
	out.Before = catalogSyncExistingSummary(before, existing)
	if len(issues) > 0 {
		out.Action, out.Issue = "skipped", aiFormatIssues(issues)
		return out
	}
	if kind, _ := before["kind"].(string); strings.TrimSpace(kind) != catalogSyncKindImage {
		out.Action, out.Issue = "skipped", "同名上游模型不是图片类型，拒绝覆盖"
		return out
	}
	plugin, version, _ := catalogSyncProtocolOf(before)
	if plugin != catalogSyncImagePlugin {
		out.Action, out.Issue = "skipped", "同名上游模型不是 openai-image 协议，拒绝覆盖"
		return out
	}
	if promptMax, ok := catalogSyncExistingPromptMax(before); ok {
		caps.Prompt.MaxLength = promptMax
	}
	targetVersion := version
	protocolChanged := false
	if catalogSyncImageVersionNeedsUpgrade(version) {
		targetVersion = catalogSyncImageVersion
		protocolChanged = true
	}
	beforeCaps, _ := json.Marshal(before["capabilities"])
	newCaps, _ := json.Marshal(caps)
	if catalogSyncCapabilitySignature(beforeCaps) == catalogSyncCapabilitySignature(newCaps) && !protocolChanged {
		out.Action = "unchanged"
		out.After = out.Before
		return out
	}
	before["capabilities"] = caps
	if protocolChanged && !catalogSyncSetImageProtocolVersion(before, targetVersion) {
		out.Action, out.Issue = "skipped", "现有图片模型缺少 channels[0].protocol，拒绝更新"
		return out
	}
	if label, _ := before["label"].(string); strings.TrimSpace(label) == "" {
		before["label"] = displayName
	}
	afterBody, err := json.Marshal(before)
	if err != nil {
		out.Action, out.Issue = "skipped", "编码更新后的模型配置失败"
		return out
	}
	if existing.Enabled {
		if _, err := s.checkEnableable(ctx, existing.Key, afterBody); err != nil {
			out.Action, out.Issue = "skipped", "已启用模型更新后无法通过启用检查："+catalogSyncBusinessMessage(err)
			return out
		}
	}
	out.AfterBody = afterBody
	out.AfterFingerprint = catalogSyncFingerprint(afterBody, existing.Enabled, existing.Sort)
	out.After = catalogSyncSummaryFromBody(afterBody, existing.Enabled, existing.Sort)
	out.Action = "update"
	return out
}

// catalogSyncImageCapabilities 将主站公开图片目录转换为画布能力；无法完整映射时返回 issue 让模型跳过。
func catalogSyncImageCapabilities(item provider.ImageCatalogModel) (modelcfg.Capabilities, []modelcfg.Issue) {
	src := item.Capabilities
	ops, issues := catalogSyncImageOps(src)
	if len(issues) > 0 {
		return modelcfg.Capabilities{}, issues
	}
	refs, refIssues := catalogSyncImageRefs(src, ops)
	params := catalogSyncImageParams(src)
	caps := modelcfg.Capabilities{
		Ops: ops, Refs: refs,
		Prompt: modelcfg.PromptSpec{MaxLength: catalogSyncImagePromptMax},
		Params: params,
	}
	issues = append(issues, refIssues...)
	issues = append(issues, catalogSyncImageParamIssues(src)...)
	if len(issues) > 0 {
		return caps, issues
	}
	return caps, catalogSyncImageLocalCapabilityIssues(caps)
}

// catalogSyncImageOps 读取图片生成方式；兼容上游只给 modes 的情况，并只接受 t2i / i2i。
func catalogSyncImageOps(src provider.ImageCatalogCapabilities) ([]string, []modelcfg.Issue) {
	raw := src.Ops
	if len(raw) == 0 {
		raw = catalogSyncImageOpsFromModes(src.Modes)
	}
	seen := map[string]bool{}
	out := make([]string, 0, 2)
	issues := make([]modelcfg.Issue, 0)
	for _, value := range raw {
		op := strings.ToLower(strings.TrimSpace(value))
		if op != modelcfg.OpT2I && op != modelcfg.OpI2I {
			if op != "" {
				issues = append(issues, modelcfg.Issue{
					Path: "capabilities.ops", Message: "画布暂不支持图片生成方式：" + strings.TrimSpace(value),
				})
			}
			continue
		}
		if seen[op] {
			continue
		}
		seen[op] = true
		out = append(out, op)
	}
	if len(out) == 0 {
		return nil, []modelcfg.Issue{{Path: "capabilities.ops", Message: "上游未声明可用的图片生成方式"}}
	}
	return out, issues
}

// catalogSyncImageOpsFromModes 把 text-to-image / image-to-image 规范成画布 op。
func catalogSyncImageOpsFromModes(modes []string) []string {
	out := make([]string, 0, len(modes))
	for _, mode := range modes {
		switch strings.ToLower(strings.TrimSpace(mode)) {
		case "text-to-image", "t2i":
			out = append(out, modelcfg.OpT2I)
		case "image-to-image", "i2i":
			out = append(out, modelcfg.OpI2I)
		}
	}
	return out
}

// catalogSyncImageRefs 把最多参考图数量转换成画布 refs；图生图开启参考图，其他素材固定关闭。
func catalogSyncImageRefs(src provider.ImageCatalogCapabilities, ops []string) (modelcfg.Refs, []modelcfg.Issue) {
	refs := modelcfg.Refs{}
	if !containsCatalogString(ops, modelcfg.OpI2I) {
		return refs, nil
	}
	if src.MaxInputImages < 1 {
		return refs, []modelcfg.Issue{{Path: "capabilities.max_input_images", Message: "图生图必须声明至少 1 张参考图上限"}}
	}
	maxImages := src.MaxInputImages
	if maxImages > catalogSyncMaxRefCount {
		maxImages = catalogSyncMaxRefCount
	}
	refs.Image = modelcfg.RefSpec{On: true, Max: maxImages, MaxMB: catalogSyncImageRefMaxMB}
	return refs, nil
}
