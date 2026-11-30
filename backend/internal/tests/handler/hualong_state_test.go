package handler_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"

	"video-canvas/internal/cache"
	"video-canvas/internal/config"
	"video-canvas/internal/handler"
	"video-canvas/internal/middleware"
	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/utils"
	"video-canvas/internal/repository"
	"video-canvas/internal/router"
	"video-canvas/internal/service"
)

const hualongHandlerSecret = "hualong-handler-secret"

type hualongHandlerRepo struct {
	mu     sync.Mutex
	users  map[uint64]*model.User
	nextID uint64
}

func newHualongHandlerRepo() *hualongHandlerRepo {
	return &hualongHandlerRepo{users: map[uint64]*model.User{}, nextID: 10}
}

func (r *hualongHandlerRepo) seed(user model.User) *model.User {
	r.mu.Lock()
	defer r.mu.Unlock()
	if user.ID == 0 {
		r.nextID++
		user.ID = r.nextID
	}
	if user.Status == "" {
		user.Status = model.UserStatusActive
	}
	if user.Role == "" {
		user.Role = model.RoleUser
	}
	cp := user
	r.users[user.ID] = &cp
	return &cp
}

func (r *hualongHandlerRepo) GetByID(_ context.Context, id uint64) (*model.User, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	user, ok := r.users[id]
	if !ok {
		return nil, repository.ErrNotFound
	}
	cp := *user
	return &cp, nil
}

func (r *hualongHandlerRepo) GetByUsername(_ context.Context, username string) (*model.User, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, user := range r.users {
		if user.Username == username {
			cp := *user
			return &cp, nil
		}
	}
	return nil, repository.ErrNotFound
}

func (r *hualongHandlerRepo) GetByEmail(_ context.Context, email string) (*model.User, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, user := range r.users {
		if user.Email != "" && strings.EqualFold(user.Email, email) {
			cp := *user
			return &cp, nil
		}
	}
	return nil, repository.ErrNotFound
}

func (r *hualongHandlerRepo) GetByHualongUserID(_ context.Context, id int64) (*model.User, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, user := range r.users {
		if user.HualongUserID != nil && *user.HualongUserID == id {
			cp := *user
			return &cp, nil
		}
	}
	return nil, repository.ErrNotFound
}

func (r *hualongHandlerRepo) Update(_ context.Context, id uint64, fields map[string]any) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	user, ok := r.users[id]
	if !ok {
		return repository.ErrNotFound
	}
	if role, ok := fields["role"].(string); ok {
		user.Role = role
	}
	if idValue, ok := fields["hualong_user_id"].(int64); ok {
		user.HualongUserID = &idValue
	}
	if verifiedAt, ok := fields["email_verified_at"].(time.Time); ok {
		user.EmailVerifiedAt = &verifiedAt
	}
	if lastLoginAt, ok := fields["last_login_at"].(time.Time); ok {
		user.LastLoginAt = &lastLoginAt
	}
	return nil
}

func (r *hualongHandlerRepo) Count(context.Context) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return int64(len(r.users)), nil
}

func (r *hualongHandlerRepo) EmailExists(_ context.Context, email string) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, user := range r.users {
		if user.Email != "" && strings.EqualFold(user.Email, email) {
			return true, nil
		}
	}
	return false, nil
}

func (r *hualongHandlerRepo) InsertLoginLog(context.Context, *model.UserLoginLog) error {
	return nil
}

func (r *hualongHandlerRepo) WithTx(_ context.Context, fn func(tx repository.UserTx) error) error {
	return fn(r)
}

func (r *hualongHandlerRepo) LockRegistration(context.Context) error { return nil }
func (r *hualongHandlerRepo) LockRoleChange(context.Context) error   { return nil }

func (r *hualongHandlerRepo) UsernameExists(_ context.Context, username string) (bool, error) {
	_, err := r.GetByUsername(context.Background(), username)
	return err == nil, nil
}

func (r *hualongHandlerRepo) Create(_ context.Context, user *model.User) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.nextID++
	user.ID = r.nextID
	cp := *user
	r.users[user.ID] = &cp
	return nil
}

func (r *hualongHandlerRepo) CreateCredit(context.Context, uint64, int) error { return nil }
func (r *hualongHandlerRepo) CountByRole(_ context.Context, role string) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	var count int64
	for _, user := range r.users {
		if user.Role == role {
			count++
		}
	}
	return count, nil
}

type hualongHandlerPolicy struct{}

