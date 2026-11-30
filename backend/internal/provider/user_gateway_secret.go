package provider

import (
	"crypto/sha256"
	"fmt"
)

// UserGatewayVersionedSecretName 返回用户网关密钥的不可变版本名。
// 名称只含用户 ID 与 Key 的 SHA-256 前缀，既能区分换 Key 前后的凭证，也不会暴露明文；
// 调用方必须先把同一份规范化 Key 加密保存到这个名称，任务快照只持久化返回的名称。
func UserGatewayVersionedSecretName(userID uint64, key string) string {
	sum := sha256.Sum256([]byte(key))
	return fmt.Sprintf("user-gwkey:%d:%x", userID, sum[:8])
}
