package repository

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/configbody"
)

// AIConfigRepository 是 AI 配置（模型 / 凭证）的数据访问。
// 指针表（ai_models）记录上下架、排序和“配置在哪一行”，配置正文在 ai_config_revisions 里，
// 每个模型只有一行（没有版本历史）；保存在事务里完成。插件与渠道不走 revision，见 AIPluginRepository / AIChannelRepository。
type AIConfigRepository struct {
	db *gorm.DB
}

// NewAIConfigRepository 创建 AI 配置仓储。
func NewAIConfigRepository(db *gorm.DB) *AIConfigRepository {
	return &AIConfigRepository{db: db}
}

// ConfigPointer 标识一个配置目标（目前只有模型），并携带要同步到指针表的冗余字段。
type ConfigPointer struct {
	Target string // model.ConfigTargetModel
	Key    string
	Kind   string // 模型种类
}

// SaveModelInput 保存模型配置的参数。
type SaveModelInput struct {
	CreateOnly      bool // 并发新建由唯一索引拒绝同 key，不覆盖既有配置。
	BaseSHA256      string
	ExpectedEnabled *bool
	Enabled         *bool
	Audit           *model.AIAuditLog
	Pointer         ConfigPointer
	Body            []byte
	CreatedBy       uint64
	Note            string
	// InitialEnabled / InitialSort 只在 model 指针行首次创建时使用；
	// 之后上下架与排序只由管理接口修改，不受正文影响。
	InitialEnabled bool
	InitialSort    int
}

// PublishedModel 是一个模型的配置（指针行 + 配置正文）。
type PublishedModel struct {
	Key        string
	Kind       string
	Enabled    bool
	Sort       int
	RevisionID uint64
	RevisionNo int
	Body       model.JSONText
}

// SaveModel 保存模型配置：在事务里 upsert 指针行（同时锁住该行，串行化同一模型的并发保存）→
// 已有配置行就原地覆盖正文，没有就插入一行并让指针指向它。每个模型始终只有一份配置，没有版本历史；
// 配置是否对用户可见只看指针行的 enabled。
func (r *AIConfigRepository) SaveModel(ctx context.Context, in SaveModelInput) (*model.AIConfigRevision, error) {
	var rev *model.AIConfigRevision
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var err error
		rev, err = saveModelTx(tx, in)
		return err
	})
	if err != nil {
		return nil, err
	}
	return rev, nil
}

// saveModelTx 在调用方已开启的事务里保存模型配置；目录同步事务复用同一套锁行与正文覆盖逻辑。
func saveModelTx(tx *gorm.DB, in SaveModelInput) (*model.AIConfigRevision, error) {
	if err := upsertPointer(tx, in); err != nil {
		return nil, err
	}
	var ptr model.AIModel
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&ptr, "key = ?", in.Pointer.Key).Error; err != nil {
		return nil, err
	}
	if replayed, rev, err := replayModelAudit(tx, in, &ptr); replayed || err != nil {
		return rev, err
	}
	if err := checkModelSaveConflict(tx, in, &ptr); err != nil {
		return nil, err
	}
	if err := updateModelEnabledAndAudit(tx, in, &ptr); err != nil {
		return nil, err
	}
	return writeModelRevision(tx, in, &ptr)
}

// replayModelAudit 在助手重放时返回原审计对应的正文；命中时不再重复写库。
func replayModelAudit(tx *gorm.DB, in SaveModelInput, ptr *model.AIModel) (bool, *model.AIConfigRevision, error) {
	if in.Audit != nil {
		var prior model.AIAuditLog
		var detail map[string]any
		if err := json.Unmarshal(in.Audit.DetailJSON, &detail); err != nil {
			return false, nil, err
		}
		err := tx.Where("action = ? AND target_key = ? AND detail_json->>'approval_id' = ? AND detail_json->>'index' = ?", model.AuditModelUpdate, in.Pointer.Key, detail["approval_id"], fmt.Sprint(detail["index"])).First(&prior).Error
		if err == nil {
			in.Audit.ID = prior.ID
			var found model.AIConfigRevision
			if err := tx.First(&found, *ptr.PublishedRevisionID).Error; err != nil {
				return true, nil, err
			}
			return true, &found, nil
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return true, nil, err
		}
	}
	return false, nil, nil
}

