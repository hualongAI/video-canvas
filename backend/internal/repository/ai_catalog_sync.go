package repository

import (
	"context"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"video-canvas/internal/model"
)

// AICatalogSyncTx 是目录同步“批次状态 + 模型写入”在同一数据库事务里的原语。
// 所有方法都绑定同一个事务；事务内不做网络 I/O。
type AICatalogSyncTx interface {
	// LockBatch 按 token 读取批次并加行锁（SELECT … FOR UPDATE），不存在返回 ErrNotFound。
	LockBatch(ctx context.Context, token string) (*model.AICatalogSyncBatch, error)
	// UpdateBatch 在事务内保存批次最终状态、结果 payload 与操作人/时间，不存在返回 ErrNotFound。
	UpdateBatch(ctx context.Context, batch *model.AICatalogSyncBatch) error
	// LockChannel 锁定并确认渠道存在，不存在返回 ErrNotFound。
	LockChannel(ctx context.Context, key string) (*model.AIChannel, error)
	// LockModel 锁住模型指针行并读取当前正文；指针行不存在返回 ErrNotFound，尚未保存正文时 rev 为 nil。
	LockModel(ctx context.Context, key string) (*model.AIModel, *model.AIConfigRevision, error)
	// UpstreamTaken 判断同渠道、同类型下是否已有其他模型占用该 upstream_model。
	UpstreamTaken(ctx context.Context, kind, channel, upstream, exceptKey string) (bool, error)
	// SaveModel 在事务内保存模型配置（复用保存模型的行锁、正文覆盖与首次插入规则），不开启新事务。
	SaveModel(ctx context.Context, in SaveModelInput) (*model.AIConfigRevision, error)
	// DeleteModel 在事务内删除未启用模型；仍启用返回 ErrInUse，不存在返回 ErrNotFound。
	DeleteModel(ctx context.Context, key string) error
}

// AICatalogSyncRepository 存取目录同步批次。批次只含模型配置快照，不含渠道 Key。
type AICatalogSyncRepository struct {
	db *gorm.DB
}

// NewAICatalogSyncRepository 创建目录同步批次仓储。
func NewAICatalogSyncRepository(db *gorm.DB) *AICatalogSyncRepository {
	return &AICatalogSyncRepository{db: db}
}

// CreateBatch 新增一条预览批次；token 冲突返回数据库错误。
func (r *AICatalogSyncRepository) CreateBatch(ctx context.Context, batch *model.AICatalogSyncBatch) error {
	return r.db.WithContext(ctx).Create(batch).Error
}

// GetBatch 按一次性 token 查询批次，不存在返回 ErrNotFound。
func (r *AICatalogSyncRepository) GetBatch(ctx context.Context, token string) (*model.AICatalogSyncBatch, error) {
	var batch model.AICatalogSyncBatch
	if err := r.db.WithContext(ctx).First(&batch, "token = ?", token).Error; err != nil {
		return nil, translate(err)
	}
	return &batch, nil
}

// ClaimBatch 原子地把批次从 from 状态切到 to 状态；已被别人处理或不存在返回 false。
func (r *AICatalogSyncRepository) ClaimBatch(ctx context.Context, token, from, to string) (bool, error) {
	res := r.db.WithContext(ctx).Model(&model.AICatalogSyncBatch{}).
		Where("token = ? AND status = ?", token, from).
		Updates(map[string]any{"status": to, "updated_at": time.Now()})
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected == 1, nil
}

// UpdateBatch 保存批次的最终状态、结果 payload 与操作人/时间。
func (r *AICatalogSyncRepository) UpdateBatch(ctx context.Context, batch *model.AICatalogSyncBatch) error {
	return updateBatch(r.db.WithContext(ctx), batch)
}

// WithCatalogSyncTx 在一个数据库事务里执行目录同步：批次状态切换、模型指纹复核和模型写入同事务提交或整体回滚。
func (r *AICatalogSyncRepository) WithCatalogSyncTx(ctx context.Context, fn func(tx AICatalogSyncTx) error) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		return fn(&aiCatalogSyncTx{db: tx})
	})
}

type aiCatalogSyncTx struct {
	db *gorm.DB
}

