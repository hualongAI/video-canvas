package plugin_test

// 华龙部署限定的回归测试：Options.AllowedHosts 非空时，渠道 base_url 的域名不在清单内的请求
// 在出网层被 netguard 拒绝（请求不会到达上游）；清单内的照常发出。
// 防止将来合并上游时把这道锁弄丢。

import (
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"video-canvas/internal/provider/netguard"
	"video-canvas/internal/provider/plugin"
)

func TestAllowedHostsBlocksForeignSubmit(t *testing.T) {
	var hits int
	var mu sync.Mutex
	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits++
		mu.Unlock()
		_, _ = w.Write([]byte(`{}`))
	}))
	defer gw.Close()

	exec := execWith(syncTextPlugin, func(o *plugin.Options) {
		o.Resolver = fakeDNS{"foreign.example": net.ParseIP("127.0.0.1")}
		o.IPAllowed = publicLoopback
		o.AllowedHosts = []string{"api.hualong-ai.com", "api.hualong.online"}
	})
	snap := textSnap("http://foreign.example:" + portOf(t, gw.URL), syncTextPlugin)
	_, err := submit(exec, snap)
	if err == nil || !netguard.IsGuardError(err) {
		t.Fatalf("域名不在白名单内应被 SSRF 防护拒绝，实际：%v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if hits != 0 {
		t.Fatalf("被拦截的请求不应到达上游，实际 %d 次", hits)
	}
}

func TestAllowedHostsAllowsListedChannel(t *testing.T) {
	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{}`))
	}))
	defer gw.Close()

	// 假上游监听在 127.0.0.1，把它放进白名单即代表"清单内的渠道"。
	exec := execWith(syncTextPlugin, func(o *plugin.Options) {
		o.IPAllowed = publicLoopback
		o.AllowedHosts = []string{"127.0.0.1"}
	})
	snap := textSnap(gw.URL, syncTextPlugin)
	res, err := submit(exec, snap)
	if err != nil {
		t.Fatalf("白名单内的渠道应能正常提交：%v", err)
	}
	if res == nil {
		t.Fatal("应返回提交结果")
	}
}
