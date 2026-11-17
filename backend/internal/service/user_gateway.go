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
	"video-canvas/internal/pkg/outbound"
	"video-canvas/internal/pkg/errcode"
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

	balMu    sync.Mutex
	balCache map[uint64]balItem
}

// AISecretWriter 写密钥的窄接口（*AIConfigService 满足）。
type AISecretWriter interface {
	SetSecret(ctx context.Context, name, value string, adminID uint64) error
}

func NewUserGatewayService(cfg *config.Gateway, secrets provider.SecretResolver, setter AISecretWriter) *UserGatewayService {
	return &UserGatewayService{cfg: cfg, secrets: secrets, setter: setter,
		client: outbound.Client("hualong.satellite", &http.Client{Timeout: 15 * time.Second})}
}

// RandomStateHex 生成登录 state（16 字节随机数的十六进制）。
func RandomStateHex() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// Enabled 登录功能是否已配置（client_id/secret/base_url 齐备）。
func (s *UserGatewayService) Enabled() bool {
	return s.cfg != nil && s.cfg.BaseURL != "" && s.cfg.AuthClientID != "" && s.cfg.AuthClientSecret != ""
}

// UserKeyEnabled 出网是否改用用户密钥。
func (s *UserGatewayService) UserKeyEnabled() bool { return s.cfg != nil && s.cfg.UserKeyEnabled }

// ResolveUserKey 取用户的华龙网关密钥；未绑定时返回 ErrUserGatewayKeyMissing。
func (s *UserGatewayService) ResolveUserKey(ctx context.Context, userID uint64) (string, error) {
	if userID == 0 {
		return "", ErrUserGatewayKeyMissing
	}
	k, err := s.secrets.Get(ctx, UserGatewaySecretName(userID))
	if err != nil || strings.TrimSpace(k) == "" {
		return "", ErrUserGatewayKeyMissing
	}
	return strings.TrimSpace(k), nil
}

// StoreUserKey 保存用户的华龙网关密钥（卫星登录成功后调用）。
func (s *UserGatewayService) StoreUserKey(ctx context.Context, userID uint64, key string) error {
	return s.setter.SetSecret(ctx, UserGatewaySecretName(userID), key, userID)
}

// HasUserKey 用户是否已绑定密钥（不取明文）。
func (s *UserGatewayService) HasUserKey(ctx context.Context, userID uint64) bool {
	_, err := s.ResolveUserKey(ctx, userID)
	return err == nil
}

// ---------- 卫星授权客户端 ----------

// AuthorizeURL 拼浏览器跳转地址（面板登录态 → 授权页 → 带 code 回跳 redirect_uri）。
func (s *UserGatewayService) AuthorizeURL(state string) string {
	q := url.Values{}
	q.Set("client_id", s.cfg.AuthClientID)
	q.Set("redirect_uri", s.cfg.AuthRedirectURI)
	q.Set("state", state)
	return strings.TrimRight(s.cfg.BaseURL, "/") + "/satellite/authorize?" + q.Encode()
}

type satelliteTokenResponse struct {
	AccessToken string `json:"access_token"`
	User        struct {
		ID       int64  `json:"id"`
		Email    string `json:"email"`
		Username string `json:"username"`
	} `json:"user"`
}

// Exchange 登录回调：code 换卫星 JWT + 用户身份，再代开专用 API Key。
// 返回（email, username, apiKey）。
func (s *UserGatewayService) Exchange(ctx context.Context, code string) (email, username, apiKey string, err error) {
	var tok satelliteTokenResponse
	if err = s.postJSON(ctx, "/api/v1/satellite/token", map[string]string{
		"client_id": s.cfg.AuthClientID, "client_secret": s.cfg.AuthClientSecret, "code": code,
	}, "", &tok); err != nil {
		return "", "", "", err
	}
	if tok.AccessToken == "" || tok.User.Email == "" {
		return "", "", "", errcode.ErrInternal.WithMsg("网关返回的身份信息不完整")
	}
	var prov struct {
		Key string `json:"key"`
	}
	if err = s.postJSON(ctx, "/api/v1/satellite/provision-key", map[string]string{}, tok.AccessToken, &prov); err != nil {
		return "", "", "", err
	}
	if prov.Key == "" {
		return "", "", "", errcode.ErrInternal.WithMsg("网关没有返回 API Key")
	}
	return tok.User.Email, tok.User.Username, prov.Key, nil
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
	if err = s.doJSON(req, &out); err != nil {
		return 0, err
	}
	return out.Balance, nil
}

// postJSON 以 JSON POST 网关端点；bearer 非空时带卫星 JWT。
func (s *UserGatewayService) postJSON(ctx context.Context, path string, body map[string]string, bearer string, out any) error {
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

// doJSON 执行请求并解包网关的信封 {code,msg,data}。
func (s *UserGatewayService) doJSON(req *http.Request, out any) error {
	resp, err := s.client.Do(req)
	if err != nil {
		return errcode.ErrInternal.WithMsg("连不上华龙网关：" + err.Error())
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return errcode.ErrInternal.WithMsg(fmt.Sprintf("华龙网关返回 %d：%s", resp.StatusCode, truncateStr(string(raw), 200)))
	}
	var env struct {
		Code int             `json:"code"`
		Msg  string          `json:"msg"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return errcode.ErrInternal.WithMsg("华龙网关响应格式异常")
	}
	if env.Code != 0 {
		return errcode.ErrInternal.WithMsg("华龙网关：" + truncateStr(env.Msg, 200))
	}
	if out != nil && len(env.Data) > 0 {
		if err := json.Unmarshal(env.Data, out); err != nil {
			return errcode.ErrInternal.WithMsg("华龙网关数据解析失败")
		}
	}
	return nil
}

func truncateStr(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

// OutboundKeyResolver 返回文本链路的出网密钥解析函数（hualong 用户密钥模式）：
// 开启且用户已绑定 → 用户密钥；系统路径（userID=0）或未开启 → 渠道密钥。
func OutboundKeyResolver(u *UserGatewayService, fallback provider.SecretResolver) func(ctx context.Context, snap *provider.Snapshot, userID uint64) (string, error) {
	return func(ctx context.Context, snap *provider.Snapshot, userID uint64) (string, error) {
		if u != nil && u.UserKeyEnabled() && userID != 0 {
			if k, err := u.ResolveUserKey(ctx, userID); err == nil {
				return k, nil
			} else {
				return "", err
			}
		}
		return fallback.Get(ctx, model.ChannelSecretName(snap.Channel.Key))
	}
}
