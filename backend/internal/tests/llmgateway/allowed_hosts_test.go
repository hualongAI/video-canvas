package llmgateway_test

// 华龙部署限定的回归测试：Options.AllowedHosts 非空时，渠道域名不在清单内的请求在校验阶段就被拒，
// 错误满足 netguard.IsGuardError；在清单内的照常发出。防止将来合并上游时把这道锁弄丢。

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"video-canvas/internal/llmgateway"
	"video-canvas/internal/provider/netguard"
)

func TestAllowedHostsBlocksForeignChannel(t *testing.T) {
	g := gateway(func(o *llmgateway.Options) {
		o.AllowedHosts = []string{"api.hualong-ai.com", "api.hualong.online"}
	})
	tg := target(newUpstream(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		t.Fatal("请求不应到达上游")
	}))
	_, err := g.Stream(ctxTimeout(t, 2*time.Second), tg, llmgateway.Request{Messages: []llmgateway.Message{userMsg("x")}}, func(llmgateway.Event) {})
	if err == nil {
		t.Fatal("域名不在白名单内时应报错")
	}
	if !netguard.IsGuardError(err) {
		t.Fatalf("应是 SSRF 防护类错误，实际：%v", err)
	}
	if !strings.Contains(err.Error(), "白名单") {
		t.Fatalf("报错应提到白名单，实际：%v", err)
	}
}

func TestAllowedHostsAllowsListedHost(t *testing.T) {
	// 假上游监听在 127.0.0.1，把它放进白名单即代表"清单内的渠道"。
	g := gateway(func(o *llmgateway.Options) {
		o.AllowedHosts = []string{"127.0.0.1"}
	})
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: " + chunk(`{"role":"assistant"}`, "") + "\n\n"))
		_, _ = w.Write([]byte("data: " + chunk("", "stop") + "\n\n"))
		_, _ = w.Write([]byte("data: [DONE]\n\n"))
	})
	res, err := g.Stream(ctxTimeout(t, 5*time.Second), target(u), llmgateway.Request{Messages: []llmgateway.Message{userMsg("x")}}, func(llmgateway.Event) {})
	if err != nil {
		t.Fatalf("白名单内的渠道应能正常请求：%v", err)
	}
	if res == nil {
		t.Fatal("应返回结果")
	}
}
