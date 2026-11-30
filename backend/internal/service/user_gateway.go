package service

// 华龙网关联动（hualong 部署定制，配套 config.Gateway）：
//   - 用户网关密钥：ai_secrets 名 user-gwkey:<uid>，复用 AIConfigService 的加解密与缓存；
//   - 出网密钥解析：UserKeyEnabled 时生成类请求改用用户密钥（计费落到用户自己的华龙账号）；
//   - 卫星登录：网关 /api/v1/satellite/* 的客户端（authorize 跳转、token 兑换、代开 key、余额查询）。

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"video-canvas/internal/config"
	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/outbound"
	"video-canvas/internal/provider"
)

// UserGatewaySecretName 用户华龙网关密钥在 ai_secrets 里的名字。
func UserGatewaySecretName(userID uint64) string { return fmt.Sprintf("user-gwkey:%d", userID) }

// ErrUserGatewayKeyMissing 用户没绑华龙密钥（未完成华龙登录）时的明确报错。
var ErrUserGatewayKeyMissing = errcode.ErrChannelInvalid.WithMsg("尚未绑定华龙账号，请用华龙账号登录后再试")

type balItem struct {
	v  float64
	at time.Time
}

// UserGatewayService 华龙网关联动服务。
type UserGatewayService struct {
	cfg     *config.Gateway
	secrets provider.SecretResolver
	setter  AISecretWriter
	client  *http.Client
	creds   *HualongCredentialService

	balMu    sync.Mutex
	balCache map[uint64]balItem
}

// AISecretWriter 写密钥的窄接口（*AIConfigService 满足）。
type AISecretWriter interface {
	SetSecret(ctx context.Context, name, value string, adminID uint64) error
}

// NewUserGatewayService 创建主站卫星授权与用户计费客户端，凭据不会进入出站日志。
func NewUserGatewayService(cfg *config.Gateway, secrets provider.SecretResolver, setter AISecretWriter) *UserGatewayService {
	return &UserGatewayService{cfg: cfg, secrets: secrets, setter: setter,
		client: outbound.Client("hualong.satellite", &http.Client{Timeout: 15 * time.Second})}
}

// SetCredentialService 注入多凭据路由服务；生产装配后 task、Agent 与文本链路都按用途读取默认凭据。
func (s *UserGatewayService) SetCredentialService(credentials *HualongCredentialService) {
	s.creds = credentials
}

// RandomStateHex 生成登录 state（16 字节随机数的十六进制）。
func RandomStateHex() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// Enabled 登录功能是否已配置完整的客户端信息和回调地址。
func (s *UserGatewayService) Enabled() bool {
	return s.cfg != nil && s.cfg.BaseURL != "" && s.cfg.AuthClientID != "" && s.cfg.AuthClientSecret != "" && s.cfg.AuthRedirectURI != ""
}

// UserKeyEnabled 返回出网是否改用用户密钥。
func (s *UserGatewayService) UserKeyEnabled() bool { return s.cfg != nil && s.cfg.UserKeyEnabled }

// HualongSiteURL 返回画布「去华龙充值」使用的主站地址：优先配置的 recharge_url，否则主站地址 + /dashboard；未配置时为空串。
func (s *UserGatewayService) HualongSiteURL() string {
	// 1. 配置可能未加载或 gateway 未启用，读取前先判空。
	if s.cfg == nil {
		return ""
	}
	// 2. 运营可以单独指定充值页；没有指定时进主站控制台（登录态下首页也会跳到这里）
	if url := strings.TrimRight(strings.TrimSpace(s.cfg.RechargeURL), "/"); url != "" {
		return url
	}
	return strings.TrimRight(s.cfg.BaseURL, "/") + "/dashboard"
}

// ResolveUserKey 取用户的华龙网关密钥；未绑定时返回 ErrUserGatewayKeyMissing。
func (s *UserGatewayService) ResolveUserKey(ctx context.Context, userID uint64) (string, error) {
	// 1. 系统路径没有用户身份，不能读取任何个人密钥。
	if userID == 0 {
		return "", ErrUserGatewayKeyMissing
	}
	// 2. 只按当前用户固定名称读取，空值按未绑定处理。
	k, err := s.secrets.Get(ctx, UserGatewaySecretName(userID))
	if err != nil || strings.TrimSpace(k) == "" {
		return "", ErrUserGatewayKeyMissing
	}
	// 3. 清理配置中可能误带的空白。
	return strings.TrimSpace(k), nil
}

