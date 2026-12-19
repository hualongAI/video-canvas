package aiconfigfake

import (
	"context"
	"sync"
	"time"

	"video-canvas/internal/model"
	"video-canvas/internal/provider"
	"video-canvas/internal/repository"
)

// CatalogSyncStore 是目录同步批次的内存仓储。
type CatalogSyncStore struct {
	mu      sync.Mutex
	Batches map[string]*model.AICatalogSyncBatch
}

// NewCatalogSyncStore 创建内存批次仓储。
func NewCatalogSyncStore() *CatalogSyncStore {
	return &CatalogSyncStore{Batches: map[string]*model.AICatalogSyncBatch{}}
}

// CreateBatch 保存批次副本。
func (s *CatalogSyncStore) CreateBatch(_ context.Context, batch *model.AICatalogSyncBatch) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := *batch
	cp.PayloadJSON = model.JSONText(append([]byte(nil), batch.PayloadJSON...))
	s.Batches[batch.Token] = &cp
	return nil
}

// GetBatch 返回批次副本，不存在返回 repository.ErrNotFound。
func (s *CatalogSyncStore) GetBatch(_ context.Context, token string) (*model.AICatalogSyncBatch, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	batch, ok := s.Batches[token]
	if !ok {
		return nil, repository.ErrNotFound
	}
	cp := *batch
	cp.PayloadJSON = model.JSONText(append([]byte(nil), batch.PayloadJSON...))
	return &cp, nil
}

// ClaimBatch 原子切换状态。
func (s *CatalogSyncStore) ClaimBatch(_ context.Context, token, from, to string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	batch, ok := s.Batches[token]
	if !ok || batch.Status != from {
		return false, nil
	}
	batch.Status = to
	return true, nil
}

// UpdateBatch 覆盖保存批次字段。
func (s *CatalogSyncStore) UpdateBatch(_ context.Context, batch *model.AICatalogSyncBatch) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.Batches[batch.Token]; !ok {
		return repository.ErrNotFound
	}
	cp := *batch
	cp.PayloadJSON = model.JSONText(append([]byte(nil), batch.PayloadJSON...))
	s.Batches[batch.Token] = &cp
	return nil
}

// SetExpiresAt 修改批次过期时间，测试过期分支用。
func (s *CatalogSyncStore) SetExpiresAt(token string, at time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if batch := s.Batches[token]; batch != nil {
		batch.ExpiresAt = at
	}
}

// VideoCatalogProvider 是目录拉取的替身。
type VideoCatalogProvider struct {
	Catalog *provider.VideoCatalog
	Err     error
	Calls   int
	Channel string
}

// FetchVideoCatalog 记录调用并返回预设目录。
func (p *VideoCatalogProvider) FetchVideoCatalog(_ context.Context, channelKey string) (*provider.VideoCatalog, error) {
	p.Calls++
	p.Channel = channelKey
	if p.Err != nil {
		return nil, p.Err
	}
	if p.Catalog == nil {
		return &provider.VideoCatalog{Object: "list", Models: []provider.VideoCatalogModel{}}, nil
	}
	cp := *p.Catalog
	cp.Models = append([]provider.VideoCatalogModel(nil), p.Catalog.Models...)
	return &cp, nil
}

// ImageCatalogProvider 是图片目录拉取的替身。
type ImageCatalogProvider struct {
	Catalog *provider.ImageCatalog
	Err     error
	Calls   int
	Channel string
}

// FetchImageCatalog 记录调用并返回预设图片目录。
func (p *ImageCatalogProvider) FetchImageCatalog(_ context.Context, channelKey string) (*provider.ImageCatalog, error) {
	p.Calls++
	p.Channel = channelKey
	if p.Err != nil {
		return nil, p.Err
	}
	if p.Catalog == nil {
		return &provider.ImageCatalog{Object: "list", Models: []provider.ImageCatalogModel{}}, nil
	}
	cp := *p.Catalog
	cp.Models = append([]provider.ImageCatalogModel(nil), p.Catalog.Models...)
	return &cp, nil
}
