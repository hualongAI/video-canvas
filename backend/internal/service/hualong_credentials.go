package service

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"gorm.io/datatypes"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
	"video-canvas/internal/repository"
)

// HualongCredentialRepo 是多凭据持久化的窄接口，实现在 repository 层。
type HualongCredentialRepo interface {
	// ListCredentials 返回当前用户保存的凭据引用。
	ListCredentials(ctx context.Context, userID uint64) ([]model.HualongCredential, error)
	// ListDefaults 返回当前用户已经设置的用途默认值。
	ListDefaults(ctx context.Context, userID uint64) ([]model.HualongCredentialDefault, error)
	// GetCredential 按用户与画布 ID 查询；不存在返回 repository.ErrNotFound。
	GetCredential(ctx context.Context, userID uint64, id string) (*model.HualongCredential, error)
	// GetCredentialBySecretName 按用户与 secret_name 查询，包含已软删除引用，用于已冻结任务重试。
	GetCredentialBySecretName(ctx context.Context, userID uint64, secretName string) (*model.HualongCredential, error)
	// UpsertCredential 保存待确认引用，但不设置用途或默认值。
	UpsertCredential(ctx context.Context, userID uint64, credential *model.HualongCredential) (*model.HualongCredential, error)
	// UpsertCredentialAndSetDefault 幂等保存凭据、合并用途并设置默认值。
	UpsertCredentialAndSetDefault(ctx context.Context, userID uint64, credential *model.HualongCredential, usage string) (*model.HualongCredential, error)
	// SetDefault 修改一个已有凭据的用途默认值。
	SetDefault(ctx context.Context, userID uint64, usage, credentialID string) error
	// DeleteCredentialReference 软删除画布引用，不删除加密 Key 或冻结任务所需 owner。
	DeleteCredentialReference(ctx context.Context, userID uint64, credentialID string) error
	// LegacyMigrated 判断旧单 Key 是否已经处理过迁移。
	LegacyMigrated(ctx context.Context, userID uint64) (bool, error)
	// MarkLegacyMigrated 幂等记录旧单 Key 迁移结果。
	MarkLegacyMigrated(ctx context.Context, userID uint64, secretSHA string, at time.Time) error
}

// HualongCredentialSecretReader 是凭据解密读取边界，由现有加密凭证服务实现。
type HualongCredentialSecretReader interface {
	// Get 解密读取指定凭证名；不存在返回底层未设置错误。
	Get(ctx context.Context, name string) (string, error)
	// SecretOwnedBy 验证不可变凭证名是否由该用户写入，不读取明文。
	SecretOwnedBy(ctx context.Context, name string, userID uint64) (bool, error)
}

// HualongCredentialSecretWriter 是凭据加密写入边界，由现有 AES-GCM 凭证服务实现。
type HualongCredentialSecretWriter interface {
	// SetSecret 加密保存指定名称的凭据。
	SetSecret(ctx context.Context, name, value string, userID uint64) error
}

// HualongSSOKey 是主站确认后交给画布保存的凭据元数据；Key 只用于立即加密。
type HualongSSOKey struct {
	Key          string
	ExternalID   string
	Name         string
	MaskedKey    string
	GroupIDs     []int64
	GroupNames   []string
	Usages       []string
	DefaultUsage string
}

// HualongCredentialService 管理本人多 Key、用途默认值和旧单 Key 迁移。
type HualongCredentialService struct {
	repo    HualongCredentialRepo
	secrets HualongCredentialSecretReader
	writer  HualongCredentialSecretWriter
	now     func() time.Time
}

// NewHualongCredentialService 创建多凭据服务；依赖只在 initialize 层组装。
func NewHualongCredentialService(repo HualongCredentialRepo, secrets HualongCredentialSecretReader, writer HualongCredentialSecretWriter) *HualongCredentialService {
	return &HualongCredentialService{repo: repo, secrets: secrets, writer: writer, now: time.Now}
}

// List 返回当前用户保存的全部凭据及 image/video/text 三个默认值。
// 首次读取时把旧单 Key 迁为待确认引用；client purpose 或旧界面不能证明实际用途，因此不设置默认值。
func (s *HualongCredentialService) List(ctx context.Context, userID uint64) (*model.HualongCredentialsView, error) {
	// 1. 校验登录身份，避免空用户读写共享记录。
	if userID == 0 {
		return nil, errcode.ErrUnauthorized
	}
	// 2. 旧单 Key 仅在尚未迁移时作为无用途引用进入；迁移失败必须显式返回，不能伪装成空配置。
	if err := s.migrateLegacyKey(ctx, userID); err != nil {
		return nil, err
	}
	// 3. 同时读取凭据和默认值，投影为固定 snake_case 契约。
	credentials, err := s.repo.ListCredentials(ctx, userID)
	if err != nil {
		return nil, err
	}
	defaults, err := s.repo.ListDefaults(ctx, userID)
	if err != nil {
		return nil, err
	}
	return buildHualongCredentialsView(credentials, defaults), nil
}

