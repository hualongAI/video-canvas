package plugin_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"video-canvas/internal/provider"
)

func TestListImageCatalog_PathAuthAndParse(t *testing.T) {
	var gotPath, gotAuth, gotBiz string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth, gotBiz = r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("X-Biz")
		_, _ = w.Write([]byte(`{"object":"list","revision":0,"etag":"e1","data":[{"id":"seedream-5.5","display_name":"Seedream 5.5","enabled":true,"billing":{"pricing_mode":"fixed","count_unit":"image","resolution_sku":true,"default_resolution":"1K"},"capabilities":{"ops":["t2i","i2i"],"sizes":["auto","1:1"],"resolutions":["1K","1.5K"],"qualities":["auto"],"max_input_images":10,"max_output_images":1,"supports_mask":false,"supports_background":false,"supports_custom_size":false},"defaults":{"resolution":"1K"}}]}`))
	}))
	defer srv.Close()
	ch := provider.ChannelSnapshot{Key: "c1", BaseURL: srv.URL + "/v1/", Headers: map[string]string{"X-Biz": "canvas"}}
	catalog, err := pullExecutor(func() bool { return true }).ListImageCatalog(context.Background(), ch, "sk-catalog")
	if err != nil {
		t.Fatal(err)
	}
	if gotPath != "/v1/image-models" || gotAuth != "Bearer sk-catalog" || gotBiz != "canvas" {
		t.Fatalf("请求不正确：path=%q auth=%q biz=%q", gotPath, gotAuth, gotBiz)
	}
	if len(catalog.Models) != 1 || catalog.Models[0].ID != "seedream-5.5" ||
		catalog.Models[0].Billing.CountUnit != "image" ||
		len(catalog.Models[0].Capabilities.Resolutions) != 2 ||
		catalog.Models[0].Capabilities.MaxInputImages != 10 {
		t.Fatalf("目录解析不正确：%+v", catalog)
	}
}

func TestListImageCatalog_BasePathDoesNotDuplicateV1(t *testing.T) {
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		_, _ = w.Write([]byte(`{"object":"list","data":[]}`))
	}))
	defer srv.Close()
	_, err := pullExecutor(func() bool { return true }).ListImageCatalog(context.Background(),
		provider.ChannelSnapshot{Key: "c1", BaseURL: srv.URL + "/v1"}, "sk-catalog")
	if err != nil {
		t.Fatal(err)
	}
	if gotPath != "/v1/image-models" {
		t.Fatalf("路径应只补 /image-models：%q", gotPath)
	}
}

func TestListImageCatalog_ErrorsAreSanitized(t *testing.T) {
	cases := []struct {
		name    string
		status  int
		body    string
		reason  provider.PullReason
		message string
	}{
		{"未授权", http.StatusUnauthorized, `{"error":"bad key"}`, provider.PullUnauthorized, "API Key"},
		{"服务端错误", http.StatusInternalServerError, `secret upstream body`, provider.PullStatus, "HTTP 500"},
		{"格式错误", http.StatusOK, `not-json`, provider.PullFormat, "图片模型目录"},
		{"缺少 data", http.StatusOK, `{"object":"list"}`, provider.PullFormat, "data"},
		{"未知能力字段", http.StatusOK, `{"object":"list","data":[{"id":"x","capabilities":{"future_flag":true}}]}`, provider.PullFormat, "图片模型目录"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			_, err := pullExecutor(func() bool { return true }).ListImageCatalog(context.Background(),
				provider.ChannelSnapshot{Key: "c1", BaseURL: srv.URL}, "sk-secret")
			var pe *provider.PullError
			if !errors.As(err, &pe) || pe.Reason != tc.reason {
				t.Fatalf("错误分类不对：%v", err)
			}
			if !strings.Contains(pe.Message, tc.message) {
				t.Fatalf("错误信息应包含 %q：%s", tc.message, pe.Message)
			}
			if strings.Contains(pe.Message, "sk-secret") || strings.Contains(pe.Message, "secret upstream") {
				t.Fatalf("错误信息不能泄露 Key 或上游响应原文：%s", pe.Message)
			}
		})
	}
}

func TestListImageCatalog_TransportErrorRedactsBasePath(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	base := srv.URL + "/private-entry-token"
	srv.Close()
	_, err := pullExecutor(func() bool { return true }).ListImageCatalog(context.Background(),
		provider.ChannelSnapshot{Key: "c1", BaseURL: base}, "sk-secret")
	var pe *provider.PullError
	if !errors.As(err, &pe) || pe.Reason != provider.PullUnreachable {
		t.Fatalf("连接失败应归类为不可达：%v", err)
	}
	if strings.Contains(pe.Message, "private-entry-token") || strings.Contains(pe.Message, "sk-secret") {
		t.Fatalf("错误信息不能泄露 base_url 敏感路径或 Key：%s", pe.Message)
	}
}
