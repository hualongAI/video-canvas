package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
)

const (
	userGatewayDynamicModelPrefix     = "dyn1"
	userGatewayDynamicModelHashLen    = 32
	userGatewayDynamicFixedChannel    = "hualong-gateway"
	userGatewayDynamicPromptMaxLength = 4000
	userGatewayDynamicContextWindow   = 8192
	userGatewayDynamicContextOutput   = 1024
	userGatewayDynamicHint            = "当前提供基础提示词生成，参数能力与协议兼容性以模型实际支持为准；费用从华龙扣除"
)

type userGatewayDynamicProtocol struct {
	plugin   string
	version  string
	settings map[string]any
}

// userGatewayReviewedProtocol 是动态模板唯一允许使用的生产已审查协议版本。
// Agent 不走插件；audio 没有已审查的动态协议，不能借默认模板猜测。
func userGatewayReviewedProtocol(kind string) (userGatewayDynamicProtocol, bool) {
	switch kind {
	case modelcfg.KindImage:
		return userGatewayDynamicProtocol{plugin: "openai-image", version: "1.4.0"}, true
	case modelcfg.KindVideo:
		return userGatewayDynamicProtocol{plugin: "new-api-video", version: "2.2.0"}, true
	case modelcfg.KindText:
		// Chat Completions 是华龙网关兼容面最广的文本入口；显式覆盖插件默认的 /v1/responses。
		return userGatewayDynamicProtocol{
			plugin: "openai", version: "1.2.1",
			settings: map[string]any{"api": "chat_completions"},
		}, true
	case modelcfg.KindAgent:
		return userGatewayDynamicProtocol{}, true
	default:
		return userGatewayDynamicProtocol{}, false
	}
}

// userGatewayConfiguredModelState 是一个已解析模型配置的 upstream 与当前可接单状态。
// 它包含停用或运行时不可用模型，专门用于阻止同 ID 的动态 fallback 绕过运营停用。
type userGatewayConfiguredModelState struct {
	ModelKey      string
	Kind          string
	UpstreamModel string
	Available     bool
}

// userGatewayConfiguredModelCatalog 由 AIConfigService 实现，读取当前 Registry 中所有已解析配置。
type userGatewayConfiguredModelCatalog interface {
	// ConfiguredUserGatewayModels 返回指定用途的全部已发布配置（含不可用项），空用途返回所有用途。
	ConfiguredUserGatewayModels(ctx context.Context, kind string) ([]userGatewayConfiguredModelState, error)
}

// UserGatewayDynamicModelKey 生成画布可持久化的短动态模型 key。
// key 只包含用途和 SHA-256(kind, upstream) 的前 128 位，不含原始模型名，因而远低于 ModelKey 128 字符上限；
// 真实上游模型名必须在提交时用冻结 Key 重新查询 /v1/models 才能恢复。
func UserGatewayDynamicModelKey(kind, upstream string) (string, error) {
	kind, ok := normalizedUserGatewayDynamicKind(kind)
	if !ok {
		return "", errcode.ErrInvalidParams.WithMsg("动态模型用途不合法")
	}
	upstream = strings.TrimSpace(upstream)
	if upstream == "" {
		return "", errcode.ErrInvalidParams.WithMsg("动态模型 ID 不能为空")
	}
	sum := sha256.Sum256([]byte(kind + "\x00" + upstream))
	return fmt.Sprintf("%s:%s:%s", userGatewayDynamicModelPrefix, kind,
		hex.EncodeToString(sum[:])[:userGatewayDynamicModelHashLen]), nil
}

// UserGatewayDynamicModelKind 从短动态 key 中解析用途，不访问数据库、Key 或 /v1/models。
func UserGatewayDynamicModelKind(modelKey string) (kind string, ok bool) {
	parts := strings.Split(strings.TrimSpace(modelKey), ":")
	if len(parts) != 3 || parts[0] != userGatewayDynamicModelPrefix || len(parts[2]) != userGatewayDynamicModelHashLen {
		return "", false
	}
	if _, err := hex.DecodeString(parts[2]); err != nil {
		return "", false
	}
	return normalizedUserGatewayDynamicKind(parts[1])
}

