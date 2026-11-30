package service

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
)

// HualongAuthorization 是仅供服务端短期保存的授权，不允许序列化到浏览器响应。
type HualongAuthorization struct {
	AccessToken string                  `json:"access_token"`
	User        model.HualongUser       `json:"user"`
	Options     model.HualongKeyOptions `json:"key_options"`
	Usage       string                  `json:"usage"`
	ExpiresAt   time.Time               `json:"expires_at"`
}

// ExchangeOptions 兑换身份并读取 video 候选，兼容旧客户端。
func (s *UserGatewayService) ExchangeOptions(ctx context.Context, code string) (*HualongAuthorization, error) {
	return s.ExchangeOptionsForUsage(ctx, code, model.HualongUsageVideo)
}

// ExchangeOptionsForUsage 兑换身份和用途候选；身份兑换本身不依赖 Key 列表成功。
func (s *UserGatewayService) ExchangeOptionsForUsage(ctx context.Context, code, usage string) (*HualongAuthorization, error) {
	authorization, err := s.ExchangeIdentityForUsage(ctx, code, usage)
	if err != nil {
		return nil, err
	}
	options, err := s.KeyOptionsForUsage(ctx, authorization.AccessToken, usage)
	if err != nil {
		return nil, err
	}
	authorization.Options = *options
	return authorization, nil
}

// ExchangeIdentityForUsage 只兑换主站身份和短期令牌，不因 Key 候选接口故障阻断普通登录。
func (s *UserGatewayService) ExchangeIdentityForUsage(ctx context.Context, code, usage string) (*HualongAuthorization, error) {
	usage, ok := model.NormalizeHualongUsage(usage)
	if !ok {
		return nil, errcode.ErrHualongUsageInvalid
	}
	// 1. 兑换一次性授权码；令牌只进入服务端 Redis。
	started := time.Now()
	var tok struct {
		AccessToken string            `json:"access_token"`
		ExpiresIn   int64             `json:"expires_in"`
		Scope       string            `json:"scope"`
		User        model.HualongUser `json:"user"`
	}
	if err := s.postJSON(ctx, "/api/v1/satellite/token", map[string]string{
		"client_id": s.cfg.AuthClientID, "client_secret": s.cfg.AuthClientSecret, "code": code,
	}, "", &tok); err != nil {
		return nil, err
	}
	if tok.AccessToken == "" || tok.User.ID <= 0 {
		return nil, errcode.ErrInternal.WithMsg("网关返回的身份信息不完整")
	}
	if tok.Scope != "" {
		scopedUsage, scoped := model.NormalizeHualongUsage(tok.Scope)
		if !scoped || scopedUsage != usage {
			return nil, errcode.ErrHualongUsageInvalid
		}
	}
	// 2. 兼容旧 token 响应缺少 expires_in；无论主站声明多长，本地最长五分钟。
	ttl := 5 * time.Minute
	if tok.ExpiresIn > 0 && tok.ExpiresIn < 300 {
		ttl = time.Duration(tok.ExpiresIn) * time.Second
	}
	return &HualongAuthorization{
		AccessToken: tok.AccessToken,
		User:        tok.User,
		Options:     model.HualongKeyOptions{APIKeys: []model.HualongKeyOption{}, Groups: []model.HualongGroupOption{}},
		Usage:       usage,
		ExpiresAt:   started.Add(ttl),
	}, nil
}

// KeyOptions 获取 video 用途允许的脱敏 Key 与自动创建分组。
func (s *UserGatewayService) KeyOptions(ctx context.Context, accessToken string) (*model.HualongKeyOptions, error) {
	return s.KeyOptionsForUsage(ctx, accessToken, model.HualongUsageVideo)
}

