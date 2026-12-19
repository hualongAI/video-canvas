package service

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"go.uber.org/zap"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/provider"
	"video-canvas/internal/repository"
)

const (
	catalogSyncTokenTTL      = 10 * time.Minute
	catalogSyncKindVideo     = "video"
	catalogSyncKindImage     = "image"
	catalogSyncNewPlugin     = "new-api-video"
	catalogSyncNewVersion    = "3.0.0"
	catalogSyncImagePlugin   = "openai-image"
	catalogSyncImageVersion  = "1.4.2"
	catalogSyncDefaultKind   = "video"
	catalogSyncDefaultPrompt = 20000
	catalogSyncMaxPrompt     = 1_000_000
	catalogSyncMaxRefCount   = 50
	catalogSyncMaxRefMB      = 500
)

// VideoCatalogProvider 读取渠道上游的视频模型目录（由 AIChannelService 实现）。
type VideoCatalogProvider interface {
	// FetchVideoCatalog 读取渠道上游 /v1/video-models；失败返回已脱敏的业务错误。
	FetchVideoCatalog(ctx context.Context, channelKey string) (*provider.VideoCatalog, error)
}

// ImageCatalogProvider 读取渠道上游的图片模型目录（由 AIChannelService 实现）。
type ImageCatalogProvider interface {
	// FetchImageCatalog 读取渠道上游 /v1/image-models；失败返回已脱敏的业务错误。
	FetchImageCatalog(ctx context.Context, channelKey string) (*provider.ImageCatalog, error)
}

// AICatalogSyncStore 持久化目录同步批次，保证确认 token 一次性且可回滚。
type AICatalogSyncStore interface {
	// GetBatch 按 token 查询批次，不存在返回 repository.ErrNotFound。
	GetBatch(ctx context.Context, token string) (*model.AICatalogSyncBatch, error)
	// CreateBatch 新增预览批次。
	CreateBatch(ctx context.Context, batch *model.AICatalogSyncBatch) error
	// ClaimBatch 原子切换批次状态；已被处理返回 false。
	ClaimBatch(ctx context.Context, token, from, to string) (bool, error)
	// UpdateBatch 保存批次最终状态与结果。
	UpdateBatch(ctx context.Context, batch *model.AICatalogSyncBatch) error
}

// AICatalogSyncTxRunner 在一个数据库事务里执行目录同步的批次状态切换与模型写入。
type AICatalogSyncTxRunner interface {
	// WithCatalogSyncTx 在同一个事务里执行 fn；fn 返回错误时批次状态与模型写入一起回滚。
	WithCatalogSyncTx(ctx context.Context, fn func(tx repository.AICatalogSyncTx) error) error
}

// CatalogSyncSummary 是预览里的动作计数。
type CatalogSyncSummary struct {
	Create    int `json:"create"`
	Update    int `json:"update"`
	Unchanged int `json:"unchanged"`
	Skipped   int `json:"skipped"`
}

// CatalogSyncModelSummary 是预览里现有/目标模型的简要能力摘要。
type CatalogSyncModelSummary struct {
	Label         string   `json:"label"`
	Enabled       bool     `json:"enabled"`
	Sort          int      `json:"sort"`
	Plugin        string   `json:"plugin,omitempty"`
	PluginVersion string   `json:"plugin_version,omitempty"`
	UpstreamModel string   `json:"upstream_model"`
	Ops           []string `json:"ops"`
	ParamNames    []string `json:"param_names"`
}

// CatalogSyncPreviewModel 是预览中的一条模型变更。
type CatalogSyncPreviewModel struct {
	Action        string                   `json:"action"` // create / update / unchanged / skipped
	Key           string                   `json:"key"`
	UpstreamModel string                   `json:"upstream_model"`
	DisplayName   string                   `json:"display_name,omitempty"`
	Issue         string                   `json:"issue,omitempty"`
	Draft         json.RawMessage          `json:"draft,omitempty"`
	Before        *CatalogSyncModelSummary `json:"before,omitempty"`
	After         *CatalogSyncModelSummary `json:"after,omitempty"`
}