// StoreUserKey 覆盖保存用户当前有效的华龙网关密钥。
// 每次卫星登录或绑定成功都必须调用，账号重授权后会拿到新 key，不能只在首次登录时保存。
func (s *UserGatewayService) StoreUserKey(ctx context.Context, userID uint64, key string) error {
	// 1. 先加密保存不可变版本，已提交任务只引用版本名；换 Key 不覆盖旧任务凭据。
	key = strings.TrimSpace(key)
	if err := s.setter.SetSecret(ctx, provider.UserGatewayVersionedSecretName(userID, key), key, userID); err != nil {
		return err
	}
	// 2. current alias 供新请求读取，覆盖后使新模型查询立即使用新 Key。
	if err := s.setter.SetSecret(ctx, UserGatewaySecretName(userID), key, userID); err != nil {
		return err
	}
	// 3. 丢弃旧余额缓存，避免刚换 key 后 30 秒内继续显示上一个凭证的缓存值。
	s.balMu.Lock()
	delete(s.balCache, userID)
	s.balMu.Unlock()
	return nil
}

// SnapshotUserKey 为任务冻结当前 Key 的加密版本引用；旧用户无需迁移，首次提交时按需补存。
func (s *UserGatewayService) SnapshotUserKey(ctx context.Context, userID uint64) (string, error) {
	// 1. 解析本次提交时的 current alias，拒绝未绑定用户。
	key, err := s.ResolveUserKey(ctx, userID)
	if err != nil {
		return "", err
	}
	// 2. 快照只含版本名，明文仍走现有 AES-GCM 凭证存储。
	name := provider.UserGatewayVersionedSecretName(userID, key)
	if err := s.setter.SetSecret(ctx, name, key, userID); err != nil {
		return "", errcode.ErrInternal.WithMsg("保存任务计费凭据失败，请重试")
	}
	return name, nil
}

// SnapshotCredential 按用途冻结指定凭据；未显式指定时只读取该用途默认值，不回退 current alias。
func (s *UserGatewayService) SnapshotCredential(ctx context.Context, userID uint64, usage, credentialID string) (string, error) {
	if s.creds == nil {
		return s.SnapshotUserKey(ctx, userID)
	}
	return s.creds.SnapshotSecret(ctx, userID, usage, credentialID)
}

// ResolveUserKeyForUsage 解密指定用途的默认凭据；多凭据模式未配置该用途时失败关闭。
func (s *UserGatewayService) ResolveUserKeyForUsage(ctx context.Context, userID uint64, usage, credentialID string) (string, error) {
	if s.creds == nil {
		return s.ResolveUserKey(ctx, userID)
	}
	return s.creds.ResolveSecret(ctx, userID, usage, credentialID)
}

// ResolveCredentialSecret 按任务已冻结的名称读取密文。
// 这里再次校验用户命名空间，防止历史任务误读其他用户的密钥。
func (s *UserGatewayService) ResolveCredentialSecret(ctx context.Context, userID uint64, secretName string) (string, error) {
	if s.creds != nil {
		return s.creds.ResolveFrozenSecret(ctx, userID, secretName)
	}
	prefix := UserGatewaySecretName(userID) + ":"
	secretName = strings.TrimSpace(secretName)
	if userID == 0 || !strings.HasPrefix(secretName, prefix) || len(secretName) == len(prefix) {
		return "", ErrUserGatewayKeyMissing
	}
	key, err := s.secrets.Get(ctx, secretName)
	if err != nil || strings.TrimSpace(key) == "" {
		return "", ErrUserGatewayKeyMissing
	}
	return strings.TrimSpace(key), nil
}

// HasUserKey 用户是否已绑定密钥（不取明文）。
func (s *UserGatewayService) HasUserKey(ctx context.Context, userID uint64) bool {
	// 1. 能用当前用户名称解析出非空值才视为已保存密钥。
	if s.creds != nil {
		view, err := s.creds.List(ctx, userID)
		return err == nil && len(view.Credentials) > 0
	}
	_, err := s.ResolveUserKey(ctx, userID)
	return err == nil
}

// ---------- 卫星授权客户端 ----------

// AuthorizeURL 拼浏览器跳转地址（面板登录态 → 授权页 → 带 code 回跳 redirect_uri）。
func (s *UserGatewayService) AuthorizeURL(state string) string {
	return s.AuthorizeURLForUsage(state, model.HualongUsageVideo)
}

// AuthorizeURLForUsage 在旧 video 链接基础上附带 usage，主站据此返回该用途的 Key 候选。
func (s *UserGatewayService) AuthorizeURLForUsage(state, usage string) string {
	usage, _ = model.NormalizeHualongUsage(usage)
	q := url.Values{}
	q.Set("client_id", s.cfg.AuthClientID)
	q.Set("redirect_uri", s.cfg.AuthRedirectURI)
	q.Set("state", state)
	q.Set("usage", usage)
	return strings.TrimRight(s.cfg.BaseURL, "/") + "/satellite/authorize?" + q.Encode()
}

