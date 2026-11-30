package handler

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/response"
	"video-canvas/internal/service"
)

// UserHandler 处理注册、登录与注册配置。
type UserHandler struct {
	svc         *service.UserService
	userGW      *service.UserGatewayService
	stateStore  HualongStateStore
	selection   *service.HualongSelectionService
	credentials HualongCredentialManager
}

const (
	hualongStateCookie = "__Host-hualong_state"
	hualongStateTTL    = 15 * time.Minute
)

// HualongStateStore 是华龙授权 state 的最小读写接口。
type HualongStateStore interface {
	// Set 保存 state 值并设置有效期。
	Set(ctx context.Context, key, value string, ttl time.Duration) error
	// GetDel 原子读取并删除 state，防止授权回调重放。
	GetDel(ctx context.Context, key string) (string, error)
}

type hualongStateValue struct {
	Browser    string `json:"browser"`
	LinkUserID uint64 `json:"link_user_id,omitempty"`
	Usage      string `json:"usage"`
}

// NewUserHandler 创建用户 handler。
func NewUserHandler(svc *service.UserService) *UserHandler {
	return &UserHandler{svc: svc}
}

// clientMeta 取请求方的 IP 与 User-Agent，供登录记录与发码限频使用。
func clientMeta(c *gin.Context) service.ClientMeta {
	return service.ClientMeta{IP: c.ClientIP(), UserAgent: c.GetHeader("User-Agent")}
}

// Config 返回登录页需要的注册配置（GET /auth/config）。
func (h *UserHandler) Config(c *gin.Context) {
	cfg, err := h.svc.AuthConfig(c.Request.Context())
	if err != nil {
		response.Fail(c, err)
		return
	}
	// 华龙账号登录是否可用由网关联动配置决定（client_id/secret/redirect_uri 齐备）；
	// 启用后画布只保留华龙登录：密码登录、注册和邮箱验证码一并关闭。
	cfg.HualongAuthEnabled = h.userGW != nil && h.userGW.Enabled()
	cfg.LocalLoginEnabled = !cfg.HualongAuthEnabled
	if cfg.HualongAuthEnabled {
		cfg.RegisterEnabled = false
		cfg.EmailVerifyRequired = false
	}
	if h.userGW != nil {
		cfg.HualongBillingEnabled = h.userGW.UserKeyEnabled()
		cfg.HualongSiteURL = h.userGW.HualongSiteURL()
	}
	response.OK(c, cfg)
}

// hualongOnly 华龙登录启用时，画布自己的账号密码登录与注册全部关闭。
func (h *UserHandler) hualongOnly() bool { return h.userGW != nil && h.userGW.Enabled() }

// SendRegisterCode 给邮箱发送注册验证码（POST /auth/register/code）。
func (h *UserHandler) SendRegisterCode(c *gin.Context) {
	if h.hualongOnly() {
		response.Fail(c, service.ErrLocalLoginDisabled)
		return
	}
	var req model.SendRegisterCodeReq
	if !BindJSON(c, &req) {
		return
	}
	if err := h.svc.SendRegisterCode(c.Request.Context(), req.Email, c.ClientIP()); err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, nil)
}

// Register 用户注册，成功后直接登录并返回 token（POST /auth/register）。
func (h *UserHandler) Register(c *gin.Context) {
	if h.hualongOnly() {
		response.Fail(c, service.ErrLocalLoginDisabled)
		return
	}
	var req model.RegisterUserReq
	if !BindJSON(c, &req) {
		return
	}
	view, err := h.svc.Register(c.Request.Context(), &req, clientMeta(c))
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, view)
}

// Login 用户登录，返回 JWT token、过期时间与角色（POST /auth/login）。
func (h *UserHandler) Login(c *gin.Context) {
	if h.hualongOnly() {
		response.Fail(c, service.ErrLocalLoginDisabled)
		return
	}
	var req model.LoginUserReq
	if !BindJSON(c, &req) {
		return
	}
	view, err := h.svc.Login(c.Request.Context(), req.Username, req.Password, clientMeta(c))
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, view)
}

