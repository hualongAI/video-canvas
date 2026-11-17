package handler

import (
	"time"

	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/response"
	"video-canvas/internal/service"
)

// UserHandler 处理注册、登录与注册配置。
type UserHandler struct {
	svc    *service.UserService
	userGW *service.UserGatewayService
	rdb    redis.UniversalClient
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
	// 华龙账号登录是否可用由网关联动配置决定（client_id/secret/base_url 齐备）
	cfg.HualongAuthEnabled = h.userGW != nil && h.userGW.Enabled()
	response.OK(c, cfg)
}

// SendRegisterCode 给邮箱发送注册验证码（POST /auth/register/code）。
func (h *UserHandler) SendRegisterCode(c *gin.Context) {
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
func (h *UserHandler) SetUserGateway(u *service.UserGatewayService, rdb redis.UniversalClient) {
	h.userGW = u
	h.rdb = rdb
}

// HualongStart GET /auth/hualong/start：生成防重放 state（Redis 15 分钟）并返回网关授权页地址。
func (h *UserHandler) HualongStart(c *gin.Context) {
	if h.userGW == nil || !h.userGW.Enabled() || h.rdb == nil {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("华龙账号登录未启用"))
		return
	}
	state := service.RandomStateHex()
	if err := h.rdb.Set(c.Request.Context(), "hualong:state:"+state, "1", 15*time.Minute).Err(); err != nil {
		response.Fail(c, errcode.ErrInternal.WithMsg("生成登录状态失败"))
		return
	}
	response.OK(c, gin.H{"authorize_url": h.userGW.AuthorizeURL(state)})
}

// HualongCallback POST /auth/hualong/callback：code 兑换身份，找/建用户，存代开的网关密钥，发画布会话。
func (h *UserHandler) HualongCallback(c *gin.Context) {
	if h.userGW == nil || !h.userGW.Enabled() || h.rdb == nil {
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
	if err := h.rdb.GetDel(c.Request.Context(), "hualong:state:"+req.State).Err(); err != nil {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("登录状态已过期，请重新发起登录"))
		return
	}
	email, username, key, err := h.userGW.Exchange(c.Request.Context(), req.Code)
	if err != nil {
		response.Fail(c, err)
		return
	}
	view, uid, err := h.svc.LoginWithHualong(c.Request.Context(), email, username, clientMeta(c))
	if err != nil {
		response.Fail(c, err)
		return
	}
	// 代开的网关密钥落库：之后的生成与余额查询都用它
	if err := h.userGW.StoreUserKey(c.Request.Context(), uid, key); err != nil {
		response.Fail(c, errcode.ErrInternal.WithMsg("保存华龙网关密钥失败，请重试登录"))
		return
	}
	response.OK(c, view)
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
