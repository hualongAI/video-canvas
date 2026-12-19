package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
)

func TestCatalogSyncPreviewMinimalCatalogTrimsIDAndNeverEnables(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	env.provider.Catalog = &provider.VideoCatalog{
		Object: "list", Revision: 2,
		Models: []provider.VideoCatalogModel{{
			ID: "  Minimal Video  ", DisplayName: "",
			Capabilities: provider.VideoCatalogCapabilities{Ops: []string{"t2v"}},
		}},
	}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	if preview.Summary.Create != 1 || len(preview.Models) != 1 {
		t.Fatalf("缺字段目录应创建一个新模型：%+v", preview)
	}
	item := preview.Models[0]
	if item.UpstreamModel != "Minimal Video" || item.DisplayName != "Minimal Video" || len(item.Draft) == 0 {
		t.Fatalf("上游模型名应去除首尾空白：%+v", item)
	}
	var draft map[string]any
	if err := json.Unmarshal(item.Draft, &draft); err != nil {
		t.Fatal(err)
	}
	if draft["enabled"] != false || draft["kind"] != "video" || draft["deadline"] != "30m" {
		t.Fatalf("新建模型必须未启用：%v", draft)
	}
	caps := draft["capabilities"].(map[string]any)
	ops := caps["ops"].([]any)
	if len(ops) != 1 || ops[0] != "t2v" {
		t.Fatalf("显式声明的 ops 应保留：%v", caps)
	}
	prompt := caps["prompt"].(map[string]any)
	if prompt["max_length"] != float64(20000) {
		t.Fatalf("缺少 prompt 时应使用默认上限：%v", prompt)
	}
	ch := draft["channels"].([]any)[0].(map[string]any)
	if ch["upstream_model"] != "Minimal Video" {
		t.Fatalf("渠道应使用裁剪后的上游模型名：%v", ch)
	}
	apply, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
	if err != nil || apply.Created != 1 {
		t.Fatalf("应用新建模型失败：%+v %v", apply, err)
	}
	ptr, err := env.repo.GetModelPointer(ctx, apply.Models[0].Key)
	if err != nil || ptr.Enabled {
		t.Fatalf("新建模型必须保持未启用：%+v %v", ptr, err)
	}
}

func TestCatalogSyncApplyRejectsTamperedSnapshotAndMissingChannel(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	video := provider.VideoCatalogModel{
		ID: "Model A", DisplayName: "Model A",
		Capabilities: provider.VideoCatalogCapabilities{
			Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
			Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
		},
	}
	env.provider.Catalog = &provider.VideoCatalog{Object: "list", Revision: 6, Models: []provider.VideoCatalogModel{video}}

	t.Run("revision 不一致", func(t *testing.T) {
		preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
		if err != nil {
			t.Fatal(err)
		}
		env.store.Batches[preview.Token].CatalogRevision++
		_, err = env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
		var be *errcode.Error
		if !errors.As(err, &be) || be.Code != errcode.ErrInvalidParams.Code {
			t.Fatalf("revision 不一致应拒绝：%v", err)
		}
		batch, _ := env.store.GetBatch(ctx, preview.Token)
		if batch.Status != model.CatalogSyncStatusPreview {
			t.Fatalf("校验失败时不能消费 token：%s", batch.Status)
		}
	})

	t.Run("渠道不一致", func(t *testing.T) {
		preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
		if err != nil {
			t.Fatal(err)
		}
		env.store.Batches[preview.Token].ChannelKey = "other"
		_, err = env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
		var be *errcode.Error
		if !errors.As(err, &be) || be.Code != errcode.ErrInvalidParams.Code {
			t.Fatalf("渠道不一致应拒绝：%v", err)
		}
	})

	t.Run("渠道已删除", func(t *testing.T) {
		preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := env.repo.DeleteChannel(ctx, "main"); err != nil {
			t.Fatal(err)
		}
		_, err = env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
		var be *errcode.Error
		if !errors.As(err, &be) || be.Code != errcode.ErrChannelNotFound.Code {
			t.Fatalf("渠道删除后应拒绝应用：%v", err)
		}
		batch, _ := env.store.GetBatch(ctx, preview.Token)
		if batch.Status != model.CatalogSyncStatusPreview {
			t.Fatalf("校验失败时不能消费 token：%s", batch.Status)
		}
	})
}

func TestCatalogSyncRollbackSkipsEnabledCreatedModel(t *testing.T) {
	ctx := context.Background()
	env := newCatalogSyncEnv(t)
	env.provider.Catalog = &provider.VideoCatalog{
		Object: "list", Revision: 1,
		Models: []provider.VideoCatalogModel{{
			ID: "New Video", DisplayName: "新视频",
			Capabilities: provider.VideoCatalogCapabilities{
				Ops: []string{"t2v"}, Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{catalogDuration(2, 10, 5)},
			},
		}},
	}
	preview, err := env.cfg.PreviewCatalogSync(ctx, 1, "main")
	if err != nil {
		t.Fatal(err)
	}
	apply, err := env.cfg.ApplyCatalogSync(ctx, 1, preview.Token, true)
	if err != nil || apply.Created != 1 {
		t.Fatalf("应用失败：%+v %v", apply, err)
	}
	createdKey := apply.Models[0].Key
	if err := env.repo.SetModelEnabled(ctx, createdKey, true); err != nil {
		t.Fatal(err)
	}
	rollback, err := env.cfg.RollbackCatalogSync(ctx, 1, preview.Token)
	if err != nil {
		t.Fatal(err)
	}
	if rollback.Deleted != 0 || rollback.Skipped != 1 || len(rollback.Models) != 1 || rollback.Models[0].Issue == "" {
		t.Fatalf("已启用新模型回滚应跳过：%+v", rollback)
	}
	if _, err := env.repo.GetModelPointer(ctx, createdKey); err != nil {
		t.Fatalf("已启用模型不能被回滚删除：%v", err)
	}
}