// ---------- 华龙账号（卫星授权）登录 ----------

// SetUserGateway 注入华龙网关联动（登录跳转、代开 key、余额）；未注入时相关端点返回未启用。
func (h *UserHandler) SetUserGateway(u *service.UserGatewayService, store HualongStateStore) {
	h.userGW = u
	h.stateStore = store
}

// SetHualongStateStore 覆盖华龙授权 state 存储，供依赖组装和隔离测试使用。
func (h *UserHandler) SetHualongStateStore(store HualongStateStore) {
	h.stateStore = store
}

// HualongStart 生成普通登录 state 并返回华龙授权页地址（GET /auth/hualong/start）。
func (h *UserHandler) HualongStart(c *gin.Context) {
	h.startHualong(c, 0, c.Query("usage"))
}

// HualongBind 为当前画布账号发起显式绑定（POST /me/hualong/bind），返回同一个主站授权页地址。
func (h *UserHandler) HualongBind(c *gin.Context) {
	userID := currentUserID(c)
	if userID == 0 {
		response.Fail(c, errcode.ErrUnauthorized)
		return
	}
	usage, ok := bindHualongUsage(c)
	if !ok {
		return
	}
	h.startHualong(c, userID, usage)
}

// bindHualongUsage 优先读取 UI 的 JSON {usage}，兼容旧 query；两个来源冲突时拒绝。
func bindHualongUsage(c *gin.Context) (string, bool) {
	var body struct {
		Usage string `json:"usage"`
	}
	raw, err := io.ReadAll(io.LimitReader(c.Request.Body, 4097))
	if err != nil || len(raw) > 4096 {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("请求内容过大或读取失败"))
		return "", false
	}
	hasBody := len(strings.TrimSpace(string(raw))) > 0
	if hasBody {
		decoder := json.NewDecoder(strings.NewReader(string(raw)))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&body) != nil || decoder.Decode(new(any)) != io.EOF {
			response.Fail(c, errcode.ErrInvalidParams)
			return "", false
		}
	}
	queryUsage := strings.TrimSpace(c.Query("usage"))
	bodyUsage := strings.TrimSpace(body.Usage)
	if queryUsage == "" {
		return bodyUsage, true
	}
	if bodyUsage == "" {
		return queryUsage, true
	}
	queryNormalized, queryOK := model.NormalizeHualongUsage(queryUsage)
	bodyNormalized, bodyOK := model.NormalizeHualongUsage(bodyUsage)
	if !queryOK || !bodyOK || queryNormalized != bodyNormalized {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("usage 参数冲突"))
		return "", false
	}
	return queryNormalized, true
}

// startHualong 创建浏览器绑定且一次性的授权 state；linkUserID 非零时记录显式绑定目标。
func (h *UserHandler) startHualong(c *gin.Context, linkUserID uint64, usage string) {
	// 1. 网关与 state 存储必须完整配置，缺一不可。
	if h.userGW == nil || !h.userGW.Enabled() || h.stateStore == nil {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("华龙账号登录未启用"))
		return
	}
	usage, ok := model.NormalizeHualongUsage(usage)
	if !ok {
		response.Fail(c, errcode.ErrHualongUsageInvalid)
		return
	}
	// 2. 生成不可预测 state，并把浏览器 state 与可选绑定目标放进 Redis。
	state, err := service.RandomStateHex()
	if err != nil {
		response.Fail(c, errcode.ErrInternal.WithMsg("生成登录状态失败"))
		return
	}
	raw, err := json.Marshal(hualongStateValue{Browser: state, LinkUserID: linkUserID, Usage: usage})
	if err != nil {
		response.Fail(c, errcode.ErrInternal.WithMsg("生成登录状态失败"))
		return
	}
	if err := h.stateStore.Set(c.Request.Context(), "hualong:state:"+state, string(raw), hualongStateTTL); err != nil {
		response.Fail(c, errcode.ErrInternal.WithMsg("生成登录状态失败"))
		return
	}
	// 3. Cookie 再绑定一次发起浏览器；Host 前缀禁止子域覆盖，Lax 允许从主站跳回画布。
	http.SetCookie(c.Writer, &http.Cookie{
		Name: hualongStateCookie, Value: state, Path: "/", MaxAge: int(hualongStateTTL.Seconds()),
		HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	})
	// 4. 只返回授权地址，不泄漏 state 之外的授权客户端凭据。
	response.OK(c, gin.H{"authorize_url": h.userGW.AuthorizeURLForUsage(state, usage)})
}

