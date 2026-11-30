package handler_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	. "video-canvas/internal/handler"
	"video-canvas/internal/middleware"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/utils"
	"video-canvas/internal/provider"
)

type aiUserModelsFake struct {
	models       []provider.ModelInfo
	err          error
	userID       uint64
	kind         string
	credentialID string
	registry     provider.Registry
}

func (f *aiUserModelsFake) ListModelsForUser(_ context.Context, userID uint64, kind string, registry provider.Registry, credentialID ...string) ([]provider.ModelInfo, error) {
	f.userID = userID
	f.kind = kind
	f.registry = registry
	if len(credentialID) > 0 {
		f.credentialID = credentialID[0]
	}
	return f.models, f.err
}

func TestAIModelHandler_ListPassesExplicitCredentialID(t *testing.T) {
	registry := &aiRegistryFake{}
	userModels := &aiUserModelsFake{models: []provider.ModelInfo{{Key: "gpt-image-2", Kind: "image"}}}
	engine := aiModelUserEngine(t, userModels, registry)

	w := aiModelDo(t, engine, "/api/v1/models?kind=image&credential_id=hcred-image")
	if w.Code != http.StatusOK {
		t.Fatalf("HTTP %d：%s", w.Code, w.Body.String())
	}
	if userModels.userID != aicNormalUser || userModels.kind != "image" || userModels.credentialID != "hcred-image" {
		t.Fatalf("handler 必须把当前用户、用途和显式凭据一起传给 service: %+v", userModels)
	}
}

type aiRegistryFake struct {
	models []provider.ModelInfo
}

func (r *aiRegistryFake) ListModels(context.Context, string) ([]provider.ModelInfo, error) {
	return r.models, nil
}

func (r *aiRegistryFake) Snapshot(context.Context, string) (*provider.Snapshot, error) {
	return nil, provider.ErrModelUnavailable
}

func aiModelUserEngine(t *testing.T, userModels *aiUserModelsFake, registry provider.Registry) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.GET("/api/v1/models", middleware.JWTAuth(aicJWTSecret), NewAIModelHandler(registry, userModels).List)
	return engine
}

func aiModelDo(t *testing.T, engine *gin.Engine, path string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	token, _, err := utils.GenerateToken(aicNormalUser, "normal", 0, aicJWTSecret, "test", 1)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)
	return w
}

func TestAIModelHandler_ListUsesCurrentUserKeyCatalog(t *testing.T) {
	registry := &aiRegistryFake{}
	userModels := &aiUserModelsFake{models: []provider.ModelInfo{{Key: "gpt-image-2", Kind: "image", Label: "GPT Image 2"}}}
	engine := aiModelUserEngine(t, userModels, registry)

	w := aiModelDo(t, engine, "/api/v1/models?kind=image")
	if w.Code != http.StatusOK {
		t.Fatalf("HTTP %d：%s", w.Code, w.Body.String())
	}
	var body struct {
		Data []provider.ModelInfo `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	got := body.Data
	if len(got) != 1 || got[0].Key != "gpt-image-2" {
		t.Fatalf("模型目录不对：%+v body=%s", got, w.Body.String())
	}
	if userModels.userID != aicNormalUser || userModels.kind != "image" || userModels.registry != registry {
		t.Fatalf("handler 未按当前用户与 kind 调用用户目录：%+v", userModels)
	}
}

func TestAIModelHandler_ListPropagatesUserKeyError(t *testing.T) {
	registry := &aiRegistryFake{}
	userModels := &aiUserModelsFake{err: errcode.ErrUserGatewayKeyInvalid}
	engine := aiModelUserEngine(t, userModels, registry)

	w := aiModelDo(t, engine, "/api/v1/models")
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("HTTP %d：%s", w.Code, w.Body.String())
	}
	var body struct {
		Code int `json:"code"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Code != errcode.ErrUserGatewayKeyInvalid.Code {
		t.Fatalf("错误码不对：%+v", body)
	}
}