// KeyOptionsForUsage 按用途读取主站允许的脱敏 Key 与自动创建分组。
func (s *UserGatewayService) KeyOptionsForUsage(ctx context.Context, accessToken, usage string) (*model.HualongKeyOptions, error) {
	usage, ok := model.NormalizeHualongUsage(usage)
	if !ok {
		return nil, errcode.ErrHualongUsageInvalid
	}
	// 1. 主站 canonical data 为 {api_keys,groups}，兼容同结构的 key_options 包装。
	q := url.Values{"usage": []string{usage}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(s.cfg.BaseURL, "/")+"/api/v1/satellite/key-options?"+q.Encode(), nil)
	if err != nil {
		return nil, errcode.ErrInternal
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	var data struct {
		APIKeys    []model.HualongKeyOption   `json:"api_keys"`
		Groups     []model.HualongGroupOption `json:"groups"`
		KeyOptions *model.HualongKeyOptions   `json:"key_options"`
	}
	if err := s.doJSON(req, &data); err != nil {
		return nil, err
	}
	out := &model.HualongKeyOptions{APIKeys: data.APIKeys, Groups: data.Groups}
	if data.KeyOptions != nil {
		out = data.KeyOptions
	}
	// 2. 空清单统一输出数组；不接受未遮蔽的 key 字段，也不将主站未知字段带回浏览器。
	if out.APIKeys == nil {
		out.APIKeys = []model.HualongKeyOption{}
	}
	if out.Groups == nil {
		out.Groups = []model.HualongGroupOption{}
	}
	for _, key := range out.APIKeys {
		if key.ID <= 0 || !strings.ContainsAny(key.MaskedKey, "*•…") {
			return nil, errcode.ErrInternal.WithMsg("网关返回的 Key 选项格式异常")
		}
	}
	return out, nil
}

// HualongProvisionedKey 是主站 provision 响应；凭据元数据缺失时由选择项本地补齐。
type HualongProvisionedKey struct {
	Key        string                      `json:"key"`
	Credential model.HualongCredentialView `json:"credential"`
}

// ProvisionKey 提交 video 用途，兼容只返回 {key} 的旧主站。
func (s *UserGatewayService) ProvisionKey(ctx context.Context, accessToken string, choice model.HualongKeyChoice) (string, error) {
	provisioned, err := s.ProvisionKeyForUsage(ctx, accessToken, choice, model.HualongUsageVideo)
	if err != nil {
		return "", err
	}
	return provisioned.Key, nil
}

// ProvisionKeyForUsage 在一次性卫星令牌下提交用途和选择，返回新旧两版主站响应的兼容投影。
func (s *UserGatewayService) ProvisionKeyForUsage(ctx context.Context, accessToken string, choice model.HualongKeyChoice, usage string) (*HualongProvisionedKey, error) {
	// 1. 拒绝空选项、非正 ID 与同时选择；防止主站意外退回旧版默认开通语义。
	if !validHualongChoice(choice) {
		return nil, errcode.ErrInvalidParams.WithMsg("请选择已有 Key 或自动创建分组")
	}
	usage, ok := model.NormalizeHualongUsage(usage)
	if !ok {
		return nil, errcode.ErrHualongUsageInvalid
	}
	// 2. 选择以数字字段原样透传并附用途；旧主站忽略 usage、新主站返回 credential。
	body := map[string]any{"usage": usage}
	if choice.APIKeyID != nil {
		body["api_key_id"] = *choice.APIKeyID
	}
	if choice.GroupID != nil {
		body["group_id"] = *choice.GroupID
	}
	var out struct {
		Key        string          `json:"key"`
		Credential json.RawMessage `json:"credential"`
	}
	if err := s.postJSON(ctx, "/api/v1/satellite/provision-key", body, accessToken, &out); err != nil {
		return nil, err
	}
	if strings.TrimSpace(out.Key) == "" {
		return nil, errcode.ErrInternal.WithMsg("网关没有返回 API Key")
	}
	credential := model.HualongCredentialView{GroupIDs: []int64{}, GroupNames: []string{}, Usages: []string{}}
	if len(out.Credential) > 0 && string(out.Credential) != "null" {
		var wire struct {
			ID         json.RawMessage `json:"id"`
			Name       string          `json:"name"`
			MaskedKey  string          `json:"masked_key"`
			GroupIDs   []int64         `json:"group_ids"`
			GroupNames []string        `json:"group_names"`
			Usages     []string        `json:"usages"`
		}
		if json.Unmarshal(out.Credential, &wire) != nil {
			return nil, errcode.ErrInternal.WithMsg("网关返回的凭据格式异常")
		}
		credentialID, ok := wireInt64ID(wire.ID)
		if !ok {
			return nil, errcode.ErrInternal.WithMsg("网关返回的凭据 ID 格式异常")
		}
		credential = model.HualongCredentialView{
			ID: strconv.FormatInt(credentialID, 10), Name: wire.Name, MaskedKey: wire.MaskedKey,
			GroupIDs: wire.GroupIDs, GroupNames: wire.GroupNames, Usages: wire.Usages,
		}
		if credential.GroupIDs == nil {
			credential.GroupIDs = []int64{}
		}
		if credential.GroupNames == nil {
			credential.GroupNames = []string{}
		}
		if credential.Usages == nil {
			credential.Usages = []string{}
		}
	}
	return &HualongProvisionedKey{Key: strings.TrimSpace(out.Key), Credential: credential}, nil
}

// validHualongChoice 校验选择必须且只能包含一个正整数 ID。
func validHualongChoice(choice model.HualongKeyChoice) bool {
	return (choice.APIKeyID != nil && *choice.APIKeyID > 0 && choice.GroupID == nil) ||
		(choice.GroupID != nil && *choice.GroupID > 0 && choice.APIKeyID == nil)
}

func wireInt64ID(raw json.RawMessage) (int64, bool) {
	value := strings.TrimSpace(string(raw))
	if value == "" || strings.HasPrefix(value, `"`) {
		return 0, false
	}
	id, err := strconv.ParseInt(value, 10, 64)
	return id, err == nil && id > 0
}
