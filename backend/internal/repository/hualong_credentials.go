package repository

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strconv"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"video-canvas/internal/model"
)

// HualongCredentialRepository 是画布华龙凭据引用、用途默认值和旧 Key 迁移标记的数据访问。
type HualongCredentialRepository struct {
	db *gorm.DB
}

// NewHualongCredentialRepository 创建华龙凭据仓储。
func NewHualongCredentialRepository(db *gorm.DB) *HualongCredentialRepository {
	return &HualongCredentialRepository{db: db}
}

// ListCredentials 返回属于该用户的全部凭据，按创建时间、ID 升序；只查脱敏元数据。
func (r *HualongCredentialRepository) ListCredentials(ctx context.Context, userID uint64) ([]model.HualongCredential, error) {
	var rows []model.HualongCredential
	err := r.db.WithContext(ctx).Where("user_id = ?", userID).Order("created_at ASC, id ASC").Find(&rows).Error
	return rows, err
}

// ListDefaults 返回该用户三个用途里已经设置的默认凭据。
func (r *HualongCredentialRepository) ListDefaults(ctx context.Context, userID uint64) ([]model.HualongCredentialDefault, error) {
	var rows []model.HualongCredentialDefault
	err := r.db.WithContext(ctx).Where("user_id = ?", userID).Order("usage ASC").Find(&rows).Error
	return rows, err
}

// GetCredential 按当前用户和画布凭据 ID 查询；不存在或属于其他用户都返回 ErrNotFound。
func (r *HualongCredentialRepository) GetCredential(ctx context.Context, userID uint64, id string) (*model.HualongCredential, error) {
	var row model.HualongCredential
	err := r.db.WithContext(ctx).Where("user_id = ? AND id = ?", userID, id).First(&row).Error
	if err != nil {
		return nil, translate(err)
	}
	return &row, nil
}

// GetCredentialBySecretName 按用户与 secret_name 查询冻结凭据归属，包含已软删除的画布引用。
// 删除引用不撤销外部 Key，因此已经提交的 pending 任务仍必须解析到原 secret。
func (r *HualongCredentialRepository) GetCredentialBySecretName(ctx context.Context, userID uint64, secretName string) (*model.HualongCredential, error) {
	var row model.HualongCredential
	err := r.db.WithContext(ctx).Unscoped().
		Where("user_id = ? AND secret_name = ?", userID, secretName).First(&row).Error
	if err != nil {
		return nil, translate(err)
	}
	return &row, nil
}

// UpsertCredential 保存或更新脱敏凭据引用，但不设置任何用途默认值；供旧单 Key 以待确认状态迁入。
func (r *HualongCredentialRepository) UpsertCredential(ctx context.Context, userID uint64, credential *model.HualongCredential) (*model.HualongCredential, error) {
	var saved *model.HualongCredential
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := lockHualongCredentialUser(tx, userID); err != nil {
			return err
		}
		var existing model.HualongCredential
		err := tx.Unscoped().Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("user_id = ? AND external_id = ?", userID, credential.ExternalID).First(&existing).Error
		switch {
		case errors.Is(err, gorm.ErrRecordNotFound):
			credential.UserID = userID
			if len(credential.Usages) == 0 {
				credential.Usages = []byte("[]")
			}
			if err := tx.Create(credential).Error; err != nil {
				return err
			}
			saved = credential
		case err != nil:
			return err
		default:
			existing.DeletedAt = gorm.DeletedAt{}
			existing.Name = credential.Name
			existing.MaskedKey = credential.MaskedKey
			existing.SecretName = credential.SecretName
			if !jsonArrayEmpty(credential.GroupIDs) {
				existing.GroupIDs = credential.GroupIDs
			}
			if !jsonArrayEmpty(credential.GroupNames) {
				existing.GroupNames = credential.GroupNames
			}
			if err := tx.Unscoped().Model(&existing).Select("name", "masked_key", "secret_name", "group_ids", "group_names", "updated_at", "deleted_at").Updates(&existing).Error; err != nil {
				return err
			}
			saved = &existing
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return saved, nil
}

// UpsertCredentialAndSetDefault 在用户级事务锁内保存同一主站凭据，并原子设置用途默认值。
// 同一主站凭据再次用于另一用途时保留画布 ID，把新用途合并进 usages；返回最终持久化行。
func (r *HualongCredentialRepository) UpsertCredentialAndSetDefault(ctx context.Context, userID uint64, credential *model.HualongCredential, usage string) (*model.HualongCredential, error) {
	var saved *model.HualongCredential
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := lockHualongCredentialUser(tx, userID); err != nil {
			return err
		}
		var existing model.HualongCredential
		err := tx.Unscoped().Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("user_id = ? AND external_id = ?", userID, credential.ExternalID).
			First(&existing).Error
		switch {
		case errors.Is(err, gorm.ErrRecordNotFound):
			credential.UserID = userID
			credential.Usages = mergeHualongUsageJSON(credential.Usages, usage)
			if err := tx.Create(credential).Error; err != nil {
				return err
			}
			saved = credential
		case err != nil:
			return err
		default:
			existing.DeletedAt = gorm.DeletedAt{}
			existing.Usages = mergeHualongUsageJSON(existing.Usages, usage)
			existing.Name = credential.Name
			existing.MaskedKey = credential.MaskedKey
			existing.SecretName = credential.SecretName
			if !jsonArrayEmpty(credential.GroupIDs) {
				existing.GroupIDs = credential.GroupIDs
			}
			if !jsonArrayEmpty(credential.GroupNames) {
				existing.GroupNames = credential.GroupNames
			}
			if err := tx.Unscoped().Model(&existing).Select("name", "masked_key", "secret_name", "group_ids", "group_names", "usages", "updated_at", "deleted_at").Updates(&existing).Error; err != nil {
				return err
			}
			saved = &existing
		}
		return setHualongDefaultTx(tx, userID, usage, saved.ID)
	})
	if err != nil {
		return nil, err
	}
	return saved, nil
}