// normalizedUserGatewayDynamicKind 只接受已有受审查协议路径或 Agent 直连的动态目录种类。
func normalizedUserGatewayDynamicKind(kind string) (string, bool) {
	kind = strings.TrimSpace(kind)
	_, ok := userGatewayReviewedProtocol(kind)
	if !ok {
		return "", false
	}
	return kind, true
}

// userGatewayDynamicModelInfo 构造未登记模型的安全目录项。
// /v1/models 不携带类型和参数能力，因此不能复用某个已登记模型的全部能力，也不能声称参考图、参考视频或高级参数兼容。
func userGatewayDynamicModelInfo(kind, upstream string) (provider.ModelInfo, error) {
	kind, ok := normalizedUserGatewayDynamicKind(kind)
	if !ok {
		return provider.ModelInfo{}, errcode.ErrInvalidParams.WithMsg("动态模型用途不合法")
	}
	upstream = strings.TrimSpace(upstream)
	// 命名族与用途矛盾的 ID（图片 Key 下的 gpt-image-* 被当成视频、文本模型进入生图目录）不进目录。
	if err := userGatewayFamilyGuard(kind, upstream); err != nil {
		return provider.ModelInfo{}, err
	}
	key, err := UserGatewayDynamicModelKey(kind, upstream)
	if err != nil {
		return provider.ModelInfo{}, err
	}
	return provider.ModelInfo{
		Key:          key,
		Kind:         kind,
		Label:        upstream,
		Hint:         userGatewayDynamicHint,
		Tags:         []string{"按当前用途协议接入"},
		Pricing:      modelcfg.Pricing{Billing: modelcfg.BillingPerCall, ExternalBilling: true},
		Capabilities: conservativeUserGatewayCapabilities(kind),
	}, nil
}

// conservativeUserGatewayCapabilities 为未知模型只开放当前用途最基本、纯文本提示词可表达的入口。
func conservativeUserGatewayCapabilities(kind string) modelcfg.Capabilities {
	capabilities := modelcfg.Capabilities{
		Prompt: modelcfg.PromptSpec{MaxLength: userGatewayDynamicPromptMaxLength},
	}
	switch kind {
	case modelcfg.KindImage:
		capabilities.Ops = []string{modelcfg.OpT2I}
	case modelcfg.KindVideo:
		capabilities.Ops = []string{modelcfg.OpT2V}
	case modelcfg.KindText, modelcfg.KindAgent:
		capabilities.Context = &modelcfg.ContextSpec{
			Window: userGatewayDynamicContextWindow,
			Output: userGatewayDynamicContextOutput,
		}
	}
	return capabilities
}

// ConfiguredUserGatewayModels 暴露 Registry 中指定用途的全部已解析配置，空用途返回所有用途。
// 目录用全部配置识别其他用途已登记的 ID，避免将其误当成未知模型重新套用协议。
func (s *AIConfigService) ConfiguredUserGatewayModels(ctx context.Context, kind string) ([]userGatewayConfiguredModelState, error) {
	// 1. 空 kind 只用于查询配置占用，不构造混合动态目录；非空用途仍严格校验。
	if s == nil {
		return []userGatewayConfiguredModelState{}, nil
	}
	if kind != "" {
		var ok bool
		kind, ok = normalizedUserGatewayDynamicKind(kind)
		if !ok {
			return []userGatewayConfiguredModelState{}, nil
		}
	}
	// 2. Registry 同时保留停用和运行时不可用模型；available 只影响状态，不影响该 upstream 的占用。
	state, err := s.registryState(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]userGatewayConfiguredModelState, 0, len(state.ordered))
	for _, candidate := range state.ordered {
		if kind != "" && candidate.cfg.Kind != kind {
			continue
		}
		out = append(out, userGatewayConfiguredModelState{
			ModelKey:      candidate.key,
			Kind:          candidate.cfg.Kind,
			UpstreamModel: strings.TrimSpace(candidate.cfg.Channels[0].UpstreamModel),
			Available:     candidate.available(),
		})
	}
	return out, nil
}