// CatalogSyncPreview 是手动触发目录同步后的预览结果，必须再用 token 确认才会落库。
type CatalogSyncPreview struct {
	Token           string                    `json:"token"`
	ExpiresAt       string                    `json:"expires_at"`
	Channel         string                    `json:"channel"`
	Kind            string                    `json:"kind"`
	CatalogRevision int64                     `json:"catalog_revision"`
	CatalogETag     string                    `json:"catalog_etag,omitempty"`
	Summary         CatalogSyncSummary        `json:"summary"`
	Models          []CatalogSyncPreviewModel `json:"models"`
}

// CatalogSyncApplyModel 是应用/回滚时单模型的执行结果。
type CatalogSyncApplyModel struct {
	Action        string `json:"action"`
	Key           string `json:"key"`
	UpstreamModel string `json:"upstream_model"`
	Status        string `json:"status"` // applied / skipped / restored / deleted
	Issue         string `json:"issue,omitempty"`
}

// CatalogSyncApplyResult 是人工确认后的应用结果。
type CatalogSyncApplyResult struct {
	Applied         int                     `json:"applied"`
	Created         int                     `json:"created"`
	Updated         int                     `json:"updated"`
	Skipped         int                     `json:"skipped"`
	CatalogRevision int64                   `json:"catalog_revision"`
	Models          []CatalogSyncApplyModel `json:"models"`
}

// CatalogSyncRollbackResult 是回滚结果。
type CatalogSyncRollbackResult struct {
	Restored int                     `json:"restored"`
	Deleted  int                     `json:"deleted"`
	Skipped  int                     `json:"skipped"`
	Models   []CatalogSyncApplyModel `json:"models"`
}

type catalogSyncPayload struct {
	Channel         string                   `json:"channel"`
	Kind            string                   `json:"kind"`
	CatalogRevision int64                    `json:"catalog_revision"`
	CatalogETag     string                   `json:"catalog_etag,omitempty"`
	Summary         CatalogSyncSummary       `json:"summary"`
	Models          []catalogSyncStoredModel `json:"models"`
}

type catalogSyncStoredModel struct {
	Action            string                   `json:"action"`
	Key               string                   `json:"key"`
	UpstreamModel     string                   `json:"upstream_model"`
	DisplayName       string                   `json:"display_name,omitempty"`
	Issue             string                   `json:"issue,omitempty"`
	BeforeBody        json.RawMessage          `json:"before_body,omitempty"`
	AfterBody         json.RawMessage          `json:"after_body,omitempty"`
	BeforeFingerprint string                   `json:"before_fingerprint,omitempty"`
	AfterFingerprint  string                   `json:"after_fingerprint,omitempty"`
	Before            *CatalogSyncModelSummary `json:"before,omitempty"`
	After             *CatalogSyncModelSummary `json:"after,omitempty"`
	Applied           bool                     `json:"applied,omitempty"`
	ApplyIssue        string                   `json:"apply_issue,omitempty"`
	RollbackStatus    string                   `json:"rollback_status,omitempty"`
	RollbackIssue     string                   `json:"rollback_issue,omitempty"`
}

type catalogSyncExisting struct {
	Key           string
	UpstreamModel string
	Enabled       bool
	Sort          int
	Body          json.RawMessage
}

// PreviewCatalogSync 拉取 sub2api 视频目录并计算差异，保持旧调用只同步视频模型。
func (s *AIConfigService) PreviewCatalogSync(ctx context.Context, actorID uint64, channelKey string) (*CatalogSyncPreview, error) {
	return s.PreviewCatalogSyncKind(ctx, actorID, channelKey, catalogSyncKindVideo)
}

// PreviewCatalogSyncKind 拉取 sub2api 视频或图片目录并计算差异，只保存预览批次，不改任何模型。
func (s *AIConfigService) PreviewCatalogSyncKind(ctx context.Context, actorID uint64, channelKey, kind string) (*CatalogSyncPreview, error) {
	// 1. 校验类型、渠道、读取器与批次仓储都已就绪，避免生成无法确认的 token
	kind, err := normalizeCatalogSyncKind(kind)
	if err != nil {
		return nil, err
	}
	channelKey = strings.TrimSpace(channelKey)
	if channelKey == "" {
		return nil, errcode.ErrInvalidParams.WithMsg("channel 不能为空")
	}
	if err := s.ensureCatalogSyncReady(kind); err != nil {
		return nil, err
	}
	if _, err := s.channels.GetChannel(ctx, channelKey); err != nil {
		if errors.Is(err, repository.ErrNotFound) {
			return nil, errcode.ErrChannelNotFound
		}
		return nil, catalogSyncTransactionError(err)
	}
	// 2. 读取上游目录并计算差异；错误统一转成已脱敏的业务错误
	payload, err := s.catalogSyncPreviewPayload(ctx, channelKey, kind)
	if err != nil {
		return nil, err
	}
	// 3. 写入一次性预览批次，确认前不落模型
	return s.createCatalogSyncPreview(ctx, actorID, channelKey, payload)
}

