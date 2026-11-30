package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/datatypes"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/repository"
	"video-canvas/internal/service"
	"video-canvas/internal/service/aiconfigfake"
)

type credentialMemoryRepo struct {
	mu               sync.Mutex
	items            map[string]*model.HualongCredential
	deleted          map[string]*model.HualongCredential
	defaults         map[string]map[string]string
	migrated         map[uint64]bool
	failDefaultsOnce bool
}

func newCredentialMemoryRepo() *credentialMemoryRepo {
	return &credentialMemoryRepo{
		items: map[string]*model.HualongCredential{}, deleted: map[string]*model.HualongCredential{},
		defaults: map[string]map[string]string{},
		migrated: map[uint64]bool{},
	}
}

func (r *credentialMemoryRepo) ListCredentials(_ context.Context, userID uint64) ([]model.HualongCredential, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := []model.HualongCredential{}
	for _, item := range r.items {
		if item.UserID == userID {
			out = append(out, *item)
		}
	}
	return out, nil
}

func (r *credentialMemoryRepo) ListDefaults(_ context.Context, userID uint64) ([]model.HualongCredentialDefault, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.failDefaultsOnce {
		r.failDefaultsOnce = false
		return nil, errors.New("defaults temporarily unavailable")
	}
	out := []model.HualongCredentialDefault{}
	for usage, id := range r.defaults[itoaTest(userID)] {
		out = append(out, model.HualongCredentialDefault{UserID: userID, Usage: usage, CredentialID: id})
	}
	return out, nil
}

func (r *credentialMemoryRepo) GetCredential(_ context.Context, userID uint64, id string) (*model.HualongCredential, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	item := r.items[id]
	if item == nil || item.UserID != userID {
		return nil, repository.ErrNotFound
	}
	result := *item
	return &result, nil
}

func (r *credentialMemoryRepo) GetCredentialBySecretName(_ context.Context, userID uint64, secretName string) (*model.HualongCredential, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, item := range r.items {
		if item.UserID == userID && item.SecretName == secretName {
			result := *item
			return &result, nil
		}
	}
	for _, item := range r.deleted {
		if item.UserID == userID && item.SecretName == secretName {
			result := *item
			return &result, nil
		}
	}
	return nil, repository.ErrNotFound
}

func (r *credentialMemoryRepo) UpsertCredential(_ context.Context, userID uint64, credential *model.HualongCredential) (*model.HualongCredential, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, item := range r.items {
		if item.UserID == userID && item.ExternalID == credential.ExternalID {
			result := *item
			return &result, nil
		}
	}
	for id, item := range r.deleted {
		if item.UserID == userID && item.ExternalID == credential.ExternalID {
			delete(r.deleted, id)
			result := *item
			result.Name = credential.Name
			result.MaskedKey = credential.MaskedKey
			result.SecretName = credential.SecretName
			r.items[id] = &result
			return &result, nil
		}
	}
	result := *credential
	result.UserID = userID
	r.items[result.ID] = &result
	return &result, nil
}

func (r *credentialMemoryRepo) UpsertCredentialAndSetDefault(_ context.Context, userID uint64, credential *model.HualongCredential, usage string) (*model.HualongCredential, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	var existing *model.HualongCredential
	for _, item := range r.items {
		if item.UserID == userID && item.ExternalID == credential.ExternalID {
			existing = item
			break
		}
	}
	if existing == nil {
		for id, item := range r.deleted {
			if item.UserID == userID && item.ExternalID == credential.ExternalID {
				delete(r.deleted, id)
				result := *item
				result.Name = credential.Name
				result.MaskedKey = credential.MaskedKey
				result.SecretName = credential.SecretName
				r.items[id] = &result
				existing = &result
				break
			}
		}
	}
	if existing == nil {
		result := *credential
		result.UserID = userID
		result.Usages = mergeUsageForTest(result.Usages, usage)
		existing = &result
		r.items[result.ID] = existing
	} else {
		existing.Usages = mergeUsageForTest(existing.Usages, usage)
		existing.Name = credential.Name
		existing.MaskedKey = credential.MaskedKey
		existing.SecretName = credential.SecretName
	}
	if r.defaults[itoaTest(userID)] == nil {
		r.defaults[itoaTest(userID)] = map[string]string{}
	}
	r.defaults[itoaTest(userID)][usage] = existing.ID
	result := *existing
	return &result, nil
}

