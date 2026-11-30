package model

import "time"

const (
	// LocalRuntimeTaskUnknown 表示进程内状态已丢失，不能继续提交、轮询或安全领取结果。
	LocalRuntimeTaskUnknown = "unknown"
	// LocalRuntimeGenerationSucceeded 表示上游已经生成成功，与本地文件是否领取成功分开记录。
	LocalRuntimeGenerationSucceeded = "succeeded"
	// LocalRuntimeMemoryPending 表示上游结果尚未领取到服务器受限内存。
	LocalRuntimeMemoryPending = "pending"
	// LocalRuntimeMemoryRunning 表示正在把上游产物领取到服务器受限内存。
	LocalRuntimeMemoryRunning = "running"
	// LocalRuntimeMemoryReady 表示全部产物已在服务器受限内存中，可由浏览器下载。
	// 它不代表浏览器已经写入用户本机；本机持久化由前端 IndexedDB/OPFS 单独确认。
	LocalRuntimeMemoryReady = "ready"
	// LocalRuntimeMemoryFailed 表示生成已完成但服务器临时内存领取失败，可按 recoverable 重试领取。
	LocalRuntimeMemoryFailed = "failed"
	// LocalRuntimeMemoryExpired 表示短 TTL 结果缓存已释放，同一幂等键不会重新执行或重复计费。
	LocalRuntimeMemoryExpired = "expired"
	// LocalRuntimeMemorySkipped 表示生成失败或取消，没有可领取的产物。
	LocalRuntimeMemorySkipped = "skipped"
)

// LocalRuntimeTaskReceipt 是本地运行时允许落库的最小任务回执。
// 表中不保存提示词、输入、输出、模型快照或上游响应正文，只用于幂等、状态展示和崩溃后明确标记结果未知。
type LocalRuntimeTaskReceipt struct {
	ID               uint64    `gorm:"primaryKey;autoIncrement" json:"id"`
	UserID           uint64    `gorm:"not null;uniqueIndex:uk_local_runtime_user_idem,priority:1;index:idx_local_runtime_user_created,priority:1" json:"user_id"`
	IdempotencyKey   string    `gorm:"size:128;not null;uniqueIndex:uk_local_runtime_user_idem,priority:2" json:"idempotency_key"`
	ModelKey         string    `gorm:"size:128;not null" json:"model_key"`
	Status           string    `gorm:"size:16;not null" json:"status"`
	GenerationStatus string    `gorm:"size:16;not null;default:''" json:"generation_status"`
	MemoryStatus     string    `gorm:"size:16;not null;default:''" json:"memory_status"`
	ProviderTaskID   string    `gorm:"size:128;not null;default:''" json:"provider_task_id"`
	Recoverable      bool      `gorm:"not null;default:false" json:"recoverable"`
	ErrorCode        string    `gorm:"size:64;not null;default:''" json:"error_code"`
	ErrorMessage     string    `gorm:"size:512;not null;default:''" json:"error_message"`
	Version          int64     `gorm:"not null;default:1" json:"version"`
	CreatedAt        time.Time `gorm:"not null;default:now();index:idx_local_runtime_user_created,priority:2,sort:desc" json:"created_at"`
	UpdatedAt        time.Time `gorm:"not null;default:now()" json:"updated_at"`
}

// TableName 返回本地运行时最小回执表名。
func (LocalRuntimeTaskReceipt) TableName() string { return "local_runtime_task_receipts" }

// LocalRuntimeSubmitReq 是本地运行时提交任务的请求体。
// 输入只进受限内存，不会写入 LocalRuntimeTaskReceipt。
type LocalRuntimeSubmitReq struct {
	ModelKey       string         `json:"model_key" binding:"required,max=128" label:"模型"`
	CredentialRef  string         `json:"credential_ref" binding:"max=128" label:"华龙Key"`
	Input          map[string]any `json:"input" binding:"required" label:"任务输入"`
	IdempotencyKey string         `json:"idempotency_key" binding:"max=128" label:"幂等键"`
}

// LocalRuntimeTaskListReq 是本地运行时任务列表的查询参数。
type LocalRuntimeTaskListReq struct {
	Limit          int    `form:"limit" binding:"omitempty,min=1,max=100" label:"数量"`
	IdempotencyKey string `form:"idempotency_key" binding:"max=128" label:"幂等键"`
}

// LocalRuntimeTaskView 保持现有 GenerationTaskView 的蛇形字段，并增加生成与服务器内存领取两个独立状态。
// memory_status=ready 只表示服务器可以供浏览器下载；前端必须再独立确认已写入用户本机。
type LocalRuntimeTaskView struct {
	GenerationTaskView
	GenerationStatus string `json:"generation_status"`
	MemoryStatus     string `json:"memory_status"`
	Recoverable      bool   `json:"recoverable"`
}