func (hualongHandlerPolicy) RegisterEnabled(context.Context) (bool, error) { return true, nil }
func (hualongHandlerPolicy) InitialCredits(context.Context) (int, error)   { return 20, nil }

type hualongHandlerMail struct{}

func (hualongHandlerMail) Enabled(context.Context) (bool, error) { return false, nil }
func (hualongHandlerMail) SendVerifyCode(context.Context, string, string) error {
	return nil
}

type hualongStateMemory struct {
	values map[string]string
	ttls   map[string]time.Duration
	err    error
}

func (s *hualongStateMemory) Set(_ context.Context, key, value string, ttl time.Duration) error {
	if s.err != nil {
		return s.err
	}
	s.values[key] = value
	s.ttls[key] = ttl
	return nil
}

func (s *hualongStateMemory) GetDel(_ context.Context, key string) (string, error) {
	if s.err != nil {
		return "", s.err
	}
	value, ok := s.values[key]
	if !ok {
		return "", redis.Nil
	}
	delete(s.values, key)
	return value, nil
}

type hualongKeyWriter struct {
	userID uint64
	key    string
}

func (w *hualongKeyWriter) SetSecret(_ context.Context, _ string, value string, userID uint64) error {
	w.userID = userID
	w.key = value
	return nil
}

type hualongHandlerEnv struct {
	handler *handler.UserHandler
	repo    *hualongHandlerRepo
	state   *hualongStateMemory
	writer  *hualongKeyWriter
}

func newHualongHandlerEnv(t *testing.T) *hualongHandlerEnv {
	t.Helper()
	gatewaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/satellite/token":
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"satellite-token","user":{"id":42,"email":"owner@example.test","username":"owner","role":"admin"}}}`))
		case "/api/v1/satellite/key-options":
			_, _ = w.Write([]byte(`{"code":0,"data":{"api_keys":[{"id":9,"name":"已有","masked_key":"***1234","group_id":2,"group_name":"可用组"}],"groups":[{"id":2,"name":"可用组"}]}}`))
		case "/api/v1/satellite/provision-key":
			_, _ = w.Write([]byte(`{"code":0,"data":{"key":"fresh-user-key"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(gatewaySrv.Close)
	repo := newHualongHandlerRepo()
	writer := &hualongKeyWriter{}
	userSvc := service.NewUserService(service.UserDeps{
		Repo: repo, Policy: hualongHandlerPolicy{}, Mail: hualongHandlerMail{},
		JWTSecret: hualongHandlerSecret, JWTIssuer: "test", JWTExpireHours: 1,
	})
	gateway := service.NewUserGatewayService(&config.Gateway{
		BaseURL: gatewaySrv.URL, AuthClientID: "canvas", AuthClientSecret: "secret",
		AuthRedirectURI: "https://video.example.test/login/hualong",
	}, hualongTestSecrets{}, writer)
	state := &hualongStateMemory{values: map[string]string{}, ttls: map[string]time.Duration{}}
	h := handler.NewUserHandler(userSvc)
	h.SetUserGateway(gateway, nil)
	h.SetHualongStateStore(state)
	h.SetHualongSelection(service.NewHualongSelectionService(gateway, userSvc, &handlerPendingMemory{values: map[string]string{}}))
	return &hualongHandlerEnv{handler: h, repo: repo, state: state, writer: writer}
}

type hualongTestSecrets struct{}

func (hualongTestSecrets) Get(context.Context, string) (string, error) {
	return "", errors.New("not found")
}

type hualongBalanceSecrets struct{}

func (hualongBalanceSecrets) Get(context.Context, string) (string, error) {
	return "stored-user-key", nil
}

type hualongHandlerResp struct {
	status int
	code   int
	msg    string
	data   json.RawMessage
	raw    string
}

func serveHualongHandler(t *testing.T, engine *gin.Engine, req *http.Request) hualongHandlerResp {
	t.Helper()
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)
	var parsed struct {
		Code int             `json:"code"`
		Msg  string          `json:"msg"`
		Data json.RawMessage `json:"data"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &parsed)
	return hualongHandlerResp{status: w.Code, code: parsed.Code, msg: parsed.Msg, data: parsed.Data, raw: w.Body.String()}
}

func TestHualongCallbackRejectsStateFromAnotherBrowser(t *testing.T) {
	gin.SetMode(gin.TestMode)
	rdb := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", DialTimeout: time.Millisecond, MaxRetries: -1})
	t.Cleanup(func() { _ = rdb.Close() })
	h := handler.NewUserHandler(nil)
	h.SetUserGateway(service.NewUserGatewayService(&config.Gateway{BaseURL: "https://example.test", AuthClientID: "client", AuthClientSecret: "secret", AuthRedirectURI: "https://canvas.example.test/login/hualong"}, nil, nil), cache.NewHualongStateStore(rdb))
	r := gin.New()
	r.POST("/callback", h.HualongCallback)
	req := httptest.NewRequest(http.MethodPost, "/callback", strings.NewReader(`{"code":"code","state":"other-browser-state"}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if !strings.Contains(w.Body.String(), "登录状态与浏览器不匹配") {
		t.Fatalf("应在消费授权状态之前拒绝非发起浏览器: %s", w.Body.String())
	}
}

func TestHualongBindStartStoresCanvasUserInJSONState(t *testing.T) {
	gin.SetMode(gin.TestMode)
	env := newHualongHandlerEnv(t)
	engine := gin.New()
	engine.POST("/bind", func(c *gin.Context) {
		c.Set(middleware.CtxUserIDKey, uint(7))
		env.handler.HualongBind(c)
	})

	resp := serveHualongHandler(t, engine, httptest.NewRequest(http.MethodPost, "/bind?usage=image", http.NoBody))
	if resp.status != http.StatusOK || resp.code != 0 {
		t.Fatalf("发起绑定失败: %s", resp.raw)
	}
	var body map[string]string
	_ = json.Unmarshal(resp.data, &body)
	if !strings.Contains(body["authorize_url"], "/satellite/authorize?") {
		t.Fatalf("应返回授权地址: %s", resp.raw)
	}
	if !strings.Contains(body["authorize_url"], "usage=image") {
		t.Fatalf("授权地址必须携带 usage scope: %s", resp.raw)
	}

	// 从授权地址取 state，再精确核对 Redis 中记录的值和 TTL。
	req := httptest.NewRequest(http.MethodPost, "/bind?usage=image", http.NoBody)
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != "__Host-hualong_state" || !cookies[0].Secure || !cookies[0].HttpOnly {
		t.Fatalf("绑定应设置安全的浏览器 state Cookie: %+v", cookies)
	}
	state := cookies[0].Value
	raw, ok := env.state.values["hualong:state:"+state]
	if !ok {
		t.Fatalf("Redis 中没有 state: %v", env.state.values)
	}
	var payload struct {
		Browser    string `json:"browser"`
		LinkUserID uint64 `json:"link_user_id"`
		Usage      string `json:"usage"`
	}
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		t.Fatalf("state 必须是 JSON: %q %v", raw, err)
	}
	if payload.Browser != state || payload.LinkUserID != 7 || payload.Usage != "image" {
		t.Fatalf("state 未记录发起浏览器或绑定目标: %+v", payload)
	}
	if env.state.ttls["hualong:state:"+state] != 15*time.Minute {
		t.Fatalf("state TTL 必须是 15 分钟: %v", env.state.ttls)
	}
}