func (r *credentialMemoryRepo) SetDefault(_ context.Context, userID uint64, usage, credentialID string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	item := r.items[credentialID]
	if item == nil || item.UserID != userID || !usageJSONContains(item.Usages, usage) {
		return repository.ErrNotFound
	}
	if r.defaults[itoaTest(userID)] == nil {
		r.defaults[itoaTest(userID)] = map[string]string{}
	}
	r.defaults[itoaTest(userID)][usage] = credentialID
	return nil
}

func (r *credentialMemoryRepo) DeleteCredentialReference(_ context.Context, userID uint64, credentialID string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	item := r.items[credentialID]
	if item == nil || item.UserID != userID {
		return repository.ErrNotFound
	}
	r.deleted[credentialID] = item
	delete(r.items, credentialID)
	for usage, id := range r.defaults[itoaTest(userID)] {
		if id == credentialID {
			delete(r.defaults[itoaTest(userID)], usage)
		}
	}
	return nil
}

func (r *credentialMemoryRepo) LegacyMigrated(_ context.Context, userID uint64) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.migrated[userID], nil
}

func (r *credentialMemoryRepo) MarkLegacyMigrated(_ context.Context, userID uint64, _ string, _ time.Time) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.migrated[userID] = true
	return nil
}

type credentialSecrets map[string]string

func (s credentialSecrets) Get(_ context.Context, name string) (string, error) {
	if value := s[name]; value != "" {
		return value, nil
	}
	return "", service.ErrAISecretNotSet
}

func (s credentialSecrets) SecretOwnedBy(_ context.Context, name string, userID uint64) (bool, error) {
	if _, ok := s[name]; !ok {
		return false, nil
	}
	user := strconv.FormatUint(userID, 10)
	return strings.HasPrefix(name, "user-gwkey:"+user+":") ||
		strings.HasPrefix(name, "hcred:v2:user:"+user+":"), nil
}

func (s credentialSecrets) SetSecret(_ context.Context, name, value string, _ uint64) error {
	s[name] = value
	return nil
}

func TestHualongCredentialServiceResolvesNewVersionedSecretByOwner(t *testing.T) {
	repo, secrets := newCredentialMemoryRepo(), credentialSecrets{"hcred:v2:user:7:text": "new-secret"}
	repo.items["cred-1"] = &model.HualongCredential{
		ID: "cred-1", UserID: 7, SecretName: "hcred:v2:user:7:text",
		Usages: datatypes.JSON([]byte(`["text"]`)),
	}
	svc := service.NewHualongCredentialService(repo, secrets, secrets)

	got, err := svc.ResolveFrozenSecret(context.Background(), 7, "hcred:v2:user:7:text")
	if err != nil || got != "new-secret" {
		t.Fatalf("新版本化凭据应按 owner 解析：key=%q err=%v", got, err)
	}
	if _, err := svc.ResolveFrozenSecret(context.Background(), 8, "hcred:v2:user:7:text"); err == nil {
		t.Fatal("其他用户不能读取该冻结凭据")
	}
}

func TestHualongCredentialServiceResolvesFrozenSecretAfterReferenceDelete(t *testing.T) {
	repo, secrets := newCredentialMemoryRepo(), credentialSecrets{"hcred:v2:user:7:image": "frozen-image-secret"}
	repo.items["cred-frozen"] = &model.HualongCredential{
		ID: "cred-frozen", UserID: 7, ExternalID: "main-frozen",
		SecretName: "hcred:v2:user:7:image", Usages: datatypes.JSON([]byte(`["image"]`)),
	}
	svc := service.NewHualongCredentialService(repo, secrets, secrets)
	ctx := context.Background()

	if err := repo.DeleteCredentialReference(ctx, 7, "cred-frozen"); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.GetCredential(ctx, 7, "cred-frozen"); !errors.Is(err, repository.ErrNotFound) {
		t.Fatalf("普通凭据查询应隐藏已删除引用：%v", err)
	}
	got, err := svc.ResolveFrozenSecret(ctx, 7, "hcred:v2:user:7:image")
	if err != nil || got != "frozen-image-secret" {
		t.Fatalf("已冻结 pending 任务必须仍能使用原 Key：key=%q err=%v", got, err)
	}
	if _, err := svc.ResolveFrozenSecret(ctx, 8, "hcred:v2:user:7:image"); err == nil {
		t.Fatal("其他用户不能借软删除 owner 读取冻结 Key")
	}
}

