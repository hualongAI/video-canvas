package service_test

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"video-canvas/internal/config"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/service"
)

// 未登记模型的用途只能来自请求方，命名族守卫把与用途矛盾的 ID 挡在动态目录之外，
// 但不改变完全陌生名称的保守行为。
func TestUserGatewayDynamicCatalogRejectsModelFamilyOfAnotherKind(t *testing.T) {
	for _, tt := range []struct {
		name     string
		kind     string
		protocol string
		version  string
		ids      []string
		keep     string
	}{
		{
			name: "视频目录排除图片命名族", kind: modelcfg.KindVideo, protocol: "new-api-video", version: "3.0.0",
			ids:  []string{"gpt-image-2", "grok-imagine-image-2.0", "seedream-5.5", "gemini-3-pro-image", "midjourney-v8.2", "kling-v3"},
			keep: "kling-v3",
		},
		{
			name: "图片目录排除文本命名族", kind: modelcfg.KindImage, protocol: "openai-image", version: "1.4.2",
			ids:  []string{"gpt-6-astra", "grok-4.7", "claude-sonnet-5", "deepseek-v4", "gemini-2.5-flash", "mystery-image-model"},
			keep: "mystery-image-model",
		},
		{
			name: "图片目录排除视频命名族", kind: modelcfg.KindImage, protocol: "openai-image", version: "1.4.2",
			ids:  []string{"grok-imagine-video-1.5", "seedance-2.5-lite", "muse-video", "sora-2", "gpt-image-2"},
			keep: "gpt-image-2",
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			ctx := context.Background()
			registry, repo, _ := aicNewSvc()
			aicSeedChannel(t, registry, repo, "hualong-gateway", true)
			userGatewaySeedProtocolVersion(t, repo, tt.protocol, tt.version, tt.kind)
			quoted := make([]string, 0, len(tt.ids))
			for _, id := range tt.ids {
				quoted = append(quoted, `{"id":"`+id+`"}`)
			}
			calls := make(chan userModelsCall, 1)
			server := userModelsServer(t, http.StatusOK, `{"data":[`+strings.Join(quoted, ",")+`]}`, calls)
			gateway := service.NewUserGatewayService(&config.Gateway{
				BaseURL: server.URL, UserKeyEnabled: true,
			}, userModelsSecrets{"user-gwkey:7": "user-secret"}, nil)

			models, err := gateway.ListModelsForUser(ctx, 7, tt.kind, registry)
			if err != nil {
				t.Fatal(err)
			}
			if len(models) != 1 || models[0].Label != tt.keep || models[0].Kind != tt.kind {
				t.Fatalf("只应保留用途一致或完全陌生的模型：got=%+v want=%s", models, tt.keep)
			}
			<-calls
		})
	}
}

// 直接提交动态标识同样不能把已知命名族解释成另一种用途。
func TestAIConfigDynamicSnapshotRejectsModelFamilyOfAnotherKind(t *testing.T) {
	ctx := context.Background()
	registry, repo, _ := aicNewSvc()
	aicSeedChannel(t, registry, repo, "hualong-gateway", true)
	userGatewaySeedProtocolVersion(t, repo, "openai-image", "1.4.2", modelcfg.KindImage)
	userGatewaySeedProtocolVersion(t, repo, "new-api-video", "3.0.0", modelcfg.KindVideo)
	userGatewaySeedProtocolVersion(t, repo, "openai", "1.2.1", modelcfg.KindText)

	for _, tt := range []struct{ kind, upstream string }{
		{modelcfg.KindVideo, "gpt-image-2"},
		{modelcfg.KindImage, "gpt-6-astra"},
		{modelcfg.KindImage, "seedance-2.5-lite"},
		{modelcfg.KindVideo, "grok-imagine-image"},
	} {
		if _, err := registry.DynamicSnapshot(ctx, tt.kind, tt.upstream); !errors.Is(err, provider.ErrModelUnavailable) {
			t.Fatalf("%s 不得被解释为 %s：%v", tt.upstream, tt.kind, err)
		}
	}
	// 用途一致的未登记媒体模型、以及 Agent 复用文本模型的行为保持不变
	video, err := registry.DynamicSnapshot(ctx, modelcfg.KindVideo, "seedance-2.5-lite")
	if err != nil || video.Model.Kind != modelcfg.KindVideo {
		t.Fatalf("视频命名族仍应可按视频用途接入：err=%v", err)
	}
	image, err := registry.DynamicSnapshot(ctx, modelcfg.KindImage, "gpt-image-2")
	if err != nil || image.Model.Kind != modelcfg.KindImage {
		t.Fatalf("图片命名族仍应可按图片用途接入：err=%v", err)
	}
	if _, err := registry.DynamicSnapshot(ctx, modelcfg.KindAgent, "gpt-6-astra"); err != nil {
		t.Fatalf("Agent 继续复用文本模型：%v", err)
	}
}
