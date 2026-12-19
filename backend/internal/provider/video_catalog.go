package provider

// 视频模型目录（GET /v1/video-models）的公开 DTO。
// 目录只描述模型能力与参数，不包含渠道、账号、上游映射或成本信息。

// MaxVideoCatalogBytes 是 GET /v1/video-models 响应体大小上限。
const MaxVideoCatalogBytes = 4 << 20

// MaxVideoCatalogModels 是单次视频模型目录允许返回的最大模型数。
const MaxVideoCatalogModels = 2000

// VideoCatalogRefSpec 是一种参考素材的开关与上限。
type VideoCatalogRefSpec struct {
	On    bool `json:"on"`
	Max   int  `json:"max"`
	MaxMB int  `json:"max_mb"`
}

// VideoCatalogRefs 是三种参考素材配置。
type VideoCatalogRefs struct {
	Image VideoCatalogRefSpec `json:"image"`
	Video VideoCatalogRefSpec `json:"video"`
	Audio VideoCatalogRefSpec `json:"audio"`
}

// VideoCatalogPrompt 是提示词配置。
type VideoCatalogPrompt struct {
	MaxLength int `json:"max_length"`
}

// VideoCatalogAllowedWhen 是参数组合约束。
type VideoCatalogAllowedWhen struct {
	When    map[string]any `json:"when"`
	Allowed []any          `json:"allowed"`
	Message string         `json:"message,omitempty"`
}

// VideoCatalogParam 是上游目录给出的一个生成参数。
type VideoCatalogParam struct {
	Name           string                    `json:"name"`
	Type           string                    `json:"type"`
	Label          string                    `json:"label"`
	Open           bool                      `json:"open"`
	Hint           string                    `json:"hint"`
	Advanced       bool                      `json:"advanced"`
	Options        []any                     `json:"options"`
	Default        any                       `json:"default"`
	Min            *int                      `json:"min"`
	Max            *int                      `json:"max"`
	Step           *int                      `json:"step"`
	Unit           string                    `json:"unit"`
	Required       bool                      `json:"required"`
	VisibleWhen    map[string]any            `json:"visible_when"`
	MultipleOf     *int                      `json:"multiple_of"`
	PairWith       string                    `json:"pair_with"`
	MinProduct     *int                      `json:"min_product"`
	MaxProduct     *int                      `json:"max_product"`
	MaxAspectRatio *float64                  `json:"max_aspect_ratio"`
	AllowedWhen    []VideoCatalogAllowedWhen `json:"allowed_when"`
}

// VideoCatalogCapabilities 是目录中的完整能力声明。
type VideoCatalogCapabilities struct {
	Ops          []string            `json:"ops"`
	Modes        []string            `json:"modes"`
	Refs         VideoCatalogRefs    `json:"refs"`
	Prompt       VideoCatalogPrompt  `json:"prompt"`
	Params       []VideoCatalogParam `json:"params"`
	Resolutions  []string            `json:"resolutions"`
	AspectRatios []string            `json:"aspect_ratios"`
	Durations    []int               `json:"durations"`
}

// VideoCatalogModel 是目录中的一条视频模型。
type VideoCatalogModel struct {
	ID           string                   `json:"id"`
	DisplayName  string                   `json:"display_name"`
	Revision     int64                    `json:"revision"`
	Enabled      bool                     `json:"enabled"`
	Capabilities VideoCatalogCapabilities `json:"capabilities"`
	Defaults     map[string]any           `json:"defaults"`
}

// VideoCatalog 是 GET /v1/video-models 的响应。
type VideoCatalog struct {
	Object   string              `json:"object"`
	Revision int64               `json:"revision"`
	ETag     string              `json:"etag"`
	Models   []VideoCatalogModel `json:"data"`
}