// DynamicProtocolReady 检查指定用途的固定渠道、插件启停和精确版本是否已就绪。
// 每次调用只加载一次渠道 / 插件依赖；错误依赖原样返回，渠道、插件停用或版本缺失用 false 表示。
func (s *AIConfigService) DynamicProtocolReady(ctx context.Context, kind string) (bool, error) {
	_, ready, err := s.dynamicProtocolRuntime(ctx, kind)
	return ready, err
}

// dynamicProtocolRuntime 按固定 hualong-gateway 与受审查协议版本装配运行时。
// 返回 false 表示运营停用或配置缺失，不能向动态目录暴露未知模型。
func (s *AIConfigService) dynamicProtocolRuntime(ctx context.Context, kind string) (*provider.ChannelRuntime, bool, error) {
	// 1. audio、未知类型和空 kind 没有动态协议，直接视为未就绪。
	if s == nil {
		return nil, false, nil
	}
	kind, ok := normalizedUserGatewayDynamicKind(kind)
	if !ok {
		return nil, false, nil
	}
	protocol, _ := userGatewayReviewedProtocol(kind)

	// 2. 一次性加载当前启用的固定渠道、插件启停与全部固定版本。
	deps, err := s.loadRegDeps(ctx)
	if err != nil {
		return nil, false, err
	}
	channel := deps.channels[userGatewayDynamicFixedChannel]
	if channel == nil {
		return nil, false, nil
	}
	if kind == modelcfg.KindAgent {
		runtime, runtimeErr := provider.AgentRuntimeOf(channel)
		if runtimeErr != nil {
			return nil, false, nil
		}
		return runtime, true, nil
	}

	// 3. 非 Agent 必须同时满足插件启用、精确版本存在、meta 支持 kind、协议设置可用。
	if !deps.pluginOn[protocol.plugin] {
		return nil, false, nil
	}
	version := deps.versions[protocol.plugin+"@"+protocol.version]
	if version == nil {
		return nil, false, nil
	}
	runtime, runtimeErr := provider.RuntimeOf(channel, version, nil)
	if runtimeErr != nil || !runtime.Plugin.Meta.SupportsKind(kind) {
		return nil, false, nil
	}
	settings, issues := runtime.ValidateSettings(protocol.settings)
	if len(issues) > 0 {
		return nil, false, nil
	}
	runtime.Channel.Settings = settings
	return runtime, true, nil
}

// ResolveModelSnapshot 是生成与 Agent 服务的统一模型快照入口。
// 已登记模型完全沿用 Registry.Snapshot；只有 Registry 明确返回 ErrModelUnavailable 时，才把短动态 key
// 解释为当前用途下的用户 Key 模型。动态分支只冻结一次凭据，并用同一个冻结版本实时查询 /v1/models 反查真实 ID。
// 成功返回的动态快照已填 UserID / UserSecretName，调用方应继续执行 ValidateUserModel，且不得再次冻结凭据。
func (s *UserGatewayService) ResolveModelSnapshot(
	ctx context.Context,
	userID uint64,
	modelKey, credentialRef string,
	registry provider.Registry,
) (*provider.Snapshot, error) {
	// 1. 固定模型是首选路径；除“模型不可用”外的仓储 / 配置故障不得被动态分支掩盖。
	if registry == nil {
		return nil, errcode.ErrInternal.WithMsg("模型目录不可用")
	}
	modelKey = strings.TrimSpace(modelKey)
	if modelKey == "" {
		return nil, errcode.ErrInvalidParams.WithMsg("模型不能为空")
	}
	snap, err := registry.Snapshot(ctx, modelKey)
	if err == nil {
		return snap, nil
	}
	if !errors.Is(err, provider.ErrModelUnavailable) {
		return nil, err
	}
	return s.resolveDynamicUserModelSnapshot(ctx, userID, modelKey, credentialRef, registry)
}