func TestHualongBindReadsUsageFromUIBody(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, usage := range []string{model.HualongUsageImage, model.HualongUsageText} {
		t.Run(usage, func(t *testing.T) {
			env := newHualongHandlerEnv(t)
			engine := router.New(gin.TestMode, hualongHandlerSecret, router.Handlers{
				Health: &handler.HealthHandler{},
				User:   env.handler,
				UserState: func(context.Context, uint64) (*middleware.UserState, error) {
					return &middleware.UserState{Role: model.RoleUser, Status: model.UserStatusActive, TokenVersion: 1}, nil
				},
			})
			token, _, err := utils.GenerateToken(7, "canvas-user", 1, hualongHandlerSecret, "test", 1)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(http.MethodPost, "/api/v1/me/hualong/bind", strings.NewReader(`{"usage":"`+usage+`"}`))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+token)
			resp := serveHualongHandler(t, engine, req)
			if resp.status != http.StatusOK || resp.code != 0 || !strings.Contains(string(resp.data), "usage="+usage) {
				t.Fatalf("bind body 未把 %s 冻结进授权: %s", usage, resp.raw)
			}
			if len(env.state.values) != 1 {
				t.Fatalf("应只写一个 state: %+v", env.state.values)
			}
			for _, raw := range env.state.values {
				if !strings.Contains(raw, `"usage":"`+usage+`"`) || !strings.Contains(raw, `"link_user_id":7`) {
					t.Fatalf("state 未冻结 body usage: %s", raw)
				}
			}
		})
	}
}