// ensureCatalogSyncReady 校验对应目录读取器和批次仓储已装配；未装配时拒绝生成无法确认的 token。
func (s *AIConfigService) ensureCatalogSyncReady(kind string) error {
	if s.syncStore == nil {
		return errcode.ErrInternal.WithMsg("目录同步批次仓储尚未启用")
	}
	if kind == catalogSyncKindVideo && s.videoCatalog == nil {
		return errcode.ErrInternal.WithMsg("视频模型目录同步尚未启用")
	}
	if kind == catalogSyncKindImage && s.imageCatalog == nil {
		return errcode.ErrInternal.WithMsg("图片模型目录同步尚未启用")
	}
	return nil
}

// catalogSyncPreviewPayload 按类型拉取上游目录并构造预览 payload。
func (s *AIConfigService) catalogSyncPreviewPayload(ctx context.Context, channel, kind string) (*catalogSyncPayload, error) {
	var payload *catalogSyncPayload
	var err error
	switch kind {
	case catalogSyncKindVideo:
		var catalog *provider.VideoCatalog
		catalog, err = s.videoCatalog.FetchVideoCatalog(ctx, channel)
		if err == nil && catalog == nil {
			err = errcode.ErrChannelPullFailed.WithMsg("上游返回了空的视频模型目录")
		}
		if err == nil {
			payload, err = s.buildCatalogSyncPayload(ctx, channel, catalog)
		}
	case catalogSyncKindImage:
		var catalog *provider.ImageCatalog
		catalog, err = s.imageCatalog.FetchImageCatalog(ctx, channel)
		if err == nil && catalog == nil {
			err = errcode.ErrChannelPullFailed.WithMsg("上游返回了空的图片模型目录")
		}
		if err == nil {
			payload, err = s.buildImageCatalogSyncPayload(ctx, channel, catalog)
		}
	}
	if err != nil {
		return nil, catalogSyncPullError(err, kind)
	}
	return payload, nil
}

// catalogSyncPullError 收敛拉取失败：业务错误原样返回，其他异常只返回脱敏提示。
func catalogSyncPullError(err error, kind string) error {
	var be *errcode.Error
	if errors.As(err, &be) {
		return err
	}
	if kind == catalogSyncKindImage {
		return errcode.ErrChannelPullFailed.WithMsg("拉取上游图片模型目录失败")
	}
	return errcode.ErrChannelPullFailed.WithMsg("拉取上游视频模型目录失败")
}

// createCatalogSyncPreview 生成一次性 token 并持久化预览批次，返回前端可展示的脱敏预览。
func (s *AIConfigService) createCatalogSyncPreview(ctx context.Context, actorID uint64, channelKey string, payload *catalogSyncPayload) (*CatalogSyncPreview, error) {
	token, err := newCatalogSyncToken()
	if err != nil {
		return nil, err
	}
	expiresAt := s.now().Add(catalogSyncTokenTTL)
	rawPayload, err := json.Marshal(payload)
	if err != nil {
		return nil, errcode.ErrInternal.WithMsg("编码目录同步预览失败")
	}
	batch := &model.AICatalogSyncBatch{
		Token:           token,
		ChannelKey:      channelKey,
		Status:          model.CatalogSyncStatusPreview,
		CatalogRevision: payload.CatalogRevision,
		PayloadJSON:     model.JSONText(rawPayload),
		CreatedBy:       actorID,
		ExpiresAt:       expiresAt,
	}
	if err := s.syncStore.CreateBatch(ctx, batch); err != nil {
		return nil, catalogSyncTransactionError(err)
	}
	return catalogSyncPreviewResponse(batch, payload), nil
}