// resolveDynamicUserModelSnapshot 处理 Registry 未登记的短动态 key。
// 它冻结一次用户 Key，用同一冻结版本反查真实上游 ID，再通过固定协议构造快照。
func (s *UserGatewayService) resolveDynamicUserModelSnapshot(
	ctx context.Context,
	userID uint64,
	modelKey, credentialRef string,
	registry provider.Registry,
) (*provider.Snapshot, error) {
	// 1. 仅短 key 能离线解析用途；这里只验证 kind，不查询可用模型。
	kind, ok := UserGatewayDynamicModelKind(modelKey)
	if !ok || s == nil || !s.UserKeyEnabled() {
		return nil, provider.ErrModelUnavailable
	}
	if userID == 0 {
		return nil, errcode.ErrUnauthorized
	}
	credentialRef, err := modelCredentialID([]string{credentialRef})
	if err != nil {
		return nil, err
	}

	// 2. 本次提交只冻结一次该用途的 Key 版本，后续反查与执行都使用同一版本。
	secretName, err := s.SnapshotCredential(ctx, userID, modelUsageForKind(kind), credentialRef)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(secretName) == "" {
		return nil, errcode.ErrInternal.WithMsg("动态模型计费凭据格式异常")
	}
	key, err := s.ResolveCredentialSecret(ctx, userID, secretName)
	if err != nil {
		return nil, err
	}

	// 3. 实时读取冻结 Key 的 /v1/models，并用同一算法反查真实上游 ID。
	allowed, err := s.gatewayModelIDs(ctx, key)
	if err != nil {
		return nil, err
	}
	upstream, err := userGatewayDynamicUpstream(kind, modelKey, allowed)
	if err != nil {
		return nil, err
	}

	// 4. 运行时由 AIConfigService 的固定渠道与精确协议构造；不回落到本地插件文件或渠道 Key。
	dynamic, ok := registry.(userGatewayDynamicSnapshotter)
	if !ok {
		return nil, provider.ErrModelUnavailable
	}
	snap, err := dynamic.DynamicSnapshot(ctx, kind, upstream)
	if err != nil {
		return nil, err
	}
	if snap == nil || snap.Model.Kind != kind || strings.TrimSpace(snap.Model.UpstreamModel) != upstream {
		return nil, errcode.ErrInternal.WithMsg("动态模型快照不一致")
	}

	// 5. 把本次冻结身份写入快照。调用方以 UserSecretName 非空判定已完成冻结，只需再执行模型权限校验。
	snap.UserID = userID
	snap.UserSecretName = strings.TrimSpace(secretName)
	return snap, nil
}

// userGatewayDynamicUpstream 从冻结 Key 的模型集合中反查短 key 对应的真实上游 ID；冲突时失败关闭。
func userGatewayDynamicUpstream(kind, modelKey string, allowed map[string]bool) (string, error) {
	var upstream string
	for id := range allowed {
		candidate, err := UserGatewayDynamicModelKey(kind, id)
		if err != nil || candidate != modelKey {
			continue
		}
		if upstream != "" {
			return "", errcode.ErrModelUnavailable.WithMsg("动态模型标识冲突")
		}
		upstream = id
	}
	if upstream == "" {
		return "", provider.ErrModelUnavailable
	}
	return upstream, nil
}

