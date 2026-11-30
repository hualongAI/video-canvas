package service_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/service/aiconfigfake"

	"video-canvas/internal/config"
	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/service"
)

func TestSatelliteExchangeDefersProvisionUntilChoice(t *testing.T) {
	provisions := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/satellite/token":
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"test-satellite-token","expires_in":300,"user":{"id":42,"username":"owner","role":"admin"}}}`))
		case "/api/v1/satellite/key-options":
			if r.Method != http.MethodGet || r.Header.Get("Authorization") != "Bearer test-satellite-token" {
				t.Error("key-options 必须 GET 并带卫星 Bearer")
			}
			if r.URL.Query().Get("usage") != "video" {
				t.Errorf("旧调用应携带 video scope: %s", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"api_keys":[{"id":9,"name":"已有","masked_key":"sk-***1234","group_id":2,"group_name":"可用组"}],"groups":[{"id":2,"name":"可用组"}]}}`))
		case "/api/v1/satellite/provision-key":
			provisions++
			var choice map[string]any
			_ = json.NewDecoder(r.Body).Decode(&choice)
			if len(choice) != 2 || choice["api_key_id"] != float64(9) || choice["usage"] != "video" {
				t.Errorf("只能透传选中 ID: %v", choice)
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"key":"test-selected-key"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL, AuthClientID: "canvas", AuthClientSecret: "test-secret"}, nil, nil)
	authorization, err := gateway.ExchangeOptions(context.Background(), "test-code")
	if err != nil {
		t.Fatal(err)
	}
	if provisions != 0 || authorization.User.ID != 42 || len(authorization.Options.APIKeys) != 1 {
		t.Fatal("确认前不得开 Key 或登录")
	}
	id := int64(9)
	key, err := gateway.ProvisionKey(context.Background(), authorization.AccessToken, model.HualongKeyChoice{APIKeyID: &id})
	if err != nil || key != "test-selected-key" || provisions != 1 {
		t.Fatalf("确认后应开通所选 Key: %v", err)
	}
}

func TestProvisionKeyForUsageParsesCredentialIDAsExactInt64(t *testing.T) {
	const wantID int64 = 9007199254740993
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/api/v1/satellite/provision-key" {
			http.NotFound(w, r)
			return
		}
		var body struct {
			APIKeyID int64  `json:"api_key_id"`
			Usage    string `json:"usage"`
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || body.APIKeyID != 9 || body.Usage != "image" {
			t.Errorf("provision 请求缺少用途或选择: %+v", body)
		}
		_, _ = w.Write([]byte(`{"code":0,"data":{"key":"selected-key","credential":{"id":9007199254740993,"name":"图片 Key","masked_key":"sk-****mage","group_ids":[25],"group_names":["生图"],"usages":["image"]}}}`))
	}))
	defer srv.Close()
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL}, nil, nil)
	keyID := int64(9)
	got, err := gateway.ProvisionKeyForUsage(context.Background(), "token",
		model.HualongKeyChoice{APIKeyID: &keyID}, model.HualongUsageImage)
	if err != nil {
		t.Fatal(err)
	}
	if got.Credential.ID != strconv.FormatInt(wantID, 10) {
		t.Fatalf("credential.id 必须按 int64 精确转换: %+v", got.Credential)
	}
}

func TestProvisionKeyForUsageRejectsQuotedCredentialID(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":0,"data":{"key":"selected-key","credential":{"id":"9"}}}`))
	}))
	defer srv.Close()
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL}, nil, nil)
	keyID := int64(9)
	_, err := gateway.ProvisionKeyForUsage(context.Background(), "token",
		model.HualongKeyChoice{APIKeyID: &keyID}, model.HualongUsageImage)
	if err == nil {
		t.Fatal("credential.id 不是 JSON 整数时应拒绝")
	}
}

