package migration_test

import (
	"context"
	"strings"
	"testing"

	"video-canvas/internal/migration"
)

// 已发布的华龙身份迁移不能改名；同号的上游迁移仍须执行并各自校验 checksum。
func TestHualongUpgradePreservesPublishedMigrationNames(t *testing.T) {
	db := connect(t, newSchema(t))
	before := files(map[string]string{
		"0001_baseline.sql":               baselineSQL,
		"0040_users_hualong_identity.sql": "ALTER TABLE users ADD COLUMN hualong_id BIGINT",
	})
	if err := run(t, db, opts(before)); err != nil {
		t.Fatal(err)
	}
	after := files(map[string]string{
		"0001_baseline.sql":               baselineSQL,
		"0040_users_hualong_identity.sql": "ALTER TABLE users ADD COLUMN hualong_id BIGINT",
		"0040_agent_skill_scopes.sql":     "ALTER TABLE notes ADD COLUMN skill_scope TEXT",
	})
	if err := run(t, db, opts(after)); err != nil {
		t.Fatalf("升级应保留已发布身份迁移并补执行上游同号迁移：%v", err)
	}
	if !hasColumn(t, db, "users", "hualong_id") || !hasColumn(t, db, "notes", "skill_scope") {
		t.Fatal("两个迁移应各自生效")
	}
	status, err := migration.Status(context.Background(), db, after)
	if err != nil || len(status) != 3 {
		t.Fatalf("按完整文件名记录状态失败：%v %v", status, err)
	}
	for _, entry := range status {
		if !entry.Applied || entry.Modified || entry.Unknown {
			t.Fatalf("原迁移与新迁移应均已执行且 checksum 未变：%+v", entry)
		}
	}
	after["0040_users_hualong_identity.sql"].Data = []byte("SELECT 1")
	if err := run(t, db, opts(after)); err == nil || !strings.Contains(err.Error(), "0040_users_hualong_identity.sql") {
		t.Fatalf("已发布身份迁移的 checksum 保护不能放宽：%v", err)
	}
}

// 兼容仅覆盖这一对已知已发布迁移，其他同号文件仍然拒绝。
func TestHualongUpgradeRejectsOtherDuplicateNumbers(t *testing.T) {
	db := connect(t, newSchema(t))
	for _, names := range [][2]string{
		{"0002_one.sql", "0002_two.sql"},
		{"0040_agent_skill_scopes.sql", "0040_unexpected.sql"},
		{"0040_users_hualong_identity.sql", "0040_unexpected.sql"},
	} {
		fsys := files(map[string]string{
			"0001_baseline.sql": baselineSQL,
			names[0]:            "SELECT 1",
			names[1]:            "SELECT 1",
		})
		if err := run(t, db, opts(fsys)); err == nil || !strings.Contains(err.Error(), "编号重复") {
			t.Fatalf("不能接受其他重复编号 %v：%v", names, err)
		}
	}
}