// DynamicSnapshot 由 AIConfigService 实现 userGatewayDynamicSnapshotter。
// 已登记 upstream 优先；完全未登记时直接装配固定 hualong-gateway 与受审查的精确插件版本。
func (s *AIConfigService) DynamicSnapshot(ctx context.Context, kind, upstream string) (*provider.Snapshot, error) {
	// 1. 类型和上游 ID 都来自不可信输入，先做严格归一化。
	if s == nil {
		return nil, provider.ErrModelUnavailable
	}
	kind, ok := normalizedUserGatewayDynamicKind(kind)
	if !ok {
		return nil, provider.ErrModelUnavailable
	}
	upstream = strings.TrimSpace(upstream)
	if upstream == "" {
		return nil, provider.ErrModelUnavailable
	}

	// 2. 取当前 Registry。同 upstream 的任何用途配置都阻止动态重解释；
	//    仅同用途且可用的配置能提供快照，避免绕过已知模型类型或运营停用。
	state, err := s.registryState(ctx)
	if err != nil {
		return nil, err
	}
	configured := false
	for _, candidate := range state.ordered {
		if strings.TrimSpace(candidate.cfg.Channels[0].UpstreamModel) != upstream {
			continue
		}
		configured = true
		if candidate.cfg.Kind != kind || !candidate.available() || candidate.rt.Channel.Key != userGatewayDynamicFixedChannel {
			continue
		}
		return provider.NewSnapshot(candidate.cfg, candidate.rt, candidate.revisionID), nil
	}
	if configured {
		return nil, provider.ErrModelUnavailable
	}

	// 3. 完全未登记的同用途 ID 直接加载固定渠道与精确协议版本，不依赖同 kind 已登记模板。
	// 命名族与用途矛盾的 ID 与目录保持一致，提交时同样拒绝，不能靠伪造动态标识绕过。
	if err := userGatewayFamilyGuard(kind, upstream); err != nil {
		return nil, err
	}
	runtime, ready, err := s.dynamicProtocolRuntime(ctx, kind)
	if err != nil {
		return nil, err
	}
	if !ready {
		return nil, provider.ErrModelUnavailable
	}

	publicKey, err := UserGatewayDynamicModelKey(kind, upstream)
	if err != nil {
		return nil, provider.ErrModelUnavailable
	}
	if kind == modelcfg.KindAgent {
		// 4. Agent 按约定走 hualong-gateway 的 OpenAI 兼容 /v1，不装配插件。
		cfg := &modelcfg.ModelConfig{
			Key: publicKey, Kind: kind, Label: upstream, Deadline: modelcfg.Duration(modelcfg.DefaultModelDeadline),
			Channels: []modelcfg.ChannelRef{{
				Channel: userGatewayDynamicFixedChannel, UpstreamModel: upstream,
				APIFormat: modelcfg.APIFormatOpenAI, PathPrefix: "/v1",
			}},
			Capabilities: conservativeUserGatewayCapabilities(kind),
			Pricing:      modelcfg.Pricing{Billing: modelcfg.BillingPerCall, ExternalBilling: true},
		}
		snap := provider.NewSnapshot(cfg, runtime, 0)
		snap.Model.APIFormat = modelcfg.APIFormatOpenAI
		return snap, nil
	}

	// 5. 非 Agent 使用 dynamicProtocolRuntime 已验证并补全设置的精确运行时。
	protocol, _ := userGatewayReviewedProtocol(kind)
	cfg := &modelcfg.ModelConfig{
		Key: publicKey, Kind: kind, Label: upstream, Deadline: modelcfg.Duration(modelcfg.DefaultModelDeadline),
		Channels: []modelcfg.ChannelRef{{
			Channel: userGatewayDynamicFixedChannel, UpstreamModel: upstream,
			Protocol: &modelcfg.Protocol{Plugin: protocol.plugin, Version: protocol.version, Settings: runtime.Channel.Settings},
		}},
		Capabilities: conservativeUserGatewayCapabilities(kind),
		Pricing:      modelcfg.Pricing{Billing: modelcfg.BillingPerCall, ExternalBilling: true},
	}
	return provider.NewSnapshot(cfg, runtime, 0), nil
}
