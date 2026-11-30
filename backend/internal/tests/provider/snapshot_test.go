package provider_test

import (
	"strings"
	"testing"
	"time"

	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
)

// 快照要带上模型的「上游响应超时」，Agent 桥按快照调用网关。
func TestNewSnapshot_CarriesIdleTimeout(t *testing.T) {
	cfg := &modelcfg.ModelConfig{
		Key: "m", Kind: modelcfg.KindAgent, IdleTimeout: modelcfg.Duration(2 * time.Minute),
		Channels: []modelcfg.ChannelRef{{Channel: "ch1", UpstreamModel: "up"}},
	}
	snap := provider.NewSnapshot(cfg, &provider.ChannelRuntime{}, 1)
	if snap.Model.IdleTimeout.D() != 2*time.Minute {
		t.Errorf("IdleTimeout=%v", snap.Model.IdleTimeout.D())
	}
}

func TestUserGatewayVersionedSecretName_StableAndHidesPlaintext(t *testing.T) {
	const userID = uint64(42)
	const key = "sk-live-sensitive-value"

	first := provider.UserGatewayVersionedSecretName(userID, key)
	second := provider.UserGatewayVersionedSecretName(userID, key)
	if first != second {
		t.Fatalf("同一个 Key 应得到稳定版本名：%q != %q", first, second)
	}
	if !strings.HasPrefix(first, "user-gwkey:42:") || len(first) != len("user-gwkey:42:")+16 {
		t.Fatalf("版本名格式不对：%q", first)
	}
	if strings.Contains(first, key) {
		t.Fatalf("版本名不能包含 Key 明文：%q", first)
	}
	if other := provider.UserGatewayVersionedSecretName(userID, key+"-changed"); other == first {
		t.Fatalf("不同 Key 必须得到不同版本名：%q", other)
	}
}