// SetDefault 校验用途和凭据归属后修改该用途的默认 Key，并返回最新完整视图。
func (s *HualongCredentialService) SetDefault(ctx context.Context, userID uint64, usage, credentialID string) (*model.HualongCredentialsView, error) {
	// 1. 用途必须属于冻结契约，凭据 ID 不能为空。
	normalized, ok := model.NormalizeHualongUsage(usage)
	if usage == "" || !ok {
		return nil, errcode.ErrHualongUsageInvalid
	}
	if strings.TrimSpace(credentialID) == "" {
		return nil, errcode.ErrInvalidParams.WithMsg("请选择要设为默认的 Key")
	}
	// 2. 仓储事务同时复核用户归属和该凭据是否支持用途，跨用户查询统一按不存在处理。
	if err := s.repo.SetDefault(ctx, userID, normalized, strings.TrimSpace(credentialID)); err != nil {
		if errors.Is(err, repository.ErrNotFound) {
			return nil, errcode.ErrHualongCredentialNotFound
		}
		return nil, err
	}
	return s.List(ctx, userID)
}

// Delete 软删除画布对该 Key 的引用并清除默认值，不撤销华龙 Key，也不删除已冻结任务所需的加密凭据。
func (s *HualongCredentialService) Delete(ctx context.Context, userID uint64, credentialID string) (*model.HualongCredentialsView, error) {
	// 1. 删除范围只按当前用户和画布 ID，避免枚举或跨用户删除。
	//    删除前先结算旧 alias 迁移状态，避免 StoreSSO 后尚未 List 时删掉引用又被下一次 List 迁回。
	if err := s.migrateLegacyKey(ctx, userID); err != nil {
		return nil, err
	}
	if err := s.repo.DeleteCredentialReference(ctx, userID, strings.TrimSpace(credentialID)); err != nil {
		if errors.Is(err, repository.ErrNotFound) {
			return nil, errcode.ErrHualongCredentialNotFound
		}
		return nil, err
	}
	// 2. 删除后返回同一稳定视图，前端不需要推断其他默认值是否受影响。
	return s.List(ctx, userID)
}

// StoreSSO 加密保存刚确认的本人 Key，把用途合并到同一凭据，并把该用途默认值指向它。
func (s *HualongCredentialService) StoreSSO(ctx context.Context, userID uint64, key HualongSSOKey) (*model.HualongCredentialView, error) {
	// 1. 规范用途和 Key；未知用途、空 Key 都必须在写密文前拒绝。
	defaultUsage, ok := model.NormalizeHualongUsage(key.DefaultUsage)
	if key.DefaultUsage == "" || !ok {
		return nil, errcode.ErrHualongUsageInvalid
	}
	key.Usages = append(key.Usages, defaultUsage)
	usages, err := normalizeHualongCredentialUsages(key.Usages)
	if err != nil || len(usages) == 0 {
		return nil, errcode.ErrHualongUsageInvalid
	}
	key.Key = strings.TrimSpace(key.Key)
	if userID == 0 || key.Key == "" {
		return nil, errcode.ErrInvalidParams.WithMsg("华龙 Key 不能为空")
	}
	// 2. 当前 alias 仍由网关兼容层维护；这里保存不可变版本名，供已提交任务长期读取。
	secretName := provider.UserGatewayVersionedSecretName(userID, key.Key)
	if s.writer == nil {
		return nil, errcode.ErrInternal.WithMsg("加密凭据写入未配置")
	}
	if err := s.writer.SetSecret(ctx, secretName, key.Key, userID); err != nil {
		return nil, errcode.ErrInternal.WithMsg("保存华龙 Key 失败，请重试")
	}
	// 3. 主站若返回稳定凭据 ID 就沿用它；旧接口没有 ID 时按 Key 指纹去重，同一把 Key 多用途不会生成多条记录。
	externalID := strings.TrimSpace(key.ExternalID)
	if externalID == "" {
		externalID = "key:" + secretFingerprint(key.Key)
	}
	row := &model.HualongCredential{
		ID:         newHualongCredentialID(),
		UserID:     userID,
		ExternalID: externalID,
		Name:       firstNonEmptyString(strings.TrimSpace(key.Name), "华龙 Key"),
		MaskedKey:  firstNonEmptyString(strings.TrimSpace(key.MaskedKey), maskHualongKey(key.Key)),
		SecretName: secretName,
		GroupIDs:   marshalJSON(key.GroupIDs),
		GroupNames: marshalJSON(key.GroupNames),
		Usages:     marshalJSON(usages),
	}
	// 4. 保存和设置默认值在同一用户级事务内完成；任一步失败都不会留下半个默认值。
	saved, err := s.repo.UpsertCredentialAndSetDefault(ctx, userID, row, defaultUsage)
	if err != nil {
		return nil, err
	}
	// 5. 新授权已经接管旧 alias；立即落迁移标记，避免之后删除引用时再次把旧 Key 迁回。
	sum := sha256.Sum256([]byte(key.Key))
	if err := s.repo.MarkLegacyMigrated(ctx, userID, hex.EncodeToString(sum[:]), s.now()); err != nil {
		return nil, err
	}
	defaults, err := s.repo.ListDefaults(ctx, userID)
	if err != nil {
		return nil, err
	}
	view := buildHualongCredentialsView([]model.HualongCredential{*saved}, defaults).Credentials[0]
	return &view, nil
}

