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

func TestListVideoCatalog_PathAuthAndParse(t *testing.T) {
	var gotPath, gotAuth, gotBiz string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth, gotBiz = r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("X-Biz")
		_, _ = w.Write([]byte(`{"object":"list","revision":7,"etag":"abc","data":[{"id":"Seedance 2.5 Pro","display_name":"Seedance 2.5 Pro","enabled":true,"capabilities":{"ops":["t2v","i2v","edit"],"refs":{"image":{"on":true,"max":30,"max_mb":10},"video":{"on":true,"max":10,"max_mb":100},"audio":{"on":false}},"prompt":{"max_length":20000},"params":[{"name":"duration","type":"number","label":"时长","open":true,"min":4,"max":30,"step":1,"default":5,"unit":"秒"}]},"defaults":{"duration":5}}]} `))
	}))
	defer srv.Close()
	ch := provider.ChannelSnapshot{Key: "c1", BaseURL: srv.URL + "/v1/", Headers: map[string]string{"X-Biz": "canvas"}}
	catalog, err := pullExecutor(func() bool { return true }).ListVideoCatalog(context.Background(), ch, "sk-catalog")
	if err != nil {
		t.Fatal(err)
	}
	if gotPath != "/v1/video-models" || gotAuth != "Bearer sk-catalog" || gotBiz != "canvas" {
		t.Fatalf("请求不正确：path=%q auth=%q biz=%q", gotPath, gotAuth, gotBiz)
	}
	if catalog.Revision != 7 || len(catalog.Models) != 1 || catalog.Models[0].ID != "Seedance 2.5 Pro" {
		t.Fatalf("目录解析不正确：%+v", catalog)
	}
	caps := catalog.Models[0].Capabilities
	if len(caps.Ops) != 3 || len(caps.Params) != 1 || caps.Refs.Image.Max != 30 {
		t.Fatalf("能力解析不正确：%+v", caps)
	}
}

func TestListVideoCatalog_ErrorsAreSanitized(t *testing.T) {
	cases := []struct {
		name    string
		status  int
		body    string
		reason  provider.PullReason
		message string
	}{
		{"未授权", http.StatusUnauthorized, `{"error":"bad key"}`, provider.PullUnauthorized, "API Key"},
		{"服务端错误", http.StatusInternalServerError, `secret upstream body`, provider.PullStatus, "HTTP 500"},
		{"格式错误", http.StatusOK, `not-json`, provider.PullFormat, "目录"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			_, err := pullExecutor(func() bool { return true }).ListVideoCatalog(context.Background(),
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
