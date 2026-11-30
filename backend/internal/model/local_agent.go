package model

// LocalAgentExecuteReq 是一次无历史落库的 Agent 或衍生创作计算请求。
type LocalAgentExecuteReq struct {
	Action         string         `json:"action" binding:"required,max=64" label:"动作"`
	ModelKey       string         `json:"model_key" binding:"max=128" label:"模型"`
	CredentialRef  string         `json:"credential_ref" binding:"max=128" label:"华龙Key"`
	IdempotencyKey string         `json:"idempotency_key" binding:"max=128" label:"幂等键"`
	Input          map[string]any `json:"input" binding:"required" label:"输入"`
}

// LocalAgentUsage 是本次模型调用返回的 Token 用量。
type LocalAgentUsage struct {
	InputTokens  int  `json:"input_tokens"`
	OutputTokens int  `json:"output_tokens"`
	CachedTokens int  `json:"cached_tokens,omitempty"`
	Estimated    bool `json:"estimated"`
}

// LocalAgentExecuteResp 是本次计算的稳定响应；结果只保存在进程内供本页领取。
type LocalAgentExecuteResp struct {
	ID        string          `json:"id"`
	Status    string          `json:"status"`
	Action    string          `json:"action"`
	Model     string          `json:"model"`
	Result    any             `json:"result"`
	Usage     LocalAgentUsage `json:"usage"`
	Credits   int             `json:"credits"`
	ExpiresAt string          `json:"expires_at"`
}
