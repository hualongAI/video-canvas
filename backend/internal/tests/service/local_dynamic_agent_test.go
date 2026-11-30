package service_test

import (
	"context"
	"testing"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/service"
)

func newLocalPromptOnlyDynamicAgentEnv(t *testing.T) (*service.LocalAgentService, *localAgentDynamicIdentityFake, *localAgentStreamerFake) {
	t.Helper()
	publicKey, err := service.UserGatewayDynamicModelKey(modelcfg.KindAgent, "new-agent-model")
	if err != nil {
		t.Fatal(err)
	}
	identity := &localAgentDynamicIdentityFake{
		localAgentIdentityFake: &localAgentIdentityFake{
			secretName: provider.UserGatewayVersionedSecretName(7, "sk-dynamic-agent-test"),
			valid:      true,
		},
		snapshot: &provider.Snapshot{
			Model: provider.ModelSnapshot{
				Key: publicKey, Kind: modelcfg.KindAgent, UpstreamModel: "new-agent-model",
				Pricing: modelcfg.Pricing{Billing: modelcfg.BillingPerCall, ExternalBilling: true},
			},
			Channel: provider.ChannelSnapshot{Key: "hualong-gateway", BaseURL: "https://gateway.example"},
		},
	}
	streamer := &localAgentStreamerFake{replies: []string{"本机文字回复"}}
	svc, err := service.NewLocalAgentService(service.LocalAgentDeps{
		Models:   &localAgentRegistryFake{snapshot: identity.snapshot, snapshotErr: provider.ErrModelUnavailable},
		Identity: identity, Streamer: streamer, Repo: newLocalRuntimeRepoFake(),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Close)
	return svc, identity, streamer
}

func TestLocalDynamicAgentPromptOnlyRejectsImagesBeforeCallingProvider(t *testing.T) {
	svc, identity, streamer := newLocalPromptOnlyDynamicAgentEnv(t)
	_, err := svc.Execute(context.Background(), 7, "dynamic-agent-images", &model.LocalAgentExecuteReq{
		Action: "agent.chat", ModelKey: identity.snapshot.Model.Key,
		Input: map[string]any{
			"message": "分析图片", "images": []any{"data:image/png;base64,aGVsbG8="},
		},
	})
	if localAgentBusinessCode(err) != errcode.ErrInvalidParams.Code {
		t.Fatalf("未知模型只开放纯提示词，图片请求应明确拒绝：%v", err)
	}
	if streamer.calls() != 0 {
		t.Fatalf("能力未声明的图片请求不能进入付费模型调用：%d", streamer.calls())
	}
}

func TestLocalDynamicMarketingPromptOnlyRejectsMediaBeforeCallingProvider(t *testing.T) {
	for _, step := range []string{"facts", "reverse"} {
		t.Run(step, func(t *testing.T) {
			svc, identity, streamer := newLocalPromptOnlyDynamicAgentEnv(t)
			_, err := svc.Execute(context.Background(), 7, "dynamic-marketing-"+step, &model.LocalAgentExecuteReq{
				Action: "marketing." + step, ModelKey: identity.snapshot.Model.Key,
				Input: map[string]any{
					"settings": map[string]any{"platform": "douyin", "language": "zh", "duration": 15},
					"images":   []any{"data:image/png;base64,aGVsbG8="},
					"frames":   []any{"data:image/png;base64,aGVsbG8="},
					"duration": 15,
				},
			})
			if localAgentBusinessCode(err) != errcode.ErrInvalidParams.Code || streamer.calls() != 0 {
				t.Fatalf("保守动态模型不能提交营销图片或视频帧：err=%v calls=%d", err, streamer.calls())
			}
		})
	}
}
