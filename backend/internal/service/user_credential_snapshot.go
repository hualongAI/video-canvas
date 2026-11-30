package service

import (
	"context"
)

// frozenUserSecretResolver 按任务已冻结的名称读取密文。
// 实现必须校验用户命名空间，且不得回退当前默认值。
type frozenUserSecretResolver interface {
	ResolveCredentialSecret(ctx context.Context, userID uint64, secretName string) (string, error)
}

// snapshotTextCredential 在逻辑任务或请求开始时冻结一次文字用途凭据。
// 非外部计费继续使用渠道 Key。
func snapshotTextCredential(ctx context.Context, billing BillingMode, userID uint64) (string, error) {
	if !externalBilling(billing) {
		return "", nil
	}
	if snapshotter, ok := billing.(userCredentialSnapshotter); ok {
		return snapshotter.SnapshotCredential(ctx, userID, "text", "")
	}
	if snapshotter, ok := billing.(userKeySnapshotter); ok {
		return snapshotter.SnapshotUserKey(ctx, userID)
	}
	return "", ErrUserGatewayKeyMissing.WithMsg("用户文字 Key 快照能力不可用")
}

// resolveFrozenCredential 只按任务保存的名称读取密文。
// 历史密文缺失或损坏时失败关闭，绝不另选新默认值。
func resolveFrozenCredential(ctx context.Context, billing BillingMode, userID uint64, secretName string) (string, error) {
	resolver, ok := billing.(frozenUserSecretResolver)
	if !ok {
		return "", ErrUserGatewayKeyMissing.WithMsg("冻结凭据读取能力不可用")
	}
	return resolver.ResolveCredentialSecret(ctx, userID, secretName)
}