func TestHualongBindRejectsConflictingUsageSources(t *testing.T) {
	gin.SetMode(gin.TestMode)
	env := newHualongHandlerEnv(t)
	engine := gin.New()
	engine.POST("/bind", func(c *gin.Context) {
		c.Set(middleware.CtxUserIDKey, uint(7))
		env.handler.HualongBind(c)
	})
	req := httptest.NewRequest(http.MethodPost, "/bind?usage=image", strings.NewReader(`{"usage":"video"}`))
	req.Header.Set("Content-Type", "application/json")
	resp := serveHualongHandler(t, engine, req)
	if resp.status != http.StatusBadRequest || resp.code != errcode.ErrInvalidParams.Code {
		t.Fatalf("query 与 body usage 冲突必须 400: %s", resp.raw)
	}
	if len(env.state.values) != 0 {
		t.Fatalf("冲突请求不能写授权 state: %+v", env.state.values)
	}
}

func TestHualongLinkCallbackUsesTargetCanvasSessionAndReprovisionsKey(t *testing.T) {
	gin.SetMode(gin.TestMode)
	env := newHualongHandlerEnv(t)
	target := env.repo.seed(model.User{Username: "existing", Role: model.RoleAdmin, Email: "owner@example.test"})
	env.state.values["hualong:state:browser-state"] = `{"browser":"browser-state","link_user_id":1}`
	// seed 从 11 开始编号，覆盖为固定 1，便于状态值可读。
	if target.ID != 1 {
		env.state.values["hualong:state:browser-state"] = `{"browser":"browser-state","link_user_id":` + itoa(target.ID) + `}`
	}
	engine := gin.New()
	engine.POST("/callback", env.handler.HualongCallback)
	engine.POST("/complete", env.handler.HualongSelectionComplete)
	engine.GET("/selection", env.handler.HualongSelection)
	req := httptest.NewRequest(http.MethodPost, "/callback", strings.NewReader(`{"code":"one-time-code","state":"browser-state"}`))
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(&http.Cookie{Name: "__Host-hualong_state", Value: "browser-state"})

	resp := callbackThenComplete(t, engine, req)
	if resp.status != http.StatusOK || resp.code != 0 {
		t.Fatalf("绑定选择失败: %s", resp.raw)
	}
	var login model.LoginView
	_ = json.Unmarshal(resp.data, &login)
	// 角色按主站同步：目标账号原为运营（admin），主站是管理员 → 升为运维（super_admin）
	if login.Token == "" || login.Role != model.RoleSuperAdmin {
		t.Fatalf("应为原画布账号签发会话并按主站同步角色: %s", resp.raw)
	}
	got, _ := env.repo.GetByID(context.Background(), target.ID)
	if got.HualongUserID == nil || *got.HualongUserID != 42 || got.EmailVerifiedAt == nil {
		t.Fatalf("回调应完成身份绑定: %+v", got)
	}
	if env.writer.userID != target.ID || env.writer.key != "fresh-user-key" {
		t.Fatalf("每次成功绑定都应保存新 key: %+v", env.writer)
	}
}

func TestHualongLinkCallbackReturnsBusinessConflict(t *testing.T) {
	gin.SetMode(gin.TestMode)
	env := newHualongHandlerEnv(t)
	bound := int64(99)
	target := env.repo.seed(model.User{Username: "existing", HualongUserID: &bound})
	env.state.values["hualong:state:browser-state"] = `{"browser":"browser-state","link_user_id":` + itoa(target.ID) + `}`
	engine := gin.New()
	engine.POST("/callback", env.handler.HualongCallback)
	engine.POST("/complete", env.handler.HualongSelectionComplete)
	engine.GET("/selection", env.handler.HualongSelection)
	req := httptest.NewRequest(http.MethodPost, "/callback", strings.NewReader(`{"code":"one-time-code","state":"browser-state"}`))
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(&http.Cookie{Name: "__Host-hualong_state", Value: "browser-state"})

	resp := callbackThenComplete(t, engine, req)
	if resp.status != http.StatusConflict || resp.code != errcode.ErrHualongCanvasBound.Code || resp.msg != errcode.ErrHualongCanvasBound.Msg {
		t.Fatalf("绑定冲突应按业务错误返回: %s", resp.raw)
	}
}