// HualongCallback 兑换一次性 code，只暂存身份与选项，等待用户确认后开通 Key。
func (h *UserHandler) HualongCallback(c *gin.Context) {
	if h.userGW == nil || !h.userGW.Enabled() || h.stateStore == nil {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("华龙账号登录未启用"))
		return
	}
	var req struct {
		Code  string `json:"code" binding:"required"`
		State string `json:"state" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("参数不完整"))
		return
	}
	// Redis 中存在 state 不代表它属于当前浏览器，必须先验证同源 Cookie。
	cookie, err := c.Request.Cookie(hualongStateCookie)
	if err != nil || subtle.ConstantTimeCompare([]byte(cookie.Value), []byte(req.State)) != 1 {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("登录状态与浏览器不匹配，请重新发起登录"))
		return
	}
	raw, err := h.stateStore.GetDel(c.Request.Context(), "hualong:state:"+req.State)
	if err != nil {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("登录状态已过期，请重新发起登录"))
		return
	}
	h.clearHualongStateCookie(c)
	state, err := decodeHualongState(raw, req.State)
	if err != nil {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("登录状态无效，请重新发起登录"))
		return
	}
	if h.selection == nil {
		response.Fail(c, errcode.ErrInternal.WithMsg("Key 选择服务未启用"))
		return
	}
	id, view, err := h.selection.PrepareForUsage(c.Request.Context(), req.Code, state.LinkUserID, state.Usage)
	if err != nil {
		response.Fail(c, err)
		return
	}
	http.SetCookie(c.Writer, &http.Cookie{
		Name: hualongSelectionCookie, Value: id, Path: "/", MaxAge: max(1, int(time.Until(time.Unix(view.ExpiresAt, 0)).Seconds())),
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})
	c.Header("Cache-Control", "no-store")
	response.OK(c, view)
}

// decodeHualongState 校验 JSON state 中的浏览器绑定，返回可选绑定目标。
func decodeHualongState(raw, expectedBrowser string) (*hualongStateValue, error) {
	var state hualongStateValue
	if err := json.Unmarshal([]byte(raw), &state); err != nil {
		return nil, err
	}
	if state.Browser == "" || subtle.ConstantTimeCompare([]byte(state.Browser), []byte(expectedBrowser)) != 1 {
		return nil, errcode.ErrInvalidParams
	}
	usage, ok := model.NormalizeHualongUsage(state.Usage)
	if !ok {
		return nil, errcode.ErrHualongUsageInvalid
	}
	state.Usage = usage
	return &state, nil
}

func (h *UserHandler) clearHualongStateCookie(c *gin.Context) {
	http.SetCookie(c.Writer, &http.Cookie{
		Name: hualongStateCookie, Path: "/", MaxAge: -1,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	})
}

// HualongBalance GET /me/hualong/balance：当前用户的华龙余额（30s 缓存）。
func (h *UserHandler) HualongBalance(c *gin.Context) {
	if h.userGW == nil || !h.userGW.Enabled() {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("华龙账号登录未启用"))
		return
	}
	balance, err := h.userGW.BalanceCached(c.Request.Context(), currentUserID(c))
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, gin.H{"balance": balance})
}