// BalanceCached 查华龙余额，30s 进程内缓存（顶栏轮询用，减轻网关）。
func (s *UserGatewayService) BalanceCached(ctx context.Context, userID uint64) (float64, error) {
	s.balMu.Lock()
	if item, ok := s.balCache[userID]; ok && time.Since(item.at) < 30*time.Second {
		s.balMu.Unlock()
		return item.v, nil
	}
	s.balMu.Unlock()
	v, err := s.Balance(ctx, userID)
	if err != nil {
		return 0, err
	}
	s.balMu.Lock()
	if s.balCache == nil {
		s.balCache = map[uint64]balItem{}
	}
	s.balCache[userID] = balItem{v: v, at: time.Now()}
	s.balMu.Unlock()
	return v, nil
}

// Balance 用用户的网关密钥查华龙余额。
func (s *UserGatewayService) Balance(ctx context.Context, userID uint64) (float64, error) {
	key, err := s.ResolveUserKey(ctx, userID)
	if err != nil {
		return 0, err
	}
	var out struct {
		Balance float64 `json:"balance"`
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(s.cfg.BaseURL, "/")+"/api/v1/satellite/balance-by-key", nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+key)
	status, err := s.doJSONStatus(req, &out)
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return 0, errcode.ErrUserGatewayKeyInvalid
	}
	if err != nil {
		return 0, err
	}
	return out.Balance, nil
}

// postJSON 以 JSON POST 网关端点；bearer 非空时带卫星 JWT。
func (s *UserGatewayService) postJSON(ctx context.Context, path string, body any, bearer string, out any) error {
	bz, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(s.cfg.BaseURL, "/")+path, bytes.NewReader(bz))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	return s.doJSON(req, out)
}

// doJSON 执行请求并解包网关的信封 {code,message|msg,data}。
func (s *UserGatewayService) doJSON(req *http.Request, out any) error {
	_, err := s.doJSONStatus(req, out)
	return err
}

// doJSONStatus 执行请求并同时返回 HTTP 状态码，供调用方识别凭证失效。
func (s *UserGatewayService) doJSONStatus(req *http.Request, out any) (int, error) {
	resp, err := s.client.Do(req)
	if err != nil {
		return 0, errcode.ErrInternal.WithMsg("连不上华龙网关，请稍后重试")
	}
	defer resp.Body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, (1<<20)+1))
	// 1. 仅映射已知的确定性选择冲突；文案由本地定义，不回显上游正文。
	if readErr == nil && len(raw) <= 1<<20 && gatewayChoiceUnavailable(resp.StatusCode, raw) {
		return resp.StatusCode, errcode.ErrHualongChoiceUnavailable
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return resp.StatusCode, errcode.ErrHualongSelectionExpired
	}
	if resp.StatusCode != http.StatusOK {
		return resp.StatusCode, errcode.ErrInternal.WithMsg("华龙网关请求失败，请稍后重试")
	}
	var env struct {
		Code *int            `json:"code"`
		Data json.RawMessage `json:"data"`
	}
	if readErr != nil || len(raw) > 1<<20 || json.Unmarshal(raw, &env) != nil || env.Code == nil {
		return resp.StatusCode, errcode.ErrInternal.WithMsg("华龙网关响应格式异常")
	}
	if *env.Code != 0 {
		return resp.StatusCode, errcode.ErrInternal.WithMsg("华龙网关请求失败，请稍后重试")
	}
	if out != nil {
		if len(env.Data) == 0 || string(env.Data) == "null" || json.Unmarshal(env.Data, out) != nil {
			return resp.StatusCode, errcode.ErrInternal.WithMsg("华龙网关数据解析失败")
		}
	}
	return resp.StatusCode, nil
}

// gatewayChoiceUnavailable 只接受主站明确的 Key 占用原因，其余错误继续按通用网关失败处理。
func gatewayChoiceUnavailable(status int, raw []byte) bool {
	if status != http.StatusConflict {
		return false
	}
	var envelope struct {
		Reason string `json:"reason"`
	}
	return json.Unmarshal(raw, &envelope) == nil && envelope.Reason == "key_unavailable"
}

// OutboundKeyResolver 返回文本链路的出网密钥解析函数（hualong 用户密钥模式）：
// 开启时只允许使用当前用户的密钥；未开启时才使用渠道密钥。
func OutboundKeyResolver(u *UserGatewayService, fallback provider.SecretResolver) func(ctx context.Context, snap *provider.Snapshot, userID uint64) (string, error) {
	return func(ctx context.Context, snap *provider.Snapshot, userID uint64) (string, error) {
		if u != nil && u.UserKeyEnabled() {
			return u.ResolveUserKeyForUsage(ctx, userID, model.HualongUsageText, "")
		}
		return fallback.Get(ctx, model.ChannelSecretName(snap.Channel.Key))
	}
}