// SetDefault 把一个属于当前用户且已标记支持该用途的凭据设为用途默认值。
// 凭据不存在、属于其他用户或不支持用途返回 ErrNotFound。
func (r *HualongCredentialRepository) SetDefault(ctx context.Context, userID uint64, usage, credentialID string) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := lockHualongCredentialUser(tx, userID); err != nil {
			return err
		}
		var credential model.HualongCredential
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("user_id = ? AND id = ?", userID, credentialID).First(&credential).Error; err != nil {
			return translate(err)
		}
		if !jsonArrayContains(credential.Usages, usage) {
			return ErrNotFound
		}
		return setHualongDefaultTx(tx, userID, usage, credentialID)
	})
}

// DeleteCredentialReference 软删除画布元数据并清除默认值；不删除 ai_secrets，
// 历史任务仍可按 user_id + secret_name 读取冻结密文。
// 不存在或属于其他用户返回 ErrNotFound。
func (r *HualongCredentialRepository) DeleteCredentialReference(ctx context.Context, userID uint64, credentialID string) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := lockHualongCredentialUser(tx, userID); err != nil {
			return err
		}
		res := tx.Where("user_id = ? AND id = ?", userID, credentialID).Delete(&model.HualongCredential{})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return ErrNotFound
		}
		return tx.Where("user_id = ? AND credential_id = ?", userID, credentialID).Delete(&model.HualongCredentialDefault{}).Error
	})
}

// LegacyMigrated 返回用户是否已经处理过旧单 Key 迁移。
func (r *HualongCredentialRepository) LegacyMigrated(ctx context.Context, userID uint64) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).Model(&model.HualongLegacyMigration{}).Where("user_id = ?", userID).Count(&count).Error
	return count > 0, err
}

// MarkLegacyMigrated 记录旧单 Key 已迁移或明确无 Key；重复标记保持幂等。
func (r *HualongCredentialRepository) MarkLegacyMigrated(ctx context.Context, userID uint64, secretSHA string, at time.Time) error {
	return r.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "user_id"}},
		DoNothing: true,
	}).Create(&model.HualongLegacyMigration{UserID: userID, MigratedAt: at, LegacySecretSHA: secretSHA}).Error
}

func lockHualongCredentialUser(tx *gorm.DB, userID uint64) error {
	return tx.Exec("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", "video-canvas:hualong-credentials:"+strconv.FormatUint(userID, 10)).Error
}

func setHualongDefaultTx(tx *gorm.DB, userID uint64, usage, credentialID string) error {
	row := &model.HualongCredentialDefault{UserID: userID, Usage: usage, CredentialID: credentialID}
	return tx.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "user_id"}, {Name: "usage"}},
		DoUpdates: clause.AssignmentColumns([]string{"credential_id", "updated_at"}),
	}).Create(row).Error
}

func mergeHualongUsageJSON(raw []byte, usage string) []byte {
	var values []string
	_ = json.Unmarshal(raw, &values)
	values = append(values, usage)
	sort.SliceStable(values, func(i, j int) bool {
		return hualongUsageOrder(values[i]) < hualongUsageOrder(values[j])
	})
	out := make([]string, 0, len(values))
	for _, value := range values {
		if _, ok := model.NormalizeHualongUsage(value); !ok {
			continue
		}
		if len(out) == 0 || out[len(out)-1] != value {
			out = append(out, value)
		}
	}
	bz, _ := json.Marshal(out)
	return bz
}

func hualongUsageOrder(usage string) int {
	for i, value := range model.HualongUsages() {
		if usage == value {
			return i
		}
	}
	return len(model.HualongUsages())
}

func jsonArrayContains(raw []byte, want string) bool {
	var values []string
	return json.Unmarshal(raw, &values) == nil && slicesContains(values, want)
}

func jsonArrayEmpty(raw []byte) bool {
	var values []any
	return json.Unmarshal(raw, &values) != nil || len(values) == 0
}

func slicesContains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
