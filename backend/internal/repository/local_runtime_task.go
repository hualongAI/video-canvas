package repository

import (
	"context"
	"errors"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"video-canvas/internal/model"
)

// ErrStaleVersion 表示回执已存在，但 incoming version 不新于数据库当前版本。
var ErrStaleVersion = errors.New("本地运行时回执版本已过期")

// LocalRuntimeTaskRepository 是本地运行时最小任务回执的数据访问实现。
// 它只保存不含用户创作正文的状态字段，输入、输出和模型快照均由 service 的受限内存保存。
type LocalRuntimeTaskRepository struct {
	db *gorm.DB
}

// NewLocalRuntimeTaskRepository 创建本地运行时任务回执仓储。
func NewLocalRuntimeTaskRepository(db *gorm.DB) *LocalRuntimeTaskRepository {
	return &LocalRuntimeTaskRepository{db: db}
}

// Create 按 (user_id, idempotency_key) 插入回执；幂等键冲突时不插入，返回 inserted=false。
func (r *LocalRuntimeTaskRepository) Create(ctx context.Context, row *model.LocalRuntimeTaskReceipt) (bool, error) {
	result := r.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "user_id"}, {Name: "idempotency_key"}},
		DoNothing: true,
	}).Create(row)
	if result.Error != nil {
		return false, result.Error
	}
	return result.RowsAffected == 1, nil
}

// FindByID 按 id + user_id 查询回执，不存在或不属于该用户返回 ErrNotFound。
func (r *LocalRuntimeTaskRepository) FindByID(ctx context.Context, userID, id uint64) (*model.LocalRuntimeTaskReceipt, error) {
	var row model.LocalRuntimeTaskReceipt
	if err := r.db.WithContext(ctx).Where("id = ? AND user_id = ?", id, userID).First(&row).Error; err != nil {
		return nil, translate(err)
	}
	return &row, nil
}

// FindByIdempotencyKey 按 (user_id, idempotency_key) 查询回执，不存在返回 ErrNotFound。
func (r *LocalRuntimeTaskRepository) FindByIdempotencyKey(ctx context.Context, userID uint64, key string) (*model.LocalRuntimeTaskReceipt, error) {
	var row model.LocalRuntimeTaskReceipt
	if err := r.db.WithContext(ctx).Where("user_id = ? AND idempotency_key = ?", userID, key).First(&row).Error; err != nil {
		return nil, translate(err)
	}
	return &row, nil
}

// List 按创建时间倒序查询该用户的回执，limit 限定返回条数。
func (r *LocalRuntimeTaskRepository) List(ctx context.Context, userID uint64, limit int) ([]model.LocalRuntimeTaskReceipt, error) {
	rows := make([]model.LocalRuntimeTaskReceipt, 0, limit)
	err := r.db.WithContext(ctx).
		Where("user_id = ?", userID).
		Order("created_at DESC, id DESC").
		Limit(limit).
		Find(&rows).Error
	return rows, err
}

// Update 按 id + user_id 更新回执的状态字段，不修改创建时间。
// 不存在或不属于该用户返回 ErrNotFound；状态版本由 service 在内存中递增后整体写入。
func (r *LocalRuntimeTaskRepository) Update(ctx context.Context, row *model.LocalRuntimeTaskReceipt) error {
	result := r.db.WithContext(ctx).Model(&model.LocalRuntimeTaskReceipt{}).
		Where("id = ? AND user_id = ? AND version < ?", row.ID, row.UserID, row.Version).
		Updates(map[string]any{
			"status":            row.Status,
			"generation_status": row.GenerationStatus,
			"memory_status":     row.MemoryStatus,
			"provider_task_id":  row.ProviderTaskID,
			"recoverable":       row.Recoverable,
			"error_code":        row.ErrorCode,
			"error_message":     row.ErrorMessage,
			"version":           row.Version,
		})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		var exists int64
		if err := r.db.WithContext(ctx).Model(&model.LocalRuntimeTaskReceipt{}).
			Where("id = ? AND user_id = ?", row.ID, row.UserID).
			Count(&exists).Error; err != nil {
			return err
		}
		if exists == 0 {
			return ErrNotFound
		}
		return ErrStaleVersion
	}
	return nil
}
