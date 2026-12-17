package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	"video-canvas/internal/config"
	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
)

// userModelValidator 是任务创建在冻结用户 Key 后校验模型权限的窄接口。
// 任务服务用 BillingMode 做类型断言即可调用，不把具体用户网关类型泄漏到生成任务依赖里。
type userModelValidator interface {
	// ValidateUserModel 校验快照中的上游模型属于同一用户冻结 Key 的模型清单。
	ValidateUserModel(ctx context.Context, userID uint64, snap *provider.Snapshot) error
}

var _ userModelValidator = (*UserGatewayService)(nil)

// userGatewayDynamicSnapshotter 由 AIConfigService 实现：用固定 hualong-gateway 与
// 受审查的精确协议版本，为 /v1/models 动态发现但未在画布登记的模型构造安全快照。
type userGatewayDynamicSnapshotter interface {
	// DynamicSnapshot 校验 kind / upstream 并使用固定渠道的当前插件版本与协议设置。
	DynamicSnapshot(ctx context.Context, kind, upstream string) (*provider.Snapshot, error)
}

// userGatewayDynamicProtocolReadiness 由 AIConfigService 实现，供目录在添加未知项前做一次 kind 级
// 固定渠道与精确插件版本可用性检查，避免显示无法执行的动态模型。
type userGatewayDynamicProtocolReadiness interface {
	// DynamicProtocolReady 返回该用途是否能使用固定动态协议接单；渠道 / 插件停用或版本缺失时返回 false。
	DynamicProtocolReady(ctx context.Context, kind string) (bool, error)
}

// ListModelsForUser 返回当前登录用户实际可用的画布模型目录。
// 华龙用户 Key 模式开启时，先用 current alias 的真实 Key 查询主站 /v1/models，
// 再与画布已上架、渠道和协议均可用目录中的 Model.UpstreamModel 求交；不使用本地 model.Key 匹配，
// 也不在 Key 失效、主站查询失败或未绑定时回落到全部模型或渠道 Key。
// 未开启用户 Key 模式时保持原有目录行为。返回切片永远不是 nil。
func (s *UserGatewayService) ListModelsForUser(ctx context.Context, userID uint64, kind string, registry provider.Registry, credentialID ...string) ([]provider.ModelInfo, error) {
	// 1. Registry 是所有模式共用的已上架与协议可用目录，空实现无法安全返回模型。
	if registry == nil {
		return nil, errcode.ErrInternal.WithMsg("模型目录不可用")
	}
	if s == nil || !s.UserKeyEnabled() {
		return registry.ListModels(ctx, kind)
	}

	// 2. 用户 Key 模式按用途读取 Key，并一次取得该 Key 的网关模型目录。
	gatewayModels, err := s.userGatewayModelCatalog(ctx, userID, kind, credentialID)
	if err != nil {
		return nil, err
	}

	// 3. 已登记模型按上游 ID 与个人 Key 求交，保持 Registry 的渠道和 sort 顺序。
	candidates, err := registry.ListModels(ctx, kind)
	if err != nil {
		return nil, err
	}
	registered, registeredUpstreams, err := userGatewayRegisteredModels(ctx, registry, candidates, gatewayModels.allowed)
	if err != nil {
		return nil, err
	}

	// 4. 所有用途已登记的 upstream 都占用该 ID，避免图片等已知模型被重新套用视频协议；
	//    同用途停用项同样不能借动态目录重新出现，完全未知项只执行一次 kind 级协议检查。
	configuredUpstreams, err := userGatewayConfiguredUpstreams(ctx, registry, registeredUpstreams)
	if err != nil {
		return nil, err
	}
	dynamic, err := userGatewayDynamicModels(ctx, registry, kind, gatewayModels.ids, configuredUpstreams)
	if err != nil {
		return nil, err
	}
	return append(registered, dynamic...), nil
}

// userGatewayModelCatalog 按用途解析用户 Key，并读取该 Key 的一次性网关模型目录。
func (s *UserGatewayService) userGatewayModelCatalog(ctx context.Context, userID uint64, kind string, credentialID []string) (*gatewayModelCatalog, error) {
	selectedCredential, err := modelCredentialID(credentialID)
	if err != nil {
		return nil, err
	}
	key, err := s.ResolveUserKeyForUsage(ctx, userID, modelUsageForKind(kind), selectedCredential)
	if err != nil {
		return nil, err
	}
	return s.gatewayModelCatalog(ctx, key)
}

