package model

import (
	"time"

	"gorm.io/datatypes"
	"gorm.io/gorm"
)

// 华龙凭据用途。用途只决定画布默认路由，不改变 Key 在主站本身的权限。
const (
	HualongUsageImage = "image"
	HualongUsageVideo = "video"
	HualongUsageText  = "text"
)

// HualongUsages 返回契约允许的全部用途，顺序固定供接口和测试复用。
func HualongUsages() []string {
	return []string{HualongUsageImage, HualongUsageVideo, HualongUsageText}
}

// NormalizeHualongUsage 校验用途；空值仅为兼容旧 video 客户端而回落到 video。
func NormalizeHualongUsage(usage string) (string, bool) {
	switch usage {
	case "":
		return HualongUsageVideo, true
	case HualongUsageImage, HualongUsageVideo, HualongUsageText:
		return usage, true
	default:
		return "", false
	}
}

// HualongCredential 是画布保存的本人华龙 Key 引用；明文只存在 ai_secrets，本表不保存 Key。
type HualongCredential struct {
	ID         string         `gorm:"primaryKey;size:128" json:"id"`
	UserID     uint64         `gorm:"not null;index;uniqueIndex:uk_hualong_credential_external,priority:1" json:"user_id"`
	ExternalID string         `gorm:"size:128;not null;uniqueIndex:uk_hualong_credential_external,priority:2" json:"external_id"`
	Name       string         `gorm:"size:128;not null" json:"name"`
	MaskedKey  string         `gorm:"size:64;not null" json:"masked_key"`
	SecretName string         `gorm:"size:128;not null" json:"-"`
	GroupIDs   datatypes.JSON `gorm:"type:jsonb;not null;default:'[]'" json:"group_ids"`
	GroupNames datatypes.JSON `gorm:"type:jsonb;not null;default:'[]'" json:"group_names"`
	Usages     datatypes.JSON `gorm:"type:jsonb;not null;default:'[]'" json:"usages"`
	CreatedAt  time.Time      `gorm:"not null" json:"created_at"`
	UpdatedAt  time.Time      `gorm:"not null" json:"updated_at"`
	DeletedAt  gorm.DeletedAt `gorm:"index" json:"-"`
}

// TableName 返回画布华龙凭据引用表名。
func (HualongCredential) TableName() string { return "user_hualong_credentials" }

// HualongCredentialDefault 是用户每个用途唯一的默认凭据；一把 Key 可同时被多个用途指向。
type HualongCredentialDefault struct {
	UserID       uint64    `gorm:"primaryKey;not null" json:"user_id"`
	Usage        string    `gorm:"primaryKey;size:16;not null" json:"usage"`
	CredentialID string    `gorm:"size:128;not null" json:"credential_id"`
	CreatedAt    time.Time `gorm:"not null" json:"created_at"`
	UpdatedAt    time.Time `gorm:"not null" json:"updated_at"`
}

// TableName 返回画布华龙凭据用途默认值表名。
func (HualongCredentialDefault) TableName() string { return "user_hualong_credential_defaults" }

// HualongLegacyMigration 记录旧单 Key 是否已迁移，防止用户删除画布引用后又从旧 alias 自动复活。
type HualongLegacyMigration struct {
	UserID          uint64    `gorm:"primaryKey;autoIncrement:false;not null" json:"user_id"`
	MigratedAt      time.Time `gorm:"not null" json:"migrated_at"`
	LegacySecretSHA string    `gorm:"size:64;not null" json:"-"`
}

// TableName 返回旧单 Key 迁移标记表名。
func (HualongLegacyMigration) TableName() string { return "user_hualong_legacy_migrations" }

// HualongCredentialView 是凭据接口的公开投影，不包含任何 Key 或 secret 名称。
type HualongCredentialView struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	MaskedKey  string   `json:"masked_key"`
	GroupIDs   []int64  `json:"group_ids"`
	GroupNames []string `json:"group_names"`
	Usages     []string `json:"usages"`
	DefaultFor []string `json:"default_for"`
}

// HualongCredentialsView 是 GET 和修改默认值后的统一响应。
type HualongCredentialsView struct {
	Credentials []HualongCredentialView `json:"credentials"`
	Defaults    map[string]*string      `json:"defaults"`
}

// HualongCredentialDefaultReq 设置某用途的默认凭据。
type HualongCredentialDefaultReq struct {
	Usage        string `json:"usage" binding:"required" label:"用途"`
	CredentialID string `json:"credential_id" binding:"required" label:"凭据"`
}
