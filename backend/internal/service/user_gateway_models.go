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

	// 2. 用户 Key 模式必须绑定当前画布用户；目录按用途读取默认凭据，agent 目录归入 text。
	selectedCredential, err := modelCredentialID(credentialID)
	if err != nil {
		return nil, err
	}
	key, err := s.ResolveUserKeyForUsage(ctx, userID, modelUsageForKind(kind), selectedCredential)
	if err != nil {
		return nil, err
	}
	allowed, err := s.gatewayModelIDs(ctx, key)
	if err != nil {
		return nil, err
	}

	// 3. 先取画布已上架、渠道与协议可用的目录，保持 Registry 的渠道和 sort 顺序。
	candidates, err := registry.ListModels(ctx, kind)
	if err != nil {
		return nil, err
	}
	out := make([]provider.ModelInfo, 0, len(candidates))
	for _, info := range candidates {
		// 4. 每个模型都必须按其冻结快照里的实际上游模型名与用户 Key 清单求交；
		//    本地 model.Key 只用于取配置和对外展示，不能代表主站实际授权模型。
		snap, snapErr := registry.Snapshot(ctx, info.Key)
		if errors.Is(snapErr, provider.ErrModelUnavailable) {
			continue
		}
		if snapErr != nil {
			return nil, snapErr
		}
		if snap == nil {
			return nil, errcode.ErrInternal.WithMsg("模型快照不可用")
		}
		upstream := strings.TrimSpace(snap.Model.UpstreamModel)
		if upstream != "" && allowed[upstream] {
			out = append(out, info)
		}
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
		prefix := fmt.Sprintf("user-gwkey:%d:", userID)
		if !strings.HasPrefix(name, prefix) || len(name) == len(prefix) {
			return errcode.ErrInternal.WithMsg("模型快照的计费凭据不属于当前用户")
		}
		key, err = s.secrets.Get(ctx, name)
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
	allowed, err := s.gatewayModelIDs(ctx, key)
	if err != nil {
		return err
	}
	if !allowed[upstream] {
		return errcode.ErrModelUnavailable
	}
	return nil
}

// gatewayModelIDs 用真实用户 Key 查询固定 Gateway BaseURL 的 /v1/models。
// 只读取 OpenAI 形状的 data[].id；错误信息不包含 Key 或上游响应正文。
func (s *UserGatewayService) gatewayModelIDs(ctx context.Context, key string) (map[string]bool, error) {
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
	out := make(map[string]bool, len(doc.Data))
	for _, item := range doc.Data {
		if id := strings.TrimSpace(item.ID); id != "" {
			out[id] = true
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
