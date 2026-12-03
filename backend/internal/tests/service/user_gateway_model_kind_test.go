package service_test

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"video-canvas/internal/config"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/service"
)

func TestUserGatewayVideoCatalogExcludesRegisteredImageModels(t *testing.T) {
	for _, enabled := range []bool{true, false} {
		name := "图片模型启用"
		if !enabled {
			name = "图片模型停用"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			registry, repo, _ := aicNewSvc()
			aicSeedChannel(t, registry, repo, "hualong-gateway", true)
			userGatewaySeedProtocolModel(t, registry, repo,
				"image-only", "hualong-gateway", "openai-image", "1.4.0",
				modelcfg.KindImage, "gpt-image-2-5-flare-official")
			userGatewaySeedProtocolVersion(t, repo, "new-api-video", "2.1.0", modelcfg.KindVideo)
			if !enabled {
				if err := registry.SetModelEnabled(ctx, "image-only", false, 1); err != nil {
					t.Fatal(err)
				}
			}
			calls := make(chan userModelsCall, 1)
			server := userModelsServer(t, http.StatusOK,
				`{"data":[{"id":"gpt-image-2-5-flare-official"},{"id":"new-video-model"}]}`, calls)
			gateway := service.NewUserGatewayService(&config.Gateway{
				BaseURL: server.URL, UserKeyEnabled: true,
			}, userModelsSecrets{"user-gwkey:7": "user-secret"}, nil)

			models, err := gateway.ListModelsForUser(ctx, 7, modelcfg.KindVideo, registry)
			if err != nil {
				t.Fatal(err)
			}
			if len(models) != 1 || models[0].Label != "new-video-model" || models[0].Kind != modelcfg.KindVideo {
				t.Fatalf("已登记图片不得被动态目录改成视频，未知模型仍可发现：%+v", models)
			}
			<-calls
		})
	}
}

func TestAIConfigDynamicSnapshotRejectsRegisteredModelOfAnotherKind(t *testing.T) {
	ctx := context.Background()
	registry, repo, _ := aicNewSvc()
	aicSeedChannel(t, registry, repo, "hualong-gateway", true)
	userGatewaySeedProtocolModel(t, registry, repo,
		"image-only", "hualong-gateway", "openai-image", "1.4.0",
		modelcfg.KindImage, "gpt-image-2-5-flare-official")
	userGatewaySeedProtocolVersion(t, repo, "new-api-video", "2.1.0", modelcfg.KindVideo)

	if _, err := registry.DynamicSnapshot(ctx, modelcfg.KindVideo, "gpt-image-2-5-flare-official"); !errors.Is(err, provider.ErrModelUnavailable) {
		t.Fatalf("直接提交动态视频标识也不得绕过已登记的图片类型：%v", err)
	}
	snapshot, err := registry.DynamicSnapshot(ctx, modelcfg.KindImage, "gpt-image-2-5-flare-official")
	if err != nil || snapshot.Model.Key != "image-only" {
		t.Fatalf("正确用途仍应使用已登记模型：snapshot=%+v err=%v", snapshot, err)
	}
}
