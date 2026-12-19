package model

import "time"

// 目录同步批次状态。
const (
	CatalogSyncStatusPreview     = "preview"
	CatalogSyncStatusApplying    = "applying"
	CatalogSyncStatusApplied     = "applied"
	CatalogSyncStatusRollingBack = "rolling_back"
	CatalogSyncStatusRolledBack  = "rolled_back"
)

// AICatalogSyncBatch 是一次“预览 → 人工确认应用 → 可回滚”的模型目录同步批次。
// PayloadJSON 保存差异、应用前正文和指纹，不保存渠道 Key、令牌或任何上游凭据。
type AICatalogSyncBatch struct {
	Token           string     `gorm:"primaryKey;size:64" json:"token"`                                                   // 一次性确认令牌
	ChannelKey      string     `gorm:"size:64;not null;index:idx_ai_catalog_sync_batches_channel_key" json:"channel_key"` // 来源渠道 key
	Status          string     `gorm:"size:16;not null;index:idx_ai_catalog_sync_batches_status" json:"status"`           // preview / applying / applied / rolling_back / rolled_back
	CatalogRevision int64      `gorm:"not null;default:0" json:"catalog_revision"`                                        // sub2api 目录 revision
	PayloadJSON     JSONText   `gorm:"type:json;not null" json:"payload_json"`                                            // 变更动作与备份；使用 json 保留参数键顺序
	CreatedBy       uint64     `gorm:"not null;default:0" json:"created_by"`                                              // 触发预览的管理员
	AppliedBy       uint64     `gorm:"not null;default:0" json:"applied_by"`                                              // 确认应用的管理员
	RolledBackBy    uint64     `gorm:"not null;default:0" json:"rolled_back_by"`                                          // 回滚操作人
	ExpiresAt       time.Time  `gorm:"not null;index:idx_ai_catalog_sync_batches_expires_at" json:"expires_at"`           // 预览过期时间
	AppliedAt       *time.Time `json:"applied_at"`                                                                        // 应用时间
	RolledBackAt    *time.Time `json:"rolled_back_at"`                                                                    // 回滚时间
	CreatedAt       time.Time  `json:"created_at"`                                                                        // 创建时间
	UpdatedAt       time.Time  `json:"updated_at"`                                                                        // 更新时间
}

// TableName 指定目录同步批次的表名。
func (AICatalogSyncBatch) TableName() string { return "ai_catalog_sync_batches" }
