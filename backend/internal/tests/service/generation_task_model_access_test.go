package service_test

import (
	"context"
	"encoding/json"
	"testing"

	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
)

// ValidateUserModel 保持既有任务测试专注于任务状态；权限用专用 fake 单独检验。
func (m fakeBillingMode) ValidateUserModel(context.Context, uint64, *provider.Snapshot) error {
	return nil
}

type modelAccessBilling struct {
	fakeBillingMode
	err      error
	userID   uint64
	snapshot *provider.Snapshot
	calls    int
}

// ValidateUserModel 记录权限校验收到的用户和冻结凭据，模拟主站模型权限拒绝。
func (b *modelAccessBilling) ValidateUserModel(_ context.Context, userID uint64, snap *provider.Snapshot) error {
	b.userID, b.snapshot = userID, snap
	b.calls++
	return b.err
}

func TestGenerationTaskServiceChecksModelWithFrozenCredential(t *testing.T) {
	billing := &modelAccessBilling{fakeBillingMode: true}
	env := newTaskSvcEnvWithBilling(defaultTaskLimits(), billing)
	view, err := createSingle(context.Background(), env.svc, 9, "model-access", validCreateReq())
	if err != nil {
		t.Fatal(err)
	}
	if billing.calls != 1 || billing.userID != 9 || billing.snapshot == nil {
		t.Fatal("创建任务必须用当前用户身份校验模型权限")
	}
	var stored provider.Snapshot
	if err := json.Unmarshal(env.repo.tasks[view.ID].ConfigSnapshot, &stored); err != nil {
		t.Fatal(err)
	}
	want := provider.UserGatewayVersionedSecretName(9, "test-user-key")
	if billing.snapshot.UserSecretName != want || stored.UserSecretName != want {
		t.Fatal("校验和执行必须使用同一冻结 Key，不能读取后来切换的 current alias")
	}
	// 幂等重试复用已有任务，不能因新 Key 的权限变化重复建任务或重复校验。
	billing.err = errcode.ErrModelUnavailable
	repeated, err := createSingle(context.Background(), env.svc, 9, "model-access", validCreateReq())
	if err != nil || repeated.ID != view.ID || billing.calls != 1 {
		t.Fatal("已创建任务的幂等重试必须保留首次结果")
	}
}

func TestGenerationTaskServiceRejectsUnauthorizedModelBeforeCreatingTask(t *testing.T) {
	billing := &modelAccessBilling{fakeBillingMode: true, err: errcode.ErrModelUnavailable}
	env := newTaskSvcEnvWithBilling(defaultTaskLimits(), billing)
	_, err := createSingle(context.Background(), env.svc, 9, "no-model-access", validCreateReq())
	assertTaskCode(t, err, errcode.ErrModelUnavailable.Code)
	if len(env.repo.tasks) != 0 || len(env.repo.enqueued) != 0 || len(env.repo.ledger) != 0 {
		t.Fatal("模型无权限时不得建任务、入队或操作积分")
	}
}

type billingWithoutModelAccess struct{}

// ExternalBilling 模拟缺少模型权限校验实现的外部计费适配器。
func (billingWithoutModelAccess) ExternalBilling() bool { return true }

// SnapshotUserKey 已实现凭据快照，但故意不实现模型权限接口。
func (billingWithoutModelAccess) SnapshotUserKey(_ context.Context, userID uint64) (string, error) {
	return provider.UserGatewayVersionedSecretName(userID, "test-user-key"), nil
}

func TestGenerationTaskServiceRequiresModelPermissionValidator(t *testing.T) {
	env := newTaskSvcEnvWithBilling(defaultTaskLimits(), billingWithoutModelAccess{})
	_, err := createSingle(context.Background(), env.svc, 9, "no-validator", validCreateReq())
	assertTaskCode(t, err, errcode.ErrInternal.Code)
	if len(env.repo.tasks) != 0 {
		t.Fatal("用户 Key 计费模式不能跳过模型权限校验")
	}
}
