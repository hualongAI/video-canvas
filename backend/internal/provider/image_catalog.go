package provider

// 图片模型目录（GET /v1/image-models）的公开 DTO。
// 目录只描述模型能力、计费口径与参数，不包含渠道、账号、上游映射或成本信息。

// MaxImageCatalogBytes 是 GET /v1/image-models 响应体大小上限。
const MaxImageCatalogBytes = 4 << 20

// MaxImageCatalogModels 是单次图片模型目录允许返回的最大模型数。
const MaxImageCatalogModels = 2000

// ImageCatalogBilling 是主站公开的图片计费口径。
type ImageCatalogBilling struct {
	PricingMode       string `json:"pricing_mode"`
	CountUnit         string `json:"count_unit"`
	ResolutionSKU     bool   `json:"resolution_sku"`
	DefaultResolution string `json:"default_resolution"`
}

// ImageCatalogParameter 是主站目录声明的非标准图片参数。
type ImageCatalogParameter struct {
	Name        string `json:"name"`
	Type        string `json:"type"`
	Description string `json:"description"`
}

// ImageCatalogCapabilities 是一条图片模型的能力声明。
type ImageCatalogCapabilities struct {
	Modes                        []string                `json:"modes"`
	Ops                          []string                `json:"ops"`
	Sizes                        []string                `json:"sizes"`
	Resolutions                  []string                `json:"resolutions"`
	Qualities                    []string                `json:"qualities"`
	Complexities                 []string                `json:"complexities"`
	ThinkingLevels               []string                `json:"thinking_levels"`
	OutputFormats                []string                `json:"output_formats"`
	Moderations                  []string                `json:"moderations"`
	MaxInputImages               int                     `json:"max_input_images"`
	MaxOutputImages              int                     `json:"max_output_images"`
	SupportsMask                 bool                    `json:"supports_mask"`
	SupportsBackground           bool                    `json:"supports_background"`
	SupportsCustomSize           bool                    `json:"supports_custom_size"`
	SupportsMarkup               bool                    `json:"supports_markup"`
	SupportsParameterPassthrough bool                    `json:"supports_parameter_passthrough"`
	PassthroughParameters        []string                `json:"passthrough_parameters"`
	Parameters                   []ImageCatalogParameter `json:"parameters"`
	Description                  string                  `json:"description"`
	Notes                        []string                `json:"notes"`
}

// ImageCatalogModel 是目录中的一条图片模型。
type ImageCatalogModel struct {
	ID           string                   `json:"id"`
	DisplayName  string                   `json:"display_name"`
	Revision     int64                    `json:"revision"`
	Enabled      bool                     `json:"enabled"`
	Billing      ImageCatalogBilling      `json:"billing"`
	Capabilities ImageCatalogCapabilities `json:"capabilities"`
	Defaults     map[string]any           `json:"defaults"`
}

// ImageCatalog 是 GET /v1/image-models 的响应。
type ImageCatalog struct {
	Object   string              `json:"object"`
	Revision int64               `json:"revision"`
	ETag     string              `json:"etag"`
	Models   []ImageCatalogModel `json:"data"`
}