// userGatewayRegisteredModels 返回与个人 Key 相交的已登记模型，并记录对应 upstream 以阻止动态重复项。
func userGatewayRegisteredModels(ctx context.Context, registry provider.Registry, candidates []provider.ModelInfo, allowed map[string]bool) ([]provider.ModelInfo, map[string]bool, error) {
	out := make([]provider.ModelInfo, 0, len(candidates))
	registeredUpstreams := make(map[string]bool, len(candidates))
	for _, info := range candidates {
		// 本地 model.Key 只负责定位配置，授权判断必须使用冻结快照里的真实上游模型名。
		snap, err := registry.Snapshot(ctx, info.Key)
		if errors.Is(err, provider.ErrModelUnavailable) {
			continue
		}
		if err != nil {
			return nil, nil, err
		}
		if snap == nil {
			return nil, nil, errcode.ErrInternal.WithMsg("模型快照不可用")
		}
		upstream := strings.TrimSpace(snap.Model.UpstreamModel)
		if upstream == "" || !allowed[upstream] {
			continue
		}
		out = append(out, userGatewayRegisteredModelInfo(info, upstream))
		registeredUpstreams[upstream] = true
	}
	return out, registeredUpstreams, nil
}

// userGatewayRegisteredModelInfo 保留内部稳定 key，只把用户可见名称改为华龙真实 ID，并清理旧名称描述。
func userGatewayRegisteredModelInfo(info provider.ModelInfo, upstream string) provider.ModelInfo {
	if info.Label != upstream || (info.Key != "" && info.Key != upstream && strings.Contains(info.Hint, info.Key)) {
		info.Hint = "费用从华龙账户扣除。"
	}
	info.Label = upstream
	return info
}

// userGatewayConfiguredUpstreams 合并所有用途的已配置 upstream，防止跨用途重解释或绕过运营停用。
func userGatewayConfiguredUpstreams(ctx context.Context, registry provider.Registry, registered map[string]bool) (map[string]bool, error) {
	configured, ok := registry.(userGatewayConfiguredModelCatalog)
	if !ok {
		return registered, nil
	}
	states, err := configured.ConfiguredUserGatewayModels(ctx, "")
	if err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(registered)+len(states))
	for upstream := range registered {
		out[upstream] = true
	}
	for _, state := range states {
		out[state.UpstreamModel] = true
	}
	return out, nil
}

// userGatewayDynamicModels 为完全未登记的 upstream 构造保守目录项；协议未就绪时整批返回空。
func userGatewayDynamicModels(ctx context.Context, registry provider.Registry, kind string, ids []string, configured map[string]bool) ([]provider.ModelInfo, error) {
	unknown := make([]string, 0, len(ids))
	for _, upstream := range ids {
		if !configured[upstream] {
			unknown = append(unknown, upstream)
		}
	}
	if len(unknown) == 0 {
		return []provider.ModelInfo{}, nil
	}
	if readiness, ok := registry.(userGatewayDynamicProtocolReadiness); ok {
		ready, err := readiness.DynamicProtocolReady(ctx, kind)
		if err != nil {
			return nil, err
		}
		if !ready {
			return []provider.ModelInfo{}, nil
		}
	}
	out := make([]provider.ModelInfo, 0, len(unknown))
	for _, upstream := range unknown {
		info, err := userGatewayDynamicModelInfo(kind, upstream)
		if errors.Is(err, errcode.ErrInvalidParams) || errors.Is(err, provider.ErrModelUnavailable) {
			continue
		}
		if err != nil {
			return nil, err
		}
		out = append(out, info)
	}
	return out, nil
}

// modelCredentialID 区分“未提供”与“显式空白”：空串保持默认路由，非空但去空白后为空则拒绝。
func modelCredentialID(values []string) (string, error) {
	if len(values) == 0 || values[0] == "" {
		return "", nil
	}
	selected := strings.TrimSpace(values[0])
	if selected == "" {
		return "", errcode.ErrInvalidParams.WithMsg("credential_id 不能为空白")
	}
	return selected, nil
}

// modelUsageForKind 把 Agent 目录归入 text，其余目录种类与用途同名。
func modelUsageForKind(kind string) string {
	if kind == "agent" {
		return model.HualongUsageText
	}
	return kind
}

