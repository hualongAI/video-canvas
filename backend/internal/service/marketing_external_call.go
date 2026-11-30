package service

import (
	"context"

	"video-canvas/internal/llmgateway"
	"video-canvas/internal/model"
	"video-canvas/internal/provider"
	"video-canvas/internal/stepkit"
)

// billingUserKeyResolver 解析请求用户的华龙网关密钥；生产实现是 *UserGatewayService。
type billingUserKeyResolver interface {
	ResolveUserKeyForUsage(ctx context.Context, userID uint64, usage, credentialID string) (string, error)
}

// fixedSecretResolver 把已解析的请求用户密钥交给 GatewayCaller，避免明文进入其他层。
type fixedSecretResolver string

// Get 忽略渠道凭证名，返回调用前解析好的用户密钥。
func (s fixedSecretResolver) Get(context.Context, string) (string, error) { return string(s), nil }

// billableTextCaller 把请求用户带到每一次文本调用；非外部计费时行为与传入 Caller 完全一致。
type billableTextCaller struct {
	caller     stepkit.Caller
	billing    BillingMode
	userID     uint64
	secretName string // 任务或请求开始时冻结的名称；旧任务为空时兼容当前 Key
}

// Complete 在用户密钥模式下用请求用户的华龙 Key 调用模型，否则沿用原 Caller。
func (c billableTextCaller) Complete(ctx context.Context, snap *provider.Snapshot, msgs []llmgateway.Message) (*llmgateway.Result, error) {
	if c.secretName != "" {
		return completeBillableTextWithFrozenCredential(ctx, c.caller, c.billing, c.userID, c.secretName, snap, msgs)
	}
	return completeBillableText(ctx, c.caller, c.billing, c.userID, snap, msgs)
}

func completeBillableTextWithFrozenCredential(ctx context.Context, caller stepkit.Caller, billing BillingMode,
	userID uint64, secretName string, snap *provider.Snapshot, msgs []llmgateway.Message) (*llmgateway.Result, error) {
	if !externalBilling(billing) {
		return caller.Complete(ctx, snap, msgs)
	}
	gateway, ok := caller.(*stepkit.GatewayCaller)
	if !ok {
		return caller.Complete(ctx, snap, msgs)
	}
	key, err := resolveFrozenCredential(ctx, billing, userID, secretName)
	if err != nil {
		return nil, err
	}
	userGateway := &stepkit.GatewayCaller{Streamer: gateway.Streamer, Secrets: fixedSecretResolver(key)}
	return userGateway.Complete(ctx, snap, msgs)
}

// completeBillableText 让外部计费的文本调用改用请求用户 Key。
// 生产 Caller 是 *stepkit.GatewayCaller；自定义测试 Caller 视为已经自行处理用户身份。
func completeBillableText(ctx context.Context, caller stepkit.Caller, billing BillingMode, userID uint64,
	snap *provider.Snapshot, msgs []llmgateway.Message) (*llmgateway.Result, error) {
	if !externalBilling(billing) {
		return caller.Complete(ctx, snap, msgs)
	}
	if userID == 0 {
		return nil, ErrUserGatewayKeyMissing
	}
	gateway, ok := caller.(*stepkit.GatewayCaller)
	if !ok {
		return caller.Complete(ctx, snap, msgs)
	}
	resolver, ok := billing.(billingUserKeyResolver)
	if !ok {
		return nil, ErrUserGatewayKeyMissing
	}
	key, err := resolver.ResolveUserKeyForUsage(ctx, userID, model.HualongUsageText, "")
	if err != nil {
		return nil, err
	}
	userGateway := &stepkit.GatewayCaller{Streamer: gateway.Streamer, Secrets: fixedSecretResolver(key)}
	return userGateway.Complete(ctx, snap, msgs)
}
