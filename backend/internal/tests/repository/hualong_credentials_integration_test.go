package repository_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"

	"gorm.io/datatypes"
	"gorm.io/gorm"

	"video-canvas/internal/model"
	. "video-canvas/internal/repository"
)

func credentialRepoTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	return isolatedDB(t, &model.AISecret{}, &model.HualongCredential{}, &model.HualongCredentialDefault{}, &model.HualongLegacyMigration{})
}

func TestHualongCredentialRepositoryConcurrentUsesConverge(t *testing.T) {
	db := credentialRepoTestDB(t)
	repo := NewHualongCredentialRepository(db)
	ctx := context.Background()
	const userID uint64 = 77

	var wg sync.WaitGroup
	errs := make([]error, 12)
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			usage := model.HualongUsages()[index%3]
			_, errs[index] = repo.UpsertCredentialAndSetDefault(ctx, userID, &model.HualongCredential{
				ID: fmt.Sprintf("hcred-%d", index), ExternalID: "main-credential-9",
				Name: "同名 Key", MaskedKey: "sk-****1234", SecretName: "user-gwkey:77:stable",
				GroupIDs: datatypes.JSON(`[25]`), GroupNames: datatypes.JSON(`["生图"]`), Usages: datatypes.JSON(fmt.Sprintf(`[%q]`, usage)),
			}, usage)
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("第 %d 个并发保存失败: %v", i, err)
		}
	}

	items, err := repo.ListCredentials(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 {
		t.Fatalf("同一主站凭据并发保存应收敛为一行: %+v", items)
	}
	if string(items[0].Usages) != `["image", "video", "text"]` && string(items[0].Usages) != `["image","video","text"]` {
		t.Fatalf("三个用途没有合并去重: %s", items[0].Usages)
	}
	defaults, err := repo.ListDefaults(ctx, userID)
	if err != nil || len(defaults) != 3 {
		t.Fatalf("并发保存的每个用途只应有一个默认行: defaults=%+v err=%v", defaults, err)
	}
}

func TestHualongCredentialRepositoryKeepsEncryptedSecretOnDeleteAndIsolatesUsers(t *testing.T) {
	db := credentialRepoTestDB(t)
	repo := NewHualongCredentialRepository(db)
	ctx := context.Background()
	secret := &model.AISecret{Name: "user-gwkey:88:stable", Ciphertext: []byte("ciphertext"), Nonce: []byte("nonce"), KeyVersion: 1}
	if err := db.Create(secret).Error; err != nil {
		t.Fatal(err)
	}
	credential := &model.HualongCredential{
		ID: "hcred-88", ExternalID: "main-88", Name: "历史 Key", MaskedKey: "sk-****8888", SecretName: secret.Name,
		GroupIDs: datatypes.JSON(`[]`), GroupNames: datatypes.JSON(`[]`), Usages: datatypes.JSON(`["image"]`),
	}
	saved, err := repo.UpsertCredentialAndSetDefault(ctx, 88, credential, model.HualongUsageImage)
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.SetDefault(ctx, 89, model.HualongUsageImage, saved.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("跨用户设默认必须按不存在拒绝: %v", err)
	}
	if err := repo.DeleteCredentialReference(ctx, 89, saved.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("跨用户删除必须按不存在拒绝: %v", err)
	}
	if err := repo.DeleteCredentialReference(ctx, 88, saved.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.GetCredential(ctx, 88, saved.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("删除引用后普通查询必须隐藏：%v", err)
	}
	frozenOwner, err := repo.GetCredentialBySecretName(ctx, 88, secret.Name)
	if err != nil || frozenOwner.ID != saved.ID {
		t.Fatalf("已冻结任务必须仍能查询软删除 owner：owner=%+v err=%v", frozenOwner, err)
	}
	if _, err := repo.GetCredentialBySecretName(ctx, 89, secret.Name); !errors.Is(err, ErrNotFound) {
		t.Fatalf("跨用户不能查询冻结 owner：%v", err)
	}
	var count int64
	if err := db.Model(&model.AISecret{}).Where("name = ?", secret.Name).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("删除画布引用不能删除加密 secret: count=%d err=%v", count, err)
	}
}

func TestHualongCredentialRepositoryLegacyUpsertHasNoUsageOrDefault(t *testing.T) {
	db := credentialRepoTestDB(t)
	repo := NewHualongCredentialRepository(db)
	ctx := context.Background()
	saved, err := repo.UpsertCredential(ctx, 99, &model.HualongCredential{
		ID: "hcred-legacy", ExternalID: "legacy:abc", Name: "历史视频 Key", MaskedKey: "sk-****acy",
		SecretName: "user-gwkey:99:abc", GroupIDs: datatypes.JSON(`[]`), GroupNames: datatypes.JSON(`[]`), Usages: datatypes.JSON(`[]`),
	})
	if err != nil {
		t.Fatal(err)
	}
	defaults, err := repo.ListDefaults(ctx, 99)
	if err != nil || len(defaults) != 0 || string(saved.Usages) != `[]` {
		t.Fatalf("旧 Key 只能作为待确认引用: saved=%+v defaults=%+v err=%v", saved, defaults, err)
	}
}