func TestHualongCredentialServiceResolvesOldFrozenSecretAfterKeyRotation(t *testing.T) {
	credRepo := newCredentialMemoryRepo()
	secretRepo := aiconfigfake.NewMemRepo()
	secretSvc := service.NewAIConfigService(secretRepo, secretRepo, secretRepo, "test-master-key")
	svc := service.NewHualongCredentialService(credRepo, secretSvc, secretSvc)
	ctx := context.Background()

	first, err := svc.StoreSSO(ctx, 7, service.HualongSSOKey{
		Key: "old-image-key", ExternalID: "stable-main-id",
		Usages: []string{model.HualongUsageImage}, DefaultUsage: model.HualongUsageImage,
	})
	if err != nil {
		t.Fatal(err)
	}
	oldRow, err := credRepo.GetCredential(ctx, 7, first.ID)
	if err != nil {
		t.Fatal(err)
	}
	oldSecretName := oldRow.SecretName

	second, err := svc.StoreSSO(ctx, 7, service.HualongSSOKey{
		Key: "rotated-image-key", ExternalID: "stable-main-id",
		Usages: []string{model.HualongUsageImage}, DefaultUsage: model.HualongUsageImage,
	})
	if err != nil {
		t.Fatal(err)
	}
	if second.ID != first.ID {
		t.Fatalf("同 external_id 轮换应保留画布凭据 ID：first=%s second=%s", first.ID, second.ID)
	}
	got, err := svc.ResolveFrozenSecret(ctx, 7, oldSecretName)
	if err != nil || got != "old-image-key" {
		t.Fatalf("轮换后旧任务仍应解析旧版本 Key：key=%q secret=%q err=%v", got, oldSecretName, err)
	}
	if _, err := svc.ResolveFrozenSecret(ctx, 8, oldSecretName); err == nil {
		t.Fatal("其他用户不能读取轮换后的旧冻结 Key")
	}
}

