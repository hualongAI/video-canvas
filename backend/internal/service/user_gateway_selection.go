package service

import (
	"context"
	"net/http"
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
	ExpiresAt   time.Time               `json:"expires_at"`
}

// ExchangeOptions 兑换身份并读取可选 Key，不消费主站的开通令牌。
func (s *UserGatewayService) ExchangeOptions(ctx context.Context, code string) (*HualongAuthorization, error) {
	// 1. 兑换一次性授权码；令牌只进入服务端 Redis。
	started := time.Now()
	var tok struct {
		AccessToken string            `json:"access_token"`
		ExpiresIn   int64             `json:"expires_in"`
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
	// 2. 兼容旧 token 响应缺少 expires_in；无论主站声明多长，本地最长五分钟。
	ttl := 5 * time.Minute
	if tok.ExpiresIn > 0 && tok.ExpiresIn < 300 {
		ttl = time.Duration(tok.ExpiresIn) * time.Second
	}
	options, err := s.KeyOptions(ctx, tok.AccessToken)
	if err != nil {
		return nil, err
	}
	return &HualongAuthorization{AccessToken: tok.AccessToken, User: tok.User, Options: *options, ExpiresAt: started.Add(ttl)}, nil
}

// KeyOptions 获取主站允许的脱敏 Key 与自动创建分组，明确投影字段以免未知字段泄漏凭据。
func (s *UserGatewayService) KeyOptions(ctx context.Context, accessToken string) (*model.HualongKeyOptions, error) {
	// 1. 主站 canonical data 为 {api_keys,groups}，兼容同结构的 key_options 包装。
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(s.cfg.BaseURL, "/")+"/api/v1/satellite/key-options", nil)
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

// ProvisionKey 仅在用户确认后提交一种选择；返回的明文只用于加密保存。
func (s *UserGatewayService) ProvisionKey(ctx context.Context, accessToken string, choice model.HualongKeyChoice) (string, error) {
	// 1. 拒绝空选项、非正 ID 与同时选择；防止主站意外退回旧版默认开通语义。
	if !validHualongChoice(choice) {
		return "", errcode.ErrInvalidParams.WithMsg("请选择已有 Key 或自动创建分组")
	}
	// 2. 选择以数字字段原样透传，不回显主站错误正文或 Key。
	var out struct {
		Key string `json:"key"`
	}
	if err := s.postJSON(ctx, "/api/v1/satellite/provision-key", choice, accessToken, &out); err != nil {
		return "", err
	}
	if strings.TrimSpace(out.Key) == "" {
		return "", errcode.ErrInternal.WithMsg("网关没有返回 API Key")
	}
	return out.Key, nil
}

// validHualongChoice 校验选择必须且只能包含一个正整数 ID。
func validHualongChoice(choice model.HualongKeyChoice) bool {
	return (choice.APIKeyID != nil && *choice.APIKeyID > 0 && choice.GroupID == nil) ||
		(choice.GroupID != nil && *choice.GroupID > 0 && choice.APIKeyID == nil)
}
