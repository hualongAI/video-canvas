package service_test

// 华龙部署限定的回归测试：RestrictHosts 设置白名单后，新建 / 更新渠道的 base_url 域名必须在清单内。
// 防止将来合并上游时把这道锁弄丢。

import (
	"context"
	"strings"
	"testing"

	. "video-canvas/internal/service"
)

func TestChannelBaseURLHostRestriction(t *testing.T) {
	ctx := context.Background()

	t.Run("新建：白名单外的域名被拒", func(t *testing.T) {
		e := newAchEnv(t)
		e.svc.RestrictHosts([]string{"api.hualong-ai.com", "api.hualong.online"})
		in := createInput() // gw.example.com
		_, err := e.svc.Create(ctx, in)
		if err == nil || !strings.Contains(err.Error(), "域名只能是") {
			t.Fatalf("应因域名不在白名单被拒，实际：%v", err)
		}
	})

	t.Run("新建：白名单内的域名通过", func(t *testing.T) {
		e := newAchEnv(t)
		e.svc.RestrictHosts([]string{"api.hualong-ai.com", "api.hualong.online"})
		in := createInput()
		in.BaseURL = "https://api.hualong-ai.com"
		if _, err := e.svc.Create(ctx, in); err != nil {
			t.Fatalf("白名单内的域名应能创建：%v", err)
		}
	})

	t.Run("更新：改成白名单外的域名被拒", func(t *testing.T) {
		e := newAchEnv(t)
		if _, err := e.svc.Create(ctx, createInput()); err != nil {
			t.Fatal(err)
		}
		e.svc.RestrictHosts([]string{"api.hualong-ai.com"})
		foreign := "https://evil.example.com"
		if _, err := e.svc.Update(ctx, ChannelUpdateInput{Key: "main", BaseURL: &foreign, ActorID: 5}); err == nil || !strings.Contains(err.Error(), "域名只能是") {
			t.Fatalf("更新到白名单外的域名应被拒，实际：%v", err)
		}
	})
}