// buildCatalogSyncPayload 读取现有模型并逐条比对目录，返回可持久化的完整预览。
func (s *AIConfigService) buildCatalogSyncPayload(ctx context.Context, channel string, catalog *provider.VideoCatalog) (*catalogSyncPayload, error) {
	existing, maxSort, taken, err := s.catalogSyncExistingModels(ctx, channel, catalogSyncKindVideo)
	if err != nil {
		return nil, err
	}
	byUpstream := make(map[string]catalogSyncExisting, len(existing))
	for _, item := range existing {
		if _, ok := byUpstream[item.UpstreamModel]; !ok {
			byUpstream[item.UpstreamModel] = item
		}
	}
	payload := &catalogSyncPayload{
		Channel: channel, Kind: catalogSyncKindVideo,
		CatalogRevision: catalog.Revision, CatalogETag: catalog.ETag,
		Models: make([]catalogSyncStoredModel, 0, len(catalog.Models)),
	}
	nextSort := maxSort + 10
	seenUpstream := make(map[string]bool, len(catalog.Models))
	for _, item := range catalog.Models {
		stored, err := s.catalogSyncPlanModel(ctx, channel, item, byUpstream, taken, &nextSort, seenUpstream)
		if err != nil {
			return nil, err
		}
		if stored.Action != "" {
			payload.Models = append(payload.Models, stored)
		}
	}
	payload.Summary = summarizeCatalogSync(payload.Models)
	return payload, nil
}

// catalogSyncExistingModels 收集指定渠道下指定类型的现有模型、最大 sort 和全局已占用的 key。
// 旧渠道导入的 kind="" 或其他类型配置只占用 key / sort，不会被当成可更新的模型，也不会被覆盖。
func (s *AIConfigService) catalogSyncExistingModels(ctx context.Context, channel, kind string) ([]catalogSyncExisting, int, map[string]bool, error) {
	revisions, err := s.repo.ListModelConfigs(ctx)
	if err != nil {
		return nil, 0, nil, err
	}
	pointers, err := s.repo.ListModelPointers(ctx)
	if err != nil {
		return nil, 0, nil, err
	}
	ptrByKey := make(map[string]model.AIModel, len(pointers))
	taken := make(map[string]bool, len(pointers))
	for _, p := range pointers {
		ptrByKey[p.Key] = p
		taken[p.Key] = true
	}
	existing := make([]catalogSyncExisting, 0)
	maxSort := 0
	for _, rev := range revisions {
		ptr, ok := ptrByKey[rev.TargetKey]
		if !ok {
			continue
		}
		var ref struct {
			Kind     string `json:"kind"`
			Channels []struct {
				Channel       string `json:"channel"`
				UpstreamModel string `json:"upstream_model"`
			} `json:"channels"`
		}
		if json.Unmarshal(rev.BodyJSON, &ref) != nil || len(ref.Channels) == 0 || ref.Channels[0].Channel != channel {
			continue
		}
		if ptr.Sort > maxSort {
			maxSort = ptr.Sort
		}
		if strings.TrimSpace(ptr.Kind) != kind || strings.TrimSpace(ref.Kind) != kind {
			continue
		}
		existing = append(existing, catalogSyncExisting{
			Key: rev.TargetKey, UpstreamModel: ref.Channels[0].UpstreamModel,
			Enabled: ptr.Enabled, Sort: ptr.Sort, Body: append(json.RawMessage(nil), rev.BodyJSON...),
		})
	}
	return existing, maxSort, taken, nil
}

// catalogSyncPreviewResponse 把持久化 payload 转成前端预览响应，只对新建模型附草稿正文。
func catalogSyncPreviewResponse(batch *model.AICatalogSyncBatch, payload *catalogSyncPayload) *CatalogSyncPreview {
	models := make([]CatalogSyncPreviewModel, 0, len(payload.Models))
	for _, m := range payload.Models {
		view := CatalogSyncPreviewModel{
			Action: m.Action, Key: m.Key, UpstreamModel: m.UpstreamModel,
			DisplayName: m.DisplayName, Issue: m.Issue,
			Before: m.Before, After: m.After,
		}
		if m.Action == "create" {
			view.Draft = append(json.RawMessage(nil), m.AfterBody...)
		}
		models = append(models, view)
	}
	return &CatalogSyncPreview{
		Token: batch.Token, ExpiresAt: batch.ExpiresAt.UTC().Format(time.RFC3339),
		Channel: payload.Channel, Kind: payload.Kind,
		CatalogRevision: payload.CatalogRevision, CatalogETag: payload.CatalogETag,
		Summary: payload.Summary, Models: models,
	}
}