func TestExchangeIdentityRejectsMismatchedTokenScope(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"identity-token","scope":"video","user":{"id":42,"username":"owner"}}}`))
	}))
	defer srv.Close()
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL, AuthClientID: "canvas", AuthClientSecret: "secret"}, nil, nil)
	_, err := gateway.ExchangeIdentityForUsage(context.Background(), "code", model.HualongUsageImage)
	if err == nil || codeOf(err) != errcode.ErrHualongUsageInvalid.Code {
		t.Fatalf("token scope 必须与请求 usage 一致: %v", err)
	}
}

func TestUserGatewayRejectsUntrustedEnvelopesWithoutEchoingSecrets(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		status     int
		wantCode   int
	}{
		{"missing code", `{"data":{"api_keys":[],"groups":[]}}`, 200, 10000},
		{"missing data", `{"code":0}`, 200, 10000},
		{"null data", `{"code":0,"data":null}`, 200, 10000},
		{"malformed", `{"code":`, 200, 10000},
		{"application error", `{"code":1,"message":"test-do-not-echo-private","msg":"test-do-not-echo-private"}`, 200, 10000},
		{"http error", `{"key":"test-do-not-echo-private"}`, 500, 10000},
		{"unauthorized", `{"key":"test-do-not-echo-private"}`, 401, 53012},
		{"forbidden", `{"key":"test-do-not-echo-private"}`, 403, 53012},
		{"occupied key", `{"code":409,"reason":"key_unavailable","message":"test-do-not-echo-private"}`, 409, 53013},
		{"unknown conflict", `{"code":409,"reason":"unknown","message":"test-do-not-echo-private"}`, 409, 10000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL}, nil, nil)
			_, err := gateway.KeyOptions(context.Background(), "test-token")
			if codeOf(err) != tc.wantCode || strings.Contains(err.Error(), "test-do-not-echo-private") {
				t.Fatalf("必须拒绝无效信封且不得回显正文: %v", err)
			}
		})
	}
}

func TestCurrentUserKeyRefreshesAcrossServiceInstances(t *testing.T) {
	repo := aiconfigfake.NewMemRepo()
	a := service.NewAIConfigService(repo, repo, repo, "test-master")
	b := service.NewAIConfigService(repo, repo, repo, "test-master")
	if err := a.SetSecret(context.Background(), service.UserGatewaySecretName(7), "test-old-key", 7); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Get(context.Background(), service.UserGatewaySecretName(7)); err != nil {
		t.Fatal(err)
	}
	if err := b.SetSecret(context.Background(), service.UserGatewaySecretName(7), "test-new-key", 7); err != nil {
		t.Fatal(err)
	}
	if got, err := a.Get(context.Background(), service.UserGatewaySecretName(7)); err != nil || got != "test-new-key" {
		t.Fatal("切换Key后其他实例的新请求不能继续使用旧Key缓存")
	}
}

func TestGatewayAuthorizationNeverWritesSecretsToAnyLog(t *testing.T) {
	dir := t.TempDir()
	if err := logger.Init(config.Log{Level: "debug", Format: "json", Filename: filepath.Join(dir, "app.log"), MaxSize: 10, Payload: config.LogPayload{Enabled: true, Filename: filepath.Join(dir, "payload.log"), MaxSize: 10}}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/satellite/token":
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"test-private-access-token","user":{"id":42,"username":"owner"}}}`))
		case "/api/v1/satellite/key-options":
			_, _ = w.Write([]byte(`{"code":0,"data":{"api_keys":[],"groups":[{"id":2,"name":"A"}]}}`))
		case "/api/v1/satellite/provision-key":
			_, _ = w.Write([]byte(`{"code":0,"data":{"key":"test-private-selected-key"}}`))
		default:
			t.Error("未知授权接口")
		}
	}))
	defer srv.Close()
	gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL, AuthClientID: "canvas", AuthClientSecret: "test-private-client-secret"}, nil, nil)
	auth, err := gateway.ExchangeOptions(context.Background(), "test-private-code")
	if err != nil {
		t.Fatal(err)
	}
	group := int64(2)
	if _, err = gateway.ProvisionKey(context.Background(), auth.AccessToken, model.HualongKeyChoice{GroupID: &group}); err != nil {
		t.Fatal(err)
	}
	logger.Close()
	for _, file := range []string{"app.log", "payload.log"} {
		raw, err := os.ReadFile(filepath.Join(dir, file))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
		for _, secret := range []string{"test-private-client-secret", "test-private-access-token", "test-private-selected-key", "test-private-code"} {
			if bytes.Contains(raw, []byte(secret)) {
				t.Fatalf("%s 泄露授权凭据", file)
			}
		}
	}
}