// SnapshotSecret 冻结指定用途默认凭据的不可变 secret 名称；显式 ID 只允许当前用户且必须支持该用途。
func (s *HualongCredentialService) SnapshotSecret(ctx context.Context, userID uint64, usage, credentialID string) (string, error) {
	credential, err := s.credentialForUsage(ctx, userID, usage, credentialID)
	if err != nil {
		return "", err
	}
	return credential.SecretName, nil
}

// ResolveSecret 解密指定用途的默认凭据；找不到默认值或密文损坏都不会回退到其他 Key。
func (s *HualongCredentialService) ResolveSecret(ctx context.Context, userID uint64, usage, credentialID string) (string, error) {
	name, err := s.SnapshotSecret(ctx, userID, usage, credentialID)
	if err != nil {
		return "", err
	}
	key, err := s.secrets.Get(ctx, name)
	if err != nil || strings.TrimSpace(key) == "" {
		return "", errcode.ErrHualongCredentialUnavailable
	}
	return strings.TrimSpace(key), nil
}

// ResolveFrozenSecret 按用户与任务冻结的 secret_name 读取密文。
// 不依赖历史 user-gwkey 前缀；归属以该用户的凭据引用表为准，新版本化名称同样可用。
func (s *HualongCredentialService) ResolveFrozenSecret(ctx context.Context, userID uint64, secretName string) (string, error) {
	if userID == 0 || strings.TrimSpace(secretName) == "" {
		return "", errcode.ErrHualongCredentialUnavailable
	}
	ownedBySecret, err := s.secrets.SecretOwnedBy(ctx, secretName, userID)
	if err != nil {
		return "", err
	}
	if !ownedBySecret {
		if _, err := s.repo.GetCredentialBySecretName(ctx, userID, secretName); err != nil {
			if errors.Is(err, repository.ErrNotFound) {
				return "", errcode.ErrHualongCredentialUnavailable
			}
			return "", err
		}
	}
	key, err := s.secrets.Get(ctx, secretName)
	if err != nil || strings.TrimSpace(key) == "" {
		return "", errcode.ErrHualongCredentialUnavailable
	}
	return strings.TrimSpace(key), nil
}

func (s *HualongCredentialService) credentialForUsage(ctx context.Context, userID uint64, usage, credentialID string) (*model.HualongCredential, error) {
	normalized, ok := model.NormalizeHualongUsage(usage)
	if usage == "" || !ok || userID == 0 {
		return nil, errcode.ErrHualongUsageInvalid
	}
	id := strings.TrimSpace(credentialID)
	if id == "" {
		if err := s.migrateLegacyKey(ctx, userID); err != nil {
			return nil, err
		}
		defaults, err := s.repo.ListDefaults(ctx, userID)
		if err != nil {
			return nil, err
		}
		for _, item := range defaults {
			if item.Usage == normalized {
				id = item.CredentialID
				break
			}
		}
		if id == "" {
			return nil, errcode.ErrHualongCredentialMissing
		}
	}
	credential, err := s.repo.GetCredential(ctx, userID, id)
	if errors.Is(err, repository.ErrNotFound) {
		return nil, errcode.ErrHualongCredentialNotFound
	}
	if err != nil {
		return nil, err
	}
	if !jsonContainsString(credential.Usages, normalized) {
		return nil, errcode.ErrHualongCredentialUnavailable
	}
	return credential, nil
}