func TestHualongCredentialServiceResolvesOldFrozenSecretAfterDefaultSwitch(t *testing.T) {
	credRepo := newCredentialMemoryRepo()
	secretRepo := aiconfigfake.NewMemRepo()
	secretSvc := service.NewAIConfigService(secretRepo, secretRepo, secretRepo, "test-master-key")
	svc := service.NewHualongCredentialService(credRepo, secretSvc, secretSvc)
	ctx := context.Background()

	first, err := svc.StoreSSO(ctx, 7, service.HualongSSOKey{
		Key: "first-image-key", ExternalID: "first-main-id",
		Usages: []string{model.HualongUsageImage}, DefaultUsage: model.HualongUsageImage,
	})
	if err != nil {
		t.Fatal(err)
	}
	firstRow, err := credRepo.GetCredential(ctx, 7, first.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.StoreSSO(ctx, 7, service.HualongSSOKey{
		Key: "second-image-key", ExternalID: "second-main-id",
		Usages: []string{model.HualongUsageImage}, DefaultUsage: model.HualongUsageImage,
	}); err != nil {
		t.Fatal(err)
	}
	if got, err := svc.ResolveSecret(ctx, 7, model.HualongUsageImage, ""); err != nil || got != "second-image-key" {
		t.Fatalf("图片默认值应切换到新 Key：key=%q err=%v", got, err)
	}
	if got, err := svc.ResolveFrozenSecret(ctx, 7, firstRow.SecretName); err != nil || got != "first-image-key" {
		t.Fatalf("切换默认值后旧任务仍应使用冻结 Key：key=%q err=%v", got, err)
	}
}

func TestHualongCredentialServiceSeparatesDefaultsAndKeepsEncryptedSecretAfterDelete(t *testing.T) {
	repo, secrets := newCredentialMemoryRepo(), credentialSecrets{}
	svc := service.NewHualongCredentialService(repo, secrets, secrets)
	ctx := context.Background()

	image, err := svc.StoreSSO(ctx, 7, service.HualongSSOKey{
		Key: "image-secret", ExternalID: "main-image", Name: "图片 Key", MaskedKey: "sk-****mage",
		GroupIDs: []int64{25}, GroupNames: []string{"生图"}, Usages: []string{"image"}, DefaultUsage: "image",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.StoreSSO(ctx, 7, service.HualongSSOKey{
		Key: "image-secret", ExternalID: "main-image", Name: "图片 Key", MaskedKey: "sk-****mage",
		GroupIDs: []int64{25}, GroupNames: []string{"生图"}, Usages: []string{"image", "video"}, DefaultUsage: "video",
	}); err != nil {
		t.Fatal(err)
	}
	text, err := svc.StoreSSO(ctx, 7, service.HualongSSOKey{
		Key: "text-secret", ExternalID: "main-text", Name: "文字 Key", MaskedKey: "sk-****text",
		Usages: []string{"text"}, DefaultUsage: "text",
	})
	if err != nil {
		t.Fatal(err)
	}

	view, err := svc.List(ctx, 7)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Credentials) != 2 || view.Defaults["image"] == nil || view.Defaults["video"] == nil || view.Defaults["text"] == nil {
		t.Fatalf("三个默认值或凭据数量不对: %+v", view)
	}
	if *view.Defaults["image"] != image.ID || *view.Defaults["video"] != image.ID || *view.Defaults["text"] != text.ID {
		t.Fatalf("默认值未按用途独立保存: %+v", view.Defaults)
	}
	for _, item := range view.Credentials {
		if item.ID == image.ID && (len(item.Usages) != 2 || len(item.DefaultFor) != 2) {
			t.Fatalf("同一 Key 的两用途未合并: %+v", item)
		}
	}

	if _, err := svc.Delete(ctx, 7, image.ID); err != nil {
		t.Fatal(err)
	}
	view, err = svc.List(ctx, 7)
	if err != nil {
		t.Fatal(err)
	}
	if view.Defaults["image"] != nil || view.Defaults["video"] != nil || len(view.Credentials) != 1 {
		t.Fatalf("删除后只应移除画布引用: %+v", view)
	}
	for _, value := range secrets {
		if value == "image-secret" {
			return
		}
	}
	t.Fatal("删除画布引用不能删除历史任务所需加密 Key")
}

func TestHualongCredentialServiceLegacyMigrationIsPendingAndDoesNotResurrect(t *testing.T) {
	repo := newCredentialMemoryRepo()
	secrets := credentialSecrets{service.UserGatewaySecretName(8): "legacy-secret"}
	svc := service.NewHualongCredentialService(repo, secrets, secrets)
	ctx := context.Background()

	view, err := svc.List(ctx, 8)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Credentials) != 1 || len(view.Credentials[0].Usages) != 0 ||
		view.Defaults["video"] != nil || view.Defaults["image"] != nil || view.Defaults["text"] != nil {
		t.Fatalf("旧单 Key 只能迁为无用途、无默认的待确认引用: %+v", view)
	}
	if view.Credentials[0].Name != "历史华龙 Key（待确认用途）" {
		t.Fatalf("旧 Key 显示名必须中性: %+v", view.Credentials[0])
	}
	legacy := view.Credentials[0]
	if _, err := svc.Delete(ctx, 8, legacy.ID); err != nil {
		t.Fatal(err)
	}
	view, err = svc.List(ctx, 8)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Credentials) != 0 || view.Defaults["video"] != nil {
		t.Fatalf("用户删除后不得从旧 alias 自动复活: %+v", view)
	}
}

