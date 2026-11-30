package handler_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/handler"
	"video-canvas/internal/middleware"
	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/utils"
	"video-canvas/internal/router"
)

type credentialHandlerManager struct {
	userID       uint64
	usage        string
	credentialID string
	deleteErr    error
	view         *model.HualongCredentialsView
}

func (m *credentialHandlerManager) List(_ context.Context, userID uint64) (*model.HualongCredentialsView, error) {
	m.userID = userID
	return m.view, nil
}

func (m *credentialHandlerManager) SetDefault(_ context.Context, userID uint64, usage, credentialID string) (*model.HualongCredentialsView, error) {
	m.userID, m.usage, m.credentialID = userID, usage, credentialID
	return m.view, nil
}

func (m *credentialHandlerManager) Delete(_ context.Context, userID uint64, credentialID string) (*model.HualongCredentialsView, error) {
	m.userID, m.credentialID = userID, credentialID
	if m.deleteErr != nil {
		return nil, m.deleteErr
	}
	return m.view, nil
}

func newCredentialHandlerEngine(t *testing.T, manager *credentialHandlerManager) (*gin.Engine, string) {
	t.Helper()
	const secret = "credential-handler-secret"
	userHandler := handler.NewUserHandler(nil)
	userHandler.SetHualongCredentials(manager)
	engine := router.New(gin.TestMode, secret, router.Handlers{
		Health: &handler.HealthHandler{},
		User:   userHandler,
		UserState: func(context.Context, uint64) (*middleware.UserState, error) {
			return &middleware.UserState{Role: model.RoleUser, Status: model.UserStatusActive, TokenVersion: 1}, nil
		},
	})
	token, _, err := utils.GenerateToken(7, "artist", 1, secret, "test", 1)
	if err != nil {
		t.Fatal(err)
	}
	return engine, token
}

func credentialRequest(t *testing.T, engine *gin.Engine, token, method, path, body string) handlerResponse {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)
	var parsed struct {
		Code int             `json:"code"`
		Msg  string          `json:"msg"`
		Data json.RawMessage `json:"data"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &parsed)
	return handlerResponse{Status: w.Code, Code: parsed.Code, Msg: parsed.Msg, Data: parsed.Data, Raw: w.Body.String()}
}

func TestHualongCredentialRoutesExposeFrozenSnakeCaseContract(t *testing.T) {
	imageID, textID := "cred-image", "cred-text"
	manager := &credentialHandlerManager{view: &model.HualongCredentialsView{
		Credentials: []model.HualongCredentialView{{
			ID: imageID, Name: "图片", MaskedKey: "sk-****mage", GroupIDs: []int64{25}, GroupNames: []string{"生图"},
			Usages: []string{"image", "video"}, DefaultFor: []string{"image"},
		}},
		Defaults: map[string]*string{"image": &imageID, "video": nil, "text": nil},
	}}
	engine, token := newCredentialHandlerEngine(t, manager)

	get := credentialRequest(t, engine, token, http.MethodGet, "/api/v1/me/hualong/credentials", "")
	if get.Status != http.StatusOK || get.Code != 0 || manager.userID != 7 ||
		!strings.Contains(string(get.Data), `"masked_key":"sk-****mage"`) ||
		!strings.Contains(string(get.Data), `"video":null`) {
		t.Fatalf("GET 契约不符合冻结形状: %s", get.Raw)
	}

	put := credentialRequest(t, engine, token, http.MethodPut, "/api/v1/me/hualong/credentials/defaults",
		`{"usage":"text","credential_id":"`+textID+`"}`)
	if put.Status != http.StatusOK || put.Code != 0 || manager.userID != 7 || manager.usage != "text" || manager.credentialID != textID {
		t.Fatalf("PUT 默认值未进入 service: %s", put.Raw)
	}

	del := credentialRequest(t, engine, token, http.MethodDelete, "/api/v1/me/hualong/credentials/"+imageID, "")
	if del.Status != http.StatusOK || del.Code != 0 || manager.userID != 7 || manager.credentialID != imageID {
		t.Fatalf("DELETE 未按本人凭据执行: %s", del.Raw)
	}
}

func TestHualongCredentialRoutesValidateParamsAndMapBusinessErrors(t *testing.T) {
	manager := &credentialHandlerManager{view: &model.HualongCredentialsView{
		Credentials: []model.HualongCredentialView{}, Defaults: map[string]*string{"image": nil, "video": nil, "text": nil},
	}}
	engine, token := newCredentialHandlerEngine(t, manager)

	invalid := credentialRequest(t, engine, token, http.MethodPut, "/api/v1/me/hualong/credentials/defaults", `{"usage":"text"}`)
	if invalid.Status != http.StatusBadRequest || invalid.Code != errcode.ErrInvalidParams.Code {
		t.Fatalf("缺少 credential_id 应在 handler 返回 400: %s", invalid.Raw)
	}

	manager.deleteErr = errcode.ErrHualongCredentialNotFound
	missing := credentialRequest(t, engine, token, http.MethodDelete, "/api/v1/me/hualong/credentials/missing", "")
	if missing.Status != http.StatusNotFound || missing.Code != errcode.ErrHualongCredentialNotFound.Code {
		t.Fatalf("service 业务错误应保持状态与码: %s", missing.Raw)
	}

	manager.deleteErr = errors.New("database unavailable")
	failed := credentialRequest(t, engine, token, http.MethodDelete, "/api/v1/me/hualong/credentials/fail", "")
	if failed.Status != http.StatusInternalServerError || failed.Code != errcode.ErrInternal.Code {
		t.Fatalf("未知错误不能把内部信息透传: %s", failed.Raw)
	}
}

type handlerResponse struct {
	Status int
	Code   int
	Msg    string
	Data   json.RawMessage
	Raw    string
}