// LockBatch 在事务内锁住批次行，避免同一 token 被并发消费。
func (t *aiCatalogSyncTx) LockBatch(ctx context.Context, token string) (*model.AICatalogSyncBatch, error) {
	var batch model.AICatalogSyncBatch
	if err := t.db.WithContext(ctx).Clauses(clause.Locking{Strength: "UPDATE"}).
		First(&batch, "token = ?", token).Error; err != nil {
		return nil, translate(err)
	}
	return &batch, nil
}

// UpdateBatch 在事务内写批次最终状态、payload 与操作人/时间。
func (t *aiCatalogSyncTx) UpdateBatch(ctx context.Context, batch *model.AICatalogSyncBatch) error {
	return updateBatch(t.db.WithContext(ctx), batch)
}

// LockChannel 在事务内锁住渠道行，确认渠道存在并串行化同渠道的目录同步。
func (t *aiCatalogSyncTx) LockChannel(ctx context.Context, key string) (*model.AIChannel, error) {
	var ch model.AIChannel
	if err := t.db.WithContext(ctx).Clauses(clause.Locking{Strength: "UPDATE"}).
		First(&ch, "key = ?", key).Error; err != nil {
		return nil, translate(err)
	}
	return &ch, nil
}

// LockModel 在事务内锁住模型指针行并读取当前正文，供服务层复核指纹。
func (t *aiCatalogSyncTx) LockModel(ctx context.Context, key string) (*model.AIModel, *model.AIConfigRevision, error) {
	var ptr model.AIModel
	if err := t.db.WithContext(ctx).Clauses(clause.Locking{Strength: "UPDATE"}).
		First(&ptr, "key = ?", key).Error; err != nil {
		return nil, nil, translate(err)
	}
	if ptr.PublishedRevisionID == nil {
		return &ptr, nil, nil
	}
	var rev model.AIConfigRevision
	if err := t.db.WithContext(ctx).First(&rev, *ptr.PublishedRevisionID).Error; err != nil {
		return &ptr, nil, translate(err)
	}
	return &ptr, &rev, nil
}

// UpstreamTaken 只统计同渠道下同类型的模型，避免非目标类型旧条目占用上游模型名。
func (t *aiCatalogSyncTx) UpstreamTaken(ctx context.Context, kind, channel, upstream, exceptKey string) (bool, error) {
	var count int64
	err := t.db.WithContext(ctx).Table("ai_models AS m").
		Joins("JOIN ai_config_revisions AS r ON r.id = m.published_revision_id").
		Where("m.key <> ? AND m.kind = ? AND r.body_json->>'kind' = ?", exceptKey, kind, kind).
		Where("r.body_json->'channels'->0->>'channel' = ? AND r.body_json->'channels'->0->>'upstream_model' = ?", channel, upstream).
		Count(&count).Error
	return count > 0, err
}

// SaveModel 在事务内保存模型配置，复用与普通保存相同的行锁和正文覆盖逻辑。
func (t *aiCatalogSyncTx) SaveModel(_ context.Context, in SaveModelInput) (*model.AIConfigRevision, error) {
	rev, err := saveModelTx(t.db, in)
	if isUniqueViolation(err) {
		return nil, ErrDuplicate
	}
	return rev, err
}

// DeleteModel 在事务内删除未启用模型，复用与普通删除相同的启停复查。
func (t *aiCatalogSyncTx) DeleteModel(_ context.Context, key string) error {
	return deleteModelTx(t.db, key)
}

// updateBatch 把批次最终状态、payload 和操作人/时间写回数据库。
func updateBatch(db *gorm.DB, batch *model.AICatalogSyncBatch) error {
	res := db.Model(&model.AICatalogSyncBatch{}).
		Where("token = ?", batch.Token).
		Updates(map[string]any{
			"status":         batch.Status,
			"payload_json":   batch.PayloadJSON,
			"applied_by":     batch.AppliedBy,
			"rolled_back_by": batch.RolledBackBy,
			"applied_at":     batch.AppliedAt,
			"rolled_back_at": batch.RolledBackAt,
			"updated_at":     time.Now(),
		})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}