// ValidateUserModel 校验任务快照中的上游模型是否仍属于同一用户 Key 的可用模型。
// 任务创建时应先冻结 UserSecretName，再调用本方法；存在版本名时严格读取该冻结 Key，
// 因而校验与新任务后续执行使用同一凭证。旧任务或旧计费适配器没有版本名时兼容读取 current alias。
// Key 失效、主站查询失败、模型无权限都返回业务错误，不回落到渠道 Key 或“允许全部模型”。
func (s *UserGatewayService) ValidateUserModel(ctx context.Context, userID uint64, snap *provider.Snapshot) error {
	// 1. 非用户 Key 模式仍由原有渠道与插件配置控制，不需要查询个人授权。
	if s == nil || !s.UserKeyEnabled() {
		return nil
	}
	if userID == 0 || snap == nil {
		return errcode.ErrInvalidParams.WithMsg("缺少用户或模型快照")
	}
	// 2. 防止跨用户快照把其他用户的冻结名称带入当前请求。
	if snap.UserID != 0 && snap.UserID != userID {
		return errcode.ErrInternal.WithMsg("模型快照的用户身份不一致")
	}
	upstream := strings.TrimSpace(snap.Model.UpstreamModel)
	if upstream == "" {
		return errcode.ErrModelUnavailable
	}

	// 3. 新任务必须用冻结的不可变版本名读取 Key；旧快照没有版本名时才兼容 current alias。
	var (
		key string
		err error
	)
	if name := strings.TrimSpace(snap.UserSecretName); name != "" {
		key, err = s.ResolveCredentialSecret(ctx, userID, name)
		if err != nil || strings.TrimSpace(key) == "" {
			return errcode.ErrInternal.WithMsg("模型快照的计费凭据不可用，请重新登录后再试")
		}
		key = strings.TrimSpace(key)
	} else {
		key, err = s.ResolveUserKey(ctx, userID)
		if err != nil {
			return err
		}
	}

	// 4. 真实查询同一 Key 的模型清单，只在快照上游模型名命中时放行。
	catalog, err := s.gatewayModelCatalog(ctx, key)
	if err != nil {
		return err
	}
	if !catalog.allowed[upstream] {
		return errcode.ErrModelUnavailable
	}
	return nil
}

// gatewayModelCatalog 是 /v1/models 的一次查询结果：ids 保留上游顺序，allowed 供权限校验。
type gatewayModelCatalog struct {
	ids     []string
	allowed map[string]bool
}

// gatewayModelIDs 用真实用户 Key 查询固定 Gateway BaseURL 的 /v1/models，并返回集合视图。
func (s *UserGatewayService) gatewayModelIDs(ctx context.Context, key string) (map[string]bool, error) {
	catalog, err := s.gatewayModelCatalog(ctx, key)
	if err != nil {
		return nil, err
	}
	return catalog.allowed, nil
}

// gatewayModelCatalog 用真实用户 Key 查询固定 Gateway BaseURL 的 /v1/models。
// 只读取 OpenAI 形状的 data[].id；错误信息不包含 Key 或上游响应正文。
func (s *UserGatewayService) gatewayModelCatalog(ctx context.Context, key string) (*gatewayModelCatalog, error) {
	// 1. 网关地址是部署配置，缺失或格式错误属于服务配置问题。
	target, err := gatewayModelsURL(s.cfg)
	if err != nil {
		return nil, errcode.ErrInternal.WithMsg("华龙网关地址配置不合法")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, errcode.ErrInternal.WithMsg("无法构造华龙模型查询请求")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)

	// 2. 这是读取个人授权清单的只读请求；传输错误明确失败，供调用方拒绝或返回空态。
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, errcode.ErrChannelPullFailed.WithMsg("查询华龙 Key 可用模型失败，请稍后重试")
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, provider.MaxPullBodyBytes+1))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, errcode.ErrUserGatewayKeyInvalid
	}
	if resp.StatusCode != http.StatusOK {
		return nil, errcode.ErrChannelPullFailed.WithMsg(fmt.Sprintf("华龙网关模型清单返回 HTTP %d", resp.StatusCode))
	}
	if readErr != nil || len(body) > provider.MaxPullBodyBytes {
		return nil, errcode.ErrChannelPullFailed.WithMsg("读取华龙网关模型清单失败")
	}

	// 3. 成功响应必须是 OpenAI 形状；格式异常不能伪装成没有模型，以免掩盖网关故障。
	var doc struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &doc); err != nil || doc.Data == nil {
		return nil, errcode.ErrChannelPullFailed.WithMsg("华龙网关返回的模型清单格式异常")
	}
	if len(doc.Data) > provider.MaxPullModels {
		return nil, errcode.ErrChannelPullFailed.WithMsg("华龙网关返回的模型数量超过限制")
	}
	out := &gatewayModelCatalog{
		ids:     make([]string, 0, len(doc.Data)),
		allowed: make(map[string]bool, len(doc.Data)),
	}
	for _, item := range doc.Data {
		if id := strings.TrimSpace(item.ID); id != "" && !out.allowed[id] {
			out.ids = append(out.ids, id)
			out.allowed[id] = true
		}
	}
	return out, nil
}

// gatewayModelsURL 由配置的 Gateway BaseURL 拼出 /v1/models；BaseURL 已带 /v1 时不重复拼接。
func gatewayModelsURL(cfg *config.Gateway) (string, error) {
	if cfg == nil {
		return "", errors.New("gateway config is nil")
	}
	u, err := url.Parse(strings.TrimSpace(cfg.BaseURL))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil {
		return "", errors.New("gateway base url is invalid")
	}
	p := strings.TrimRight(u.Path, "/")
	if strings.HasSuffix(p, "/v1") {
		u.Path = p + "/models"
	} else {
		u.Path = p + "/v1/models"
	}
	u.RawQuery = ""
	u.Fragment = ""
	return u.String(), nil
}