func (s *HualongCredentialService) migrateLegacyKey(ctx context.Context, userID uint64) error {
	migrated, err := s.repo.LegacyMigrated(ctx, userID)
	if err != nil || migrated {
		return err
	}
	credentials, err := s.repo.ListCredentials(ctx, userID)
	if err != nil {
		return err
	}
	if len(credentials) > 0 {
		return s.repo.MarkLegacyMigrated(ctx, userID, strings.Repeat("0", 64), s.now())
	}
	key, keyErr := s.secrets.Get(ctx, UserGatewaySecretName(userID))
	sum := sha256.Sum256([]byte(strings.TrimSpace(key)))
	if keyErr != nil && !errors.Is(keyErr, ErrAISecretNotSet) {
		return keyErr
	}
	if strings.TrimSpace(key) == "" {
		return s.repo.MarkLegacyMigrated(ctx, userID, hex.EncodeToString(sum[:]), s.now())
	}
	key = strings.TrimSpace(key)
	secretName := provider.UserGatewayVersionedSecretName(userID, key)
	if err := s.writer.SetSecret(ctx, secretName, key, userID); err != nil {
		return err
	}
	row := &model.HualongCredential{
		ID: newHualongCredentialID(), UserID: userID,
		ExternalID: "legacy:" + secretFingerprint(key),
		Name:       "历史华龙 Key（待确认用途）", MaskedKey: maskHualongKey(key), SecretName: secretName,
		GroupIDs: marshalJSON([]int64{}), GroupNames: marshalJSON([]string{}), Usages: marshalJSON([]string{}),
	}
	if _, err := s.repo.UpsertCredential(ctx, userID, row); err != nil {
		return err
	}
	return s.repo.MarkLegacyMigrated(ctx, userID, hex.EncodeToString(sum[:]), s.now())
}

func buildHualongCredentialsView(credentials []model.HualongCredential, defaults []model.HualongCredentialDefault) *model.HualongCredentialsView {
	defaultByUsage := make(map[string]string, len(defaults))
	for _, item := range defaults {
		defaultByUsage[item.Usage] = item.CredentialID
	}
	byID := make(map[string]int, len(credentials))
	out := &model.HualongCredentialsView{Credentials: make([]model.HualongCredentialView, 0, len(credentials)), Defaults: map[string]*string{}}
	for _, usage := range model.HualongUsages() {
		out.Defaults[usage] = nil
	}
	for i, credential := range credentials {
		item := model.HualongCredentialView{
			ID: credential.ID, Name: credential.Name, MaskedKey: credential.MaskedKey,
			GroupIDs: decodeInt64Array(credential.GroupIDs), GroupNames: decodeStringArray(credential.GroupNames),
			Usages: decodeStringArray(credential.Usages), DefaultFor: []string{},
		}
		out.Credentials = append(out.Credentials, item)
		byID[credential.ID] = i
	}
	for usage, credentialID := range defaultByUsage {
		if index, ok := byID[credentialID]; ok {
			id := credentialID
			out.Defaults[usage] = &id
			out.Credentials[index].DefaultFor = append(out.Credentials[index].DefaultFor, usage)
		}
	}
	for i := range out.Credentials {
		out.Credentials[i].DefaultFor = sortHualongUsages(out.Credentials[i].DefaultFor)
	}
	return out
}

func normalizeHualongCredentialUsages(values []string) ([]string, error) {
	seen := make(map[string]bool, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		normalized, ok := model.NormalizeHualongUsage(value)
		if !ok || value == "" {
			return nil, errcode.ErrHualongUsageInvalid
		}
		if !seen[normalized] {
			seen[normalized] = true
			out = append(out, normalized)
		}
	}
	return sortHualongUsages(out), nil
}

func sortHualongUsages(values []string) []string {
	order := map[string]int{}
	for i, usage := range model.HualongUsages() {
		order[usage] = i
	}
	for i := 1; i < len(values); i++ {
		for j := i; j > 0 && order[values[j]] < order[values[j-1]]; j-- {
			values[j], values[j-1] = values[j-1], values[j]
		}
	}
	return values
}

func decodeStringArray(raw []byte) []string {
	var values []string
	if json.Unmarshal(raw, &values) != nil || values == nil {
		return []string{}
	}
	return values
}

func decodeInt64Array(raw []byte) []int64 {
	var values []int64
	if json.Unmarshal(raw, &values) != nil || values == nil {
		return []int64{}
	}
	return values
}

func jsonContainsString(raw []byte, want string) bool {
	for _, value := range decodeStringArray(raw) {
		if value == want {
			return true
		}
	}
	return false
}

func marshalJSON(value any) datatypes.JSON {
	bz, _ := json.Marshal(value)
	return datatypes.JSON(bz)
}

func maskHualongKey(key string) string {
	key = strings.TrimSpace(key)
	if len(key) <= 4 {
		return "****"
	}
	prefix := ""
	if strings.HasPrefix(key, "sk-") {
		prefix = "sk-"
	}
	return prefix + "****" + key[len(key)-4:]
}

func secretFingerprint(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:8])
}

func newHualongCredentialID() string {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("hcred_%d", time.Now().UnixNano())
	}
	return "hcred_" + hex.EncodeToString(raw[:])
}

func firstNonEmptyString(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}
