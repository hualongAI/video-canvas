package migration_test

import "testing"

func TestHualongCredentialMigrationCreatesStableReferences(t *testing.T) {
	db := connect(t, newSchema(t))
	runReal(t, db)
	for _, table := range []string{
		"user_hualong_credentials",
		"user_hualong_credential_defaults",
		"user_hualong_legacy_migrations",
	} {
		if !hasTable(t, db, table) {
			t.Fatalf("0059 未创建表 %s", table)
		}
	}
	var index string
	err := db.Raw(`SELECT indexdef FROM pg_indexes
		WHERE schemaname = current_schema() AND indexname = 'uk_hualong_credential_external'`).Scan(&index).Error
	if err != nil || index == "" {
		t.Fatalf("缺少同一用户 external_id 唯一索引: index=%q err=%v", index, err)
	}
	var legacyExists bool
	err = db.Raw(`SELECT to_regclass('user_hualong_legacy_migrations') IS NOT NULL`).Scan(&legacyExists).Error
	if err != nil || !legacyExists {
		t.Fatalf("旧 Key 迁移标记表不可用: exists=%v err=%v", legacyExists, err)
	}
}
