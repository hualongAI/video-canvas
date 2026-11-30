package model

// HualongUser 是主站验证过的公开身份，不含卫星令牌或 API Key。
type HualongUser struct {
	ID       int64  `json:"id"`
	Email    string `json:"email"`
	Username string `json:"username"`
	Role     string `json:"role"`
}

// HualongKeyOption 只包含可展示的 Key 元数据。
type HualongKeyOption struct {
	ID         int64    `json:"id"`
	Name       string   `json:"name"`
	MaskedKey  string   `json:"masked_key"`
	GroupID    int64    `json:"group_id"`
	GroupName  string   `json:"group_name"`
	GroupIDs   []int64  `json:"group_ids,omitempty"`
	GroupNames []string `json:"group_names,omitempty"`
}

// HualongGroupOption 是主站允许自动创建 Key 的分组。
type HualongGroupOption struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

// HualongKeyOptions 是经过主站授权的选择范围。
type HualongKeyOptions struct {
	APIKeys []HualongKeyOption   `json:"api_keys"`
	Groups  []HualongGroupOption `json:"groups"`
}

// HualongKeyChoice 二选一：使用已有 Key，或在允许的分组自动创建。
type HualongKeyChoice struct {
	APIKeyID *int64 `json:"api_key_id,omitempty"`
	GroupID  *int64 `json:"group_id,omitempty"`
	Usage    string `json:"usage,omitempty"`
	Skip     bool   `json:"skip,omitempty"`
}

// HualongSelectionView 是选择页可见的数据；凭据仅留在服务端。
type HualongSelectionView struct {
	User       HualongUser       `json:"user"`
	LinkMode   bool              `json:"link_mode"`
	Usage      string            `json:"usage"`
	KeyOptions HualongKeyOptions `json:"key_options"`
	ExpiresAt  int64             `json:"expires_at"`
}

// HualongSelectionCompleteView 是确认后的画布会话及服务端确认的绑定模式。
type HualongSelectionCompleteView struct {
	LoginView
	LinkMode bool `json:"link_mode"`
}
