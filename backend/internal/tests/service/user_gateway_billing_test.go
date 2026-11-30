package service_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"video-canvas/internal/config"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
	"video-canvas/internal/service"
)

type billingTestSecrets struct{}

func (billingTestSecrets) Get(context.Context, string) (string, error) {
	return "shared-channel-key", nil
}

type gatewayTestSecrets map[string]string

func (s gatewayTestSecrets) Get(_ context.Context, name string) (string, error) {
	if key := s[name]; key != "" {
		return key, nil
	}
	return "", errors.New("secret missing")
}

type gatewayTestSetter struct {
	names  []string
	values []string
	err    error
}

func (s *gatewayTestSetter) SetSecret(_ context.Context, name, value string, _ uint64) error {
	if s.err != nil {
		return s.err
	}
	s.names = append(s.names, name)
	s.values = append(s.values, value)
	return nil
}

func TestUserKeyModeRejectsRequestsWithoutUserIdentity(t *testing.T) {
	gateway := service.NewUserGatewayService(&config.Gateway{UserKeyEnabled: true}, billingTestSecrets{}, nil)
	resolve := service.OutboundKeyResolver(gateway, billingTestSecrets{})
	key, err := resolve(context.Background(), &provider.Snapshot{}, 0)
	if err == nil || key != "" {
		t.Fatalf("缺少用户身份时不能使用公共渠道密钥: key=%q err=%v", key, err)
	}
}

func TestHualongLoginRequiresConfiguredRedirect(t *testing.T) {
	gateway := service.NewUserGatewayService(&config.Gateway{
		BaseURL: "https://api.example.test", AuthClientID: "client", AuthClientSecret: "secret",
	}, billingTestSecrets{}, nil)
	if gateway.Enabled() {
		t.Fatal("没有配置回调地址时不应启用华龙登录")
	}
}

func TestUserGatewayExchangeAcceptsOAuthUserWithoutEmail(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/satellite/token":
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"satellite-token","user":{"id":42,"email":"","username":"oauth-user","role":"admin"}}}`))
		case "/api/v1/satellite/key-options":
			if got := r.Header.Get("Authorization"); got != "Bearer satellite-token" {
				t.Fatalf("代开密钥的 Bearer token 不对: %q", got)
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"api_keys":[],"groups":[]}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	gateway := service.NewUserGatewayService(&config.Gateway{
		BaseURL: srv.URL, AuthClientID: "canvas", AuthClientSecret: "secret",
	}, billingTestSecrets{}, nil)

	identity, err := gateway.ExchangeOptions(context.Background(), "code")
	if err != nil {
		t.Fatal(err)
	}
	if identity.User.ID != 42 || identity.User.Email != "" || identity.User.Username != "oauth-user" || identity.User.Role != "admin" || identity.AccessToken == "" {
		t.Fatalf("OAuth 用户身份解析不对: %+v", identity)
	}
}

func TestUserGatewayReadsMessageThenMsg(t *testing.T) {
	tests := []struct {
		name string
		body string
		want string
	}{
		{name: "主站新字段优先", body: `{"code":9,"message":"主站错误","msg":"旧字段"}`, want: "主站错误"},
		{name: "兼容画布旧字段", body: `{"code":9,"msg":"兼容错误"}`, want: "兼容错误"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(tt.body))
			}))
			t.Cleanup(srv.Close)
			gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL}, gatewayTestSecrets{"user-gwkey:7": "user-key"}, nil)

			_, err := gateway.Balance(context.Background(), 7)
			if err == nil || !strings.Contains(err.Error(), "华龙网关请求失败") {
				t.Fatalf("错误应按 message || msg 解析: %v", err)
			}
		})
	}
}

func TestUserGatewayBalanceMapsUnauthorizedToReLoginError(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(status)
				_, _ = w.Write([]byte(`{"message":"API key disabled"}`))
			}))
			t.Cleanup(srv.Close)
			gateway := service.NewUserGatewayService(&config.Gateway{BaseURL: srv.URL}, gatewayTestSecrets{"user-gwkey:7": "revoked-key"}, nil)

			_, err := gateway.Balance(context.Background(), 7)
			if codeOf(err) != errcode.ErrUserGatewayKeyInvalid.Code || err == nil || err.Error() != errcode.ErrUserGatewayKeyInvalid.Error() {
				t.Fatalf("失效 key 应返回 53011: %v", err)
			}
		})
	}
}

func TestUserGatewayStoresKeyEveryProvision(t *testing.T) {
	setter := &gatewayTestSetter{}
	gateway := service.NewUserGatewayService(&config.Gateway{}, billingTestSecrets{}, setter)
	if err := gateway.StoreUserKey(context.Background(), 7, "first"); err != nil {
		t.Fatal(err)
	}
	if err := gateway.StoreUserKey(context.Background(), 7, "second"); err != nil {
		t.Fatal(err)
	}
	if len(setter.values) != 4 || setter.values[1] != "first" || setter.values[3] != "second" || setter.names[1] != service.UserGatewaySecretName(7) || setter.names[3] != service.UserGatewaySecretName(7) {
		t.Fatal("每次授权应保存不可变版本与当前 alias")
	}
	if setter.names[0] == setter.names[2] || setter.names[0] == setter.names[1] {
		t.Fatal("不可变版本应区别于alias及换Key后的版本")
	}

}

func TestHualongSiteURLDefaultsToDashboardAndHonorsOverride(t *testing.T) {
	base := service.NewUserGatewayService(&config.Gateway{BaseURL: "https://api.example.test/"}, billingTestSecrets{}, nil)
	if got := base.HualongSiteURL(); got != "https://api.example.test/dashboard" {
		t.Fatalf("未配置充值页时应指向主站控制台: %q", got)
	}
	over := service.NewUserGatewayService(&config.Gateway{BaseURL: "https://api.example.test", RechargeURL: "https://pay.example.test/topup/"}, billingTestSecrets{}, nil)
	if got := over.HualongSiteURL(); got != "https://pay.example.test/topup" {
		t.Fatalf("应优先使用配置的充值页: %q", got)
	}
}