func TestHualongCredentialServiceStoreThenDeleteWithoutListDoesNotResurrectAlias(t *testing.T) {
	repo := newCredentialMemoryRepo()
	secrets := credentialSecrets{service.UserGatewaySecretName(12): "old-alias-secret"}
	svc := service.NewHualongCredentialService(repo, secrets, secrets)
	ctx := context.Background()
	created, err := svc.StoreSSO(ctx, 12, service.HualongSSOKey{
		Key: "new-sso-secret", ExternalID: "main-new", Usages: []string{"image"}, DefaultUsage: "image",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Delete(ctx, 12, created.ID); err != nil {
		t.Fatal(err)
	}
	view, err := svc.List(ctx, 12)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Credentials) != 0 || view.Defaults["image"] != nil || view.Defaults["video"] != nil || view.Defaults["text"] != nil {
		t.Fatalf("StoreSSO→Delete 后旧 alias 不得复活为 pending: %+v", view)
	}
}

type credentialFaultSecrets struct {
	credentialSecrets
	err error
}

func (s *credentialFaultSecrets) Get(_ context.Context, _ string) (string, error) {
	if s.err != nil {
		return "", s.err
	}
	return s.credentialSecrets.Get(context.Background(), service.UserGatewaySecretName(10))
}

func TestHualongCredentialServiceDoesNotPinTransientLegacyReadError(t *testing.T) {
	repo := newCredentialMemoryRepo()
	secrets := &credentialFaultSecrets{
		credentialSecrets: credentialSecrets{service.UserGatewaySecretName(10): "legacy-secret"},
		err:               errors.New("decrypt temporarily unavailable"),
	}
	svc := service.NewHualongCredentialService(repo, secrets, secrets)
	if _, err := svc.List(context.Background(), 10); err == nil {
		t.Fatal("真实解密错误必须返回，不能当成无 Key")
	}
	if repo.migrated[10] {
		t.Fatal("临时读取失败不能写迁移标记")
	}
	secrets.err = nil
	view, err := svc.List(context.Background(), 10)
	if err != nil || len(view.Credentials) != 1 || !repo.migrated[10] {
		t.Fatalf("错误恢复后应可重试迁移: view=%+v migrated=%v err=%v", view, repo.migrated[10], err)
	}
}

func TestHualongCredentialServiceDoesNotFallbackAcrossUsage(t *testing.T) {
	repo := newCredentialMemoryRepo()
	secrets := credentialSecrets{service.UserGatewaySecretName(9): "legacy-secret"}
	svc := service.NewHualongCredentialService(repo, secrets, secrets)
	ctx := context.Background()
	if _, err := svc.StoreSSO(ctx, 9, service.HualongSSOKey{
		Key: "image-only", ExternalID: "image", Usages: []string{"image"}, DefaultUsage: "image",
	}); err != nil {
		t.Fatal(err)
	}
	if got, err := svc.ResolveSecret(ctx, 9, "image", ""); err != nil || got != "image-only" {
		t.Fatalf("图片用途应读取图片默认: %q %v", got, err)
	}
	if key, err := svc.ResolveSecret(ctx, 9, "text", ""); err == nil || key != "" || codeOf(err) != errcode.ErrHualongCredentialMissing.Code {
		t.Fatalf("文字用途缺默认时必须失败关闭且不能回落 alias: %q %v", key, err)
	}
}

func TestHualongCredentialServiceStoresOnlyEncryptedKeyMaterial(t *testing.T) {
	secretRepo := aiconfigfake.NewMemRepo()
	encrypted := service.NewAIConfigService(secretRepo, secretRepo, secretRepo, "test-master-key")
	repo := newCredentialMemoryRepo()
	svc := service.NewHualongCredentialService(repo, encrypted, encrypted)
	plain := "sk-private-plain-credential"
	if _, err := svc.StoreSSO(context.Background(), 13, service.HualongSSOKey{
		Key: plain, ExternalID: "13", Usages: []string{"video"}, DefaultUsage: "video",
	}); err != nil {
		t.Fatal(err)
	}
	items, err := repo.ListCredentials(context.Background(), 13)
	if err != nil || len(items) != 1 {
		t.Fatalf("凭据元数据异常: items=%+v err=%v", items, err)
	}
	if items[0].SecretName == plain || strings.Contains(string(items[0].Usages), plain) {
		t.Fatal("元数据表不能保存明文 Key")
	}
	row := secretRepo.Secrets[items[0].SecretName]
	if row == nil || len(row.Ciphertext) == 0 || strings.Contains(string(row.Ciphertext), plain) {
		t.Fatal("Key 必须只以 AES-GCM 密文保存")
	}
}

func mergeUsageForTest(raw []byte, usage string) datatypes.JSON {
	var values []string
	_ = json.Unmarshal(raw, &values)
	values = append(values, usage)
	seen := map[string]bool{}
	out := []string{}
	for _, candidate := range []string{"image", "video", "text"} {
		for _, value := range values {
			if value == candidate && !seen[value] {
				seen[value] = true
				out = append(out, value)
			}
		}
	}
	bz, _ := json.Marshal(out)
	return datatypes.JSON(bz)
}

func usageJSONContains(raw []byte, usage string) bool {
	var values []string
	_ = json.Unmarshal(raw, &values)
	for _, value := range values {
		if value == usage {
			return true
		}
	}
	return false
}

func itoaTest(value uint64) string {
	return strconv.FormatUint(value, 10)
}
