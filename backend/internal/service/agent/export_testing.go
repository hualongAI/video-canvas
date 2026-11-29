package agent

import (
	"context"
	"io"

	"video-canvas/internal/provider"
)

// ValidateRunContextForTest 暴露上下文校验给外部测试包。
func ValidateRunContextForTest(rc RunContext) error { return rc.validate() }

// ResolveModelForTest 暴露用户密钥模式的模型与凭证解析给外部测试包。
func (b *AgentBridge) ResolveModelForTest(ctx context.Context, userID uint64, modelKey string) (*provider.Snapshot, string, error) {
	return b.resolveModelFor(ctx, userID, modelKey)
}

// SetAdminOrderRandomForTest 在发起请求前替换实例随机源，用于确定性复现单号碰撞和读取失败。
func SetAdminOrderRandomForTest(s *AdminAssistantService, random io.Reader) { s.orderRandom = random }
