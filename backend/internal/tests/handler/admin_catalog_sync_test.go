package handler_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
	"video-canvas/internal/repository"
	"video-canvas/internal/service"
	"video-canvas/internal/service/aiconfigfake"
)

func TestAdminCatalogSyncHTTPFlow(t *testing.T) {
	env := aicNewEnv(t)
	ctx := context.Background()
	if err := env.repo.CreateChannel(ctx, &model.AIChannel{
		Key: "main", Name: "主渠道", BaseURL: "https://gw.example.com", Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}
	store := aiconfigfake.NewCatalogSyncStore()
	vp := &aiconfigfake.VideoCatalogProvider{Catalog: &provider.VideoCatalog{
		Object: "list", Revision: 5,
		Models: []provider.VideoCatalogModel{{
			ID: "New Video", DisplayName: "新视频",
			Capabilities: provider.VideoCatalogCapabilities{
				Ops:    []string{"t2v"},
				Prompt: provider.VideoCatalogPrompt{MaxLength: 20000},
				Params: []provider.VideoCatalogParam{{
					Name: "duration", Type: "number", Label: "时长", Open: true,
					Min: intPtrHandler(2), Max: intPtrHandler(10), Step: intPtrHandler(1), Default: 5,
				}},
			},
		}},
	}}
	env.cfg.SetVideoCatalogProvider(vp)
	env.cfg.SetCatalogSyncStore(store)
	env.cfg.SetCatalogSyncTxRunner(&handlerCatalogSyncTxRunner{repo: env.repo, store: store})
	env.cfg.SetAuditWriter(env.repo)

	// 普通用户不能触发或确认同步
	aicWant(t, env.do(http.MethodPost, aicBase+"/models/catalog-sync/preview", map[string]any{"channel": "main"}, aicNormalUser),
		http.StatusForbidden, errcode.ErrForbidden.Code)
	aicWant(t, env.admin(http.MethodPost, aicBase+"/models/catalog-sync/preview", map[string]any{}),
		http.StatusBadRequest, errcode.ErrInvalidParams.Code)

	previewResp := env.admin(http.MethodPost, aicBase+"/models/catalog-sync/preview", map[string]any{"channel": "main"})
	aicWant(t, previewResp, http.StatusOK, 0)
	var preview struct {
		Token   string `json:"token"`
		Summary struct {
			Create int `json:"create"`
		} `json:"summary"`
		Models []struct {
			Action string          `json:"action"`
			Key    string          `json:"key"`
			Draft  json.RawMessage `json:"draft"`
		} `json:"models"`
	}
	if err := json.Unmarshal(previewResp.Data, &preview); err != nil {
		t.Fatal(err)
	}
	if preview.Token == "" || preview.Summary.Create != 1 || len(preview.Models) != 1 || len(preview.Models[0].Draft) == 0 {
		t.Fatalf("预览响应不对：%s", previewResp.Raw)
	}

	applyURL := aicBase + "/models/catalog-sync/apply"
	aicWant(t, env.admin(http.MethodPost, applyURL, map[string]any{"token": preview.Token, "confirm": false}),
		http.StatusBadRequest, errcode.ErrInvalidParams.Code)
	applyResp := env.admin(http.MethodPost, applyURL, map[string]any{"token": preview.Token, "confirm": true})
	aicWant(t, applyResp, http.StatusOK, 0)
	var applied struct {
		Applied int `json:"applied"`
		Created int `json:"created"`
	}
	if err := json.Unmarshal(applyResp.Data, &applied); err != nil {
		t.Fatal(err)
	}
	if applied.Applied != 1 || applied.Created != 1 {
		t.Fatalf("应用结果不对：%s", applyResp.Raw)
	}

	rollbackResp := env.admin(http.MethodPost, aicBase+"/models/catalog-sync/rollback", map[string]any{"token": preview.Token})
	aicWant(t, rollbackResp, http.StatusOK, 0)
	var rolled struct {
		Deleted int `json:"deleted"`
	}
	if err := json.Unmarshal(rollbackResp.Data, &rolled); err != nil {
		t.Fatal(err)
	}
	if rolled.Deleted != 1 {
		t.Fatalf("回滚结果不对：%s", rollbackResp.Raw)
	}
}

func TestAdminCatalogSyncImagePreviewHTTPFlow(t *testing.T) {
	env := aicNewEnv(t)
	ctx := context.Background()
	if err := env.repo.CreateChannel(ctx, &model.AIChannel{
		Key: "main", Name: "主渠道", BaseURL: "https://gw.example.com", Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}
	store := aiconfigfake.NewCatalogSyncStore()
	ip := &aiconfigfake.ImageCatalogProvider{Catalog: &provider.ImageCatalog{
		Object: "list", Revision: 2, ETag: `"image-etag"`,
		Models: []provider.ImageCatalogModel{{
			ID: "seedream-5.5", DisplayName: "Seedream 5.5",
			Capabilities: provider.ImageCatalogCapabilities{
				Ops: []string{"t2i", "i2i"}, Sizes: []string{"auto", "1:1"},
				Resolutions: []string{"1K", "1.5K", "2K"}, Qualities: []string{"auto"},
				MaxInputImages: 10, MaxOutputImages: 1,
			},
		}},
	}}
	env.cfg.SetImageCatalogProvider(ip)
	env.cfg.SetCatalogSyncStore(store)
	env.cfg.SetCatalogSyncTxRunner(&handlerCatalogSyncTxRunner{repo: env.repo, store: store})
	env.cfg.SetAuditWriter(env.repo)

	bad := env.admin(http.MethodPost, aicBase+"/models/catalog-sync/preview", map[string]any{"channel": "main", "kind": "audio"})
	aicWant(t, bad, http.StatusBadRequest, errcode.ErrInvalidParams.Code)

	resp := env.admin(http.MethodPost, aicBase+"/models/catalog-sync/preview", map[string]any{"channel": "main", "kind": "image"})
	aicWant(t, resp, http.StatusOK, 0)
	var preview struct {
		Kind    string `json:"kind"`
		Summary struct {
			Create int `json:"create"`
		} `json:"summary"`
	}
	if err := json.Unmarshal(resp.Data, &preview); err != nil {
		t.Fatal(err)
	}
	if preview.Kind != "image" || preview.Summary.Create != 1 || ip.Calls != 1 {
		t.Fatalf("图片目录预览响应不对：%s", resp.Raw)
	}
}

func intPtrHandler(v int) *int { return &v }

type handlerCatalogSyncTxRunner struct {
	repo  *aiconfigfake.MemRepo
	store *aiconfigfake.CatalogSyncStore
}

func (r *handlerCatalogSyncTxRunner) WithCatalogSyncTx(ctx context.Context, fn func(tx repository.AICatalogSyncTx) error) error {
	return fn(&handlerCatalogSyncTx{repo: r.repo, store: r.store})
}

type handlerCatalogSyncTx struct {
	repo  *aiconfigfake.MemRepo
	store *aiconfigfake.CatalogSyncStore
}

func (t *handlerCatalogSyncTx) LockBatch(ctx context.Context, token string) (*model.AICatalogSyncBatch, error) {
	return t.store.GetBatch(ctx, token)
}

func (t *handlerCatalogSyncTx) UpdateBatch(ctx context.Context, batch *model.AICatalogSyncBatch) error {
	return t.store.UpdateBatch(ctx, batch)
}

func (t *handlerCatalogSyncTx) LockChannel(ctx context.Context, key string) (*model.AIChannel, error) {
	return t.repo.GetChannel(ctx, key)
}

func (t *handlerCatalogSyncTx) LockModel(ctx context.Context, key string) (*model.AIModel, *model.AIConfigRevision, error) {
	ptr, err := t.repo.GetModelPointer(ctx, key)
	if err != nil {
		return nil, nil, err
	}
	if ptr.PublishedRevisionID == nil {
		return ptr, nil, nil
	}
	rev, err := t.repo.GetModelConfig(ctx, key)
	if err != nil {
		return ptr, nil, err
	}
	return ptr, rev, nil
}

func (t *handlerCatalogSyncTx) UpstreamTaken(context.Context, string, string, string, string) (bool, error) {
	return false, nil
}

func (t *handlerCatalogSyncTx) SaveModel(ctx context.Context, in repository.SaveModelInput) (*model.AIConfigRevision, error) {
	return t.repo.SaveModel(ctx, in)
}

func (t *handlerCatalogSyncTx) DeleteModel(ctx context.Context, key string) error {
	return t.repo.DeleteModel(ctx, key)
}

var _ service.AICatalogSyncTxRunner = (*handlerCatalogSyncTxRunner)(nil)
