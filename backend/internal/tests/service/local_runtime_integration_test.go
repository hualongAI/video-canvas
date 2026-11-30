package service_test

import (
	"context"
	"fmt"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	gormlogger "gorm.io/gorm/logger"

	"video-canvas/internal/model"
	"video-canvas/internal/provider"
	"video-canvas/internal/repository"
	"video-canvas/internal/service"
)

var localRuntimeIntegrationSchemaSeq atomic.Int64

func localRuntimeIntegrationDB(t *testing.T) *gorm.DB {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_DSN")
	if dsn == "" {
		t.Skip("未设置 TEST_DATABASE_DSN，跳过本地运行时拼接测试")
	}
	quiet := &gorm.Config{Logger: gormlogger.Default.LogMode(gormlogger.Silent)}
	admin, err := gorm.Open(postgres.Open(dsn), quiet)
	if err != nil {
		t.Fatalf("连接测试库失败：%v", err)
	}
	schema := fmt.Sprintf("lrt_%d_%d", time.Now().UnixNano()%1_000_000_000, localRuntimeIntegrationSchemaSeq.Add(1))
	if err := admin.Exec("CREATE SCHEMA " + schema).Error; err != nil {
		t.Fatalf("创建 schema 失败：%v", err)
	}
	db, err := gorm.Open(postgres.Open(dsn+" search_path="+schema), quiet)
	if err != nil {
		t.Fatalf("连接测试 schema 失败：%v", err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() {
		_ = sqlDB.Close()
		_ = admin.Exec("DROP SCHEMA " + schema + " CASCADE").Error
		if adminDB, err := admin.DB(); err == nil {
			_ = adminDB.Close()
		}
	})
	if err := db.AutoMigrate(&model.LocalRuntimeTaskReceipt{}); err != nil {
		t.Fatalf("迁移本地运行时回执表失败：%v", err)
	}
	return db
}

func newLocalRuntimeIntegrationEnv(t *testing.T, db *gorm.DB, executor *localRuntimeExecutorFake) (*service.LocalRuntimeService, *localRuntimeIdentityFake) {
	t.Helper()
	identity := &localRuntimeIdentityFake{secretName: "hcred:v2:user:7:image"}
	svc, err := service.NewLocalRuntimeService(service.LocalRuntimeDeps{
		Repo: repository.NewLocalRuntimeTaskRepository(db), Registry: &localRuntimeRegistryFake{snap: localRuntimeSnapshot()},
		Identity: identity,
		ExecutorFactory: func(provider.AssetStore, provider.AssetSaver) provider.Executor {
			return executor
		},
		Options: service.LocalRuntimeOptions{PollInterval: time.Hour},
	})
	if err != nil {
		t.Fatalf("创建本地运行时服务失败：%v", err)
	}
	t.Cleanup(svc.Close)
	return svc, identity
}

func TestLocalRuntimePostgresCredentialRefAndRestartDoNotResubmit(t *testing.T) {
	db := localRuntimeIntegrationDB(t)
	firstExecutor := &localRuntimeExecutorFake{}
	first, identity := newLocalRuntimeIntegrationEnv(t, db, firstExecutor)
	req := localRuntimeSubmitReq("only in memory")
	req.CredentialRef = "cred-image-v2"
	submitted, err := first.SubmitTask(context.Background(), 7, "stable-key", req)
	if err != nil {
		t.Fatal(err)
	}
	if identity.credentialUse != model.HualongUsageImage || identity.credentialRef != "cred-image-v2" {
		t.Fatalf("应冻结图片用途和 credential_ref：usage=%q ref=%q", identity.credentialUse, identity.credentialRef)
	}
	first.Close()

	secondExecutor := &localRuntimeExecutorFake{}
	second, _ := newLocalRuntimeIntegrationEnv(t, db, secondExecutor)
	recovered, err := second.SubmitTask(context.Background(), 7, "stable-key", req)
	if err != nil {
		t.Fatal(err)
	}
	if recovered.ID != submitted.ID {
		t.Fatalf("重启后应复用同一回执：first=%d recovered=%d", submitted.ID, recovered.ID)
	}
	submitFirst, _, _ := firstExecutor.counts()
	submitSecond, _, _ := secondExecutor.counts()
	if submitFirst != 1 || submitSecond != 0 {
		t.Fatalf("重启或幂等重试不能再次提交上游：first=%d second=%d", submitFirst, submitSecond)
	}
}