func TestHualongBalanceHandler(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tests := []struct {
		name       string
		status     int
		body       string
		wantStatus int
		wantCode   int
	}{
		{name: "成功", status: http.StatusOK, body: `{"code":0,"data":{"balance":12.5}}`, wantStatus: http.StatusOK},
		{
			name: "密钥失效", status: http.StatusUnauthorized, body: `{"message":"API key disabled"}`,
			wantStatus: http.StatusUnauthorized, wantCode: errcode.ErrUserGatewayKeyInvalid.Code,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			gatewaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tt.status)
				_, _ = w.Write([]byte(tt.body))
			}))
			t.Cleanup(gatewaySrv.Close)
			gateway := service.NewUserGatewayService(&config.Gateway{
				BaseURL: gatewaySrv.URL, AuthClientID: "canvas", AuthClientSecret: "secret",
				AuthRedirectURI: "https://video.example.test/login/hualong",
			}, hualongBalanceSecrets{}, nil)
			h := handler.NewUserHandler(nil)
			h.SetUserGateway(gateway, nil)
			engine := gin.New()
			engine.GET("/balance", func(c *gin.Context) {
				c.Set(middleware.CtxUserIDKey, uint(7))
				h.HualongBalance(c)
			})

			resp := serveHualongHandler(t, engine, httptest.NewRequest(http.MethodGet, "/balance", http.NoBody))
			if resp.status != tt.wantStatus || resp.code != tt.wantCode {
				t.Fatalf("余额响应不对: %s", resp.raw)
			}
			if tt.wantCode == 0 && !strings.Contains(string(resp.data), `"balance":12.5`) {
				t.Fatalf("成功响应缺余额: %s", resp.raw)
			}
		})
	}
}

func itoa(v uint64) string {
	if v == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}

type handlerPendingMemory struct {
	mu     sync.Mutex
	values map[string]string
}

func (s *handlerPendingMemory) Save(_ context.Context, id, value string, _ time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.values[id] = value
	return nil
}
func (s *handlerPendingMemory) Load(_ context.Context, id string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.values[id], nil
}
func (s *handlerPendingMemory) Take(_ context.Context, id string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.values[id]
	delete(s.values, id)
	return v, nil
}

func callbackThenComplete(t *testing.T, engine *gin.Engine, req *http.Request) hualongHandlerResp {
	t.Helper()
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)
	var cookie *http.Cookie
	for _, c := range w.Result().Cookies() {
		if c.Name == "__Host-hualong_selection" {
			cookie = c
		}
	}
	if cookie == nil || !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteStrictMode || cookie.MaxAge > 300 {
		t.Fatalf("回调必须设置短期安全 selection Cookie: %s", w.Body.String())
	}
	if strings.Contains(w.Body.String(), "satellite-token") || strings.Contains(w.Body.String(), "fresh-user-key") || strings.Contains(w.Body.String(), `"token":`) {
		t.Fatal("确认前不得返回任何凭据")
	}
	readReq := httptest.NewRequest(http.MethodGet, "/selection", http.NoBody)
	readReq.AddCookie(cookie)
	readResp := serveHualongHandler(t, engine, readReq)
	if readResp.status != http.StatusOK || !strings.Contains(readResp.raw, `"masked_key":"***1234"`) {
		t.Fatalf("GET 应返回可选Key并且不消费会话: %s", readResp.raw)
	}
	complete := httptest.NewRequest(http.MethodPost, "/complete", strings.NewReader(`{"api_key_id":9}`))
	complete.Header.Set("Content-Type", "application/json")
	complete.AddCookie(cookie)
	return serveHualongHandler(t, engine, complete)
}

func TestHualongSelectionEndpointsRejectMissingCookieAndInvalidChoices(t *testing.T) {
	gin.SetMode(gin.TestMode)
	env := newHualongHandlerEnv(t)
	r := gin.New()
	r.GET("/selection", env.handler.HualongSelection)
	r.POST("/complete", env.handler.HualongSelectionComplete)
	for _, tc := range []struct {
		method, path, body string
		status, code       int
	}{
		{http.MethodGet, "/selection", "", http.StatusGone, 53012},
		{http.MethodPost, "/complete", `{"api_key_id":9}`, http.StatusGone, 53012},
		{http.MethodPost, "/complete", `{}`, http.StatusBadRequest, 10001},
		{http.MethodPost, "/complete", `{"api_key_id":9,"group_id":2}`, http.StatusBadRequest, 10001},
		{http.MethodPost, "/complete", `{"api_key_id":-1}`, http.StatusBadRequest, 10001},
		{http.MethodPost, "/complete", `{"api_key_id":9,"link_user_id":1}`, http.StatusBadRequest, 10001},
	} {
		t.Run(tc.method+tc.path+tc.body, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			out := serveHualongHandler(t, r, req)
			if out.status != tc.status || out.code != tc.code {
				t.Fatalf("%s", out.raw)
			}
		})
	}
}