// newCatalogSyncToken 生成 24 字节随机确认令牌，返回十六进制字符串。
func newCatalogSyncToken() (string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("生成目录同步确认令牌失败：%w", err)
	}
	return hex.EncodeToString(buf), nil
}

type catalogSyncAudit struct {
	action        string
	key           string
	upstreamModel string
	modelAction   string
}

// decodeCatalogSyncBatchPayload 解析批次 payload，并核对渠道与目录 revision 是否和批次索引一致。
func decodeCatalogSyncBatchPayload(batch *model.AICatalogSyncBatch) (*catalogSyncPayload, error) {
	var payload catalogSyncPayload
	if err := json.Unmarshal(batch.PayloadJSON, &payload); err != nil {
		return nil, errcode.ErrInternal.WithMsg("目录同步批次内容损坏")
	}
	if payload.Kind == "" {
		payload.Kind = catalogSyncKindVideo
	}
	if _, err := normalizeCatalogSyncKind(payload.Kind); err != nil {
		return nil, errcode.ErrInternal.WithMsg("目录同步批次类型不合法")
	}
	if payload.Channel == "" || payload.Channel != batch.ChannelKey || payload.CatalogRevision != batch.CatalogRevision {
		return nil, errcode.ErrInvalidParams.WithMsg("目录同步批次与预览快照不一致，请重新预览")
	}
	return &payload, nil
}

// normalizeCatalogSyncKind 规范化目录类型；空值兼容旧接口并默认按视频处理。
func normalizeCatalogSyncKind(kind string) (string, error) {
	kind = strings.ToLower(strings.TrimSpace(kind))
	if kind == "" {
		return catalogSyncKindVideo, nil
	}
	switch kind {
	case catalogSyncKindVideo, catalogSyncKindImage:
		return kind, nil
	default:
		return "", errcode.ErrInvalidParams.WithMsg("kind 必须是 video 或 image")
	}
}

// catalogSyncKindLabel 返回面向用户和审计文案的类型名称。
func catalogSyncKindLabel(kind string) string {
	if kind == catalogSyncKindImage {
		return "图片"
	}
	return "视频"
}

// loadCatalogSyncBatch 读取目录同步批次和它的快照内容；不存在或快照损坏时返回可读业务错误。
func (s *AIConfigService) loadCatalogSyncBatch(ctx context.Context, token string) (*model.AICatalogSyncBatch, *catalogSyncPayload, error) {
	batch, err := s.syncStore.GetBatch(ctx, token)
	if errors.Is(err, repository.ErrNotFound) {
		return nil, nil, errcode.ErrInvalidParams.WithMsg("目录同步 token 不存在")
	}
	if err != nil {
		return nil, nil, catalogSyncTransactionError(err)
	}
	payload, err := decodeCatalogSyncBatchPayload(batch)
	if err != nil {
		return nil, nil, err
	}
	return batch, payload, nil
}

// catalogSyncBusinessMessage 取业务错误的脱敏文案；非业务错误统一返回处理失败。
func catalogSyncBusinessMessage(err error) string {
	if err == nil {
		return ""
	}
	var be *errcode.Error
	if errors.As(err, &be) {
		return be.Msg
	}
	return "处理模型配置失败"
}

// catalogSyncTransactionError 收敛事务错误：业务错误原样返回，仓储 / 数据库错误只返回脱敏提示。
func catalogSyncTransactionError(err error) error {
	if err == nil {
		return nil
	}
	var be *errcode.Error
	if errors.As(err, &be) {
		return err
	}
	if errors.Is(err, repository.ErrNotFound) {
		return errcode.ErrInvalidParams.WithMsg("目录同步 token 不存在")
	}
	logger.Error("目录同步操作失败", zap.Error(err))
	return errcode.ErrInternal.WithMsg("目录同步处理失败，请重新预览")
}