// checkModelSaveConflict 在持有模型行锁时比对助手审批快照与人工启停状态，防止人工保存穿过 SHA 检查。
func checkModelSaveConflict(tx *gorm.DB, in SaveModelInput, ptr *model.AIModel) error {
	if in.BaseSHA256 == "" {
		return nil
	}
	if ptr.PublishedRevisionID == nil {
		return ErrRevisionConflict
	}
	var current model.AIConfigRevision
	if err := tx.First(&current, *ptr.PublishedRevisionID).Error; err != nil {
		return err
	}
	if configbody.ModelSHA256(current.BodyJSON, ptr.Enabled) != in.BaseSHA256 ||
		(in.ExpectedEnabled != nil && *in.ExpectedEnabled != ptr.Enabled) {
		return ErrRevisionConflict
	}
	return nil
}

// updateModelEnabledAndAudit 在同一事务里更新启停状态并写入助手审计。
func updateModelEnabledAndAudit(tx *gorm.DB, in SaveModelInput, ptr *model.AIModel) error {
	if in.Enabled != nil {
		if err := tx.Model(ptr).Update("enabled", *in.Enabled).Error; err != nil {
			return err
		}
	}
	if in.Audit != nil {
		return tx.Create(in.Audit).Error
	}
	return nil
}

// writeModelRevision 原地覆盖已发布的模型正文，首次保存时插入唯一配置行并回填指针。
func writeModelRevision(tx *gorm.DB, in SaveModelInput, ptr *model.AIModel) (*model.AIConfigRevision, error) {
	if ptr.PublishedRevisionID != nil {
		var cur model.AIConfigRevision
		if err := tx.First(&cur, *ptr.PublishedRevisionID).Error; err == nil {
			cur.BodyJSON, cur.CreatedBy, cur.Note = model.JSONText(in.Body), in.CreatedBy, in.Note
			if err := tx.Model(&cur).Select("body_json", "created_by", "note").Updates(&cur).Error; err != nil {
				return nil, err
			}
			return &cur, nil
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
	}
	n := &model.AIConfigRevision{
		Target:     in.Pointer.Target,
		TargetKey:  in.Pointer.Key,
		RevisionNo: 1,
		BodyJSON:   model.JSONText(in.Body),
		Status:     model.RevisionPublished,
		CreatedBy:  in.CreatedBy,
		Note:       in.Note,
	}
	if err := tx.Create(n).Error; err != nil {
		return nil, err
	}
	if err := tx.Model(&model.AIModel{}).Where("key = ?", in.Pointer.Key).
		Update("published_revision_id", n.ID).Error; err != nil {
		return nil, err
	}
	return n, nil
}

// upsertPointer 创建或更新模型指针行；冲突更新会锁住已有行直到事务结束。
func upsertPointer(tx *gorm.DB, in SaveModelInput) error {
	p := in.Pointer
	sort := in.InitialSort
	if sort == 0 {
		sort = 100
	}
	row := &model.AIModel{Key: p.Key, Kind: p.Kind, Enabled: in.InitialEnabled, Sort: sort}
	if in.CreateOnly {
		return translate(tx.Create(row).Error)
	}
	return tx.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "key"}},
		DoUpdates: clause.AssignmentColumns([]string{"kind", "updated_at"}),
	}).Create(row).Error
}

// GetModelConfig 返回模型的配置（含正文）；模型不存在或还没有配置返回 ErrNotFound。
func (r *AIConfigRepository) GetModelConfig(ctx context.Context, key string) (*model.AIConfigRevision, error) {
	var m model.AIModel
	if err := r.db.WithContext(ctx).First(&m, "key = ?", key).Error; err != nil {
		return nil, translate(err)
	}
	if m.PublishedRevisionID == nil {
		return nil, ErrNotFound
	}
	var rev model.AIConfigRevision
	if err := r.db.WithContext(ctx).First(&rev, *m.PublishedRevisionID).Error; err != nil {
		return nil, translate(err)
	}
	return &rev, nil
}

// ListModelConfigs 返回所有模型的配置（含正文），按 key 升序，供列表页取展示名与渠道。
func (r *AIConfigRepository) ListModelConfigs(ctx context.Context) ([]model.AIConfigRevision, error) {
	var list []model.AIConfigRevision
	err := r.db.WithContext(ctx).Table("ai_config_revisions AS r").
		Select("r.*").
		Joins("JOIN ai_models AS m ON m.published_revision_id = r.id").
		Order("r.target_key ASC").Scan(&list).Error
	return list, err
}

// GetModelPointer 返回模型指针行；不存在返回 ErrNotFound。
func (r *AIConfigRepository) GetModelPointer(ctx context.Context, key string) (*model.AIModel, error) {
	var m model.AIModel
	if err := r.db.WithContext(ctx).First(&m, "key = ?", key).Error; err != nil {
		return nil, translate(err)
	}
	return &m, nil
}

// ListModelPointers 返回所有模型指针行，按 sort、key 升序。
func (r *AIConfigRepository) ListModelPointers(ctx context.Context) ([]model.AIModel, error) {
	var list []model.AIModel
	err := r.db.WithContext(ctx).Order("sort ASC, key ASC").Find(&list).Error
	return list, err
}

// SetModelEnabled 上架 / 下架模型；模型不存在返回 ErrNotFound。
func (r *AIConfigRepository) SetModelEnabled(ctx context.Context, key string, enabled bool) error {
	return r.updateModelPointer(ctx, key, map[string]any{"enabled": enabled, "updated_at": time.Now()})
}

// SetModelSort 修改模型排序值（升序排列）；模型不存在返回 ErrNotFound。
func (r *AIConfigRepository) SetModelSort(ctx context.Context, key string, sort int) error {
	return r.updateModelPointer(ctx, key, map[string]any{"sort": sort, "updated_at": time.Now()})
}

func (r *AIConfigRepository) updateModelPointer(ctx context.Context, key string, fields map[string]any) error {
	res := r.db.WithContext(ctx).Model(&model.AIModel{}).Where("key = ?", key).Updates(fields)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

// LoadModels 一次取出所有模型的配置（含未启用的，是否可见由 enabled 决定），按 sort、key 升序。
func (r *AIConfigRepository) LoadModels(ctx context.Context) ([]PublishedModel, error) {
	var list []PublishedModel
	err := r.db.WithContext(ctx).Table("ai_models AS m").
		Select("m.key AS key, m.kind AS kind, m.enabled AS enabled, m.sort AS sort, " +
			"r.id AS revision_id, r.revision_no AS revision_no, r.body_json AS body").
		Joins("JOIN ai_config_revisions AS r ON r.id = m.published_revision_id").
		Order("m.sort ASC, m.key ASC").Scan(&list).Error
	return list, err
}

// UpsertSecret 写入或覆盖凭证密文（只写；按 name 冲突更新）。
func (r *AIConfigRepository) UpsertSecret(ctx context.Context, s *model.AISecret) error {
	return r.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "name"}},
		DoUpdates: clause.AssignmentColumns([]string{"ciphertext", "nonce", "key_version", "updated_by", "updated_at"}),
	}).Create(s).Error
}

// DeleteSecret 删除凭证；凭证不存在也算成功（幂等）。
func (r *AIConfigRepository) DeleteSecret(ctx context.Context, name string) error {
	return r.db.WithContext(ctx).Where("name = ?", name).Delete(&model.AISecret{}).Error
}

// GetSecret 读取凭证（含密文，仅供解密使用）；不存在返回 ErrNotFound。
func (r *AIConfigRepository) GetSecret(ctx context.Context, name string) (*model.AISecret, error) {
	var s model.AISecret
	if err := r.db.WithContext(ctx).First(&s, "name = ?", name).Error; err != nil {
		return nil, translate(err)
	}
	return &s, nil
}

// ListSecrets 列出所有已设置的凭证元信息，不读取密文和 nonce，按 name 升序。
func (r *AIConfigRepository) ListSecrets(ctx context.Context) ([]model.AISecret, error) {
	var list []model.AISecret
	err := r.db.WithContext(ctx).Select("name, key_version, updated_by, updated_at").Order("name ASC").Find(&list).Error
	return list, err
}

// DeleteModel 在一个事务里硬删除模型：锁住指针行（FOR UPDATE，与保存串行）→ 锁内仍是上架状态返回 ErrInUse →
// 删除该模型的全部 revision（target=model、target_key=key）→ 删除指针行。指针行不存在返回 ErrNotFound。
// 删除后同名 key 可以重新新建，revision_no 从 1 开始（旧 revision 已不在，不会撞 uk_rev_target_no）。
func (r *AIConfigRepository) DeleteModel(ctx context.Context, key string) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		return deleteModelTx(tx, key)
	})
}

// deleteModelTx 在调用方已开启的事务里硬删除未启用模型：锁住指针行并复查启停，再删配置行与指针行。
func deleteModelTx(tx *gorm.DB, key string) error {
	var m model.AIModel
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&m, "key = ?", key).Error; err != nil {
		return translate(err)
	}
	if m.Enabled {
		return ErrInUse
	}
	if err := tx.Where("target = ? AND target_key = ?", model.ConfigTargetModel, key).
		Delete(&model.AIConfigRevision{}).Error; err != nil {
		return err
	}
	return tx.Where("key = ?", key).Delete(&model.AIModel{}).Error
}
