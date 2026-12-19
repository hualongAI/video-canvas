package service

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
)

// catalogSyncImageParams 汇总图片生成参数；各子项按固定顺序追加，保证画布参数面板顺序稳定。
func catalogSyncImageParams(src provider.ImageCatalogCapabilities) modelcfg.ParamSet {
	var params modelcfg.ParamSet
	seen := map[string]bool{}
	catalogSyncAppendImageSize(&params, seen, src)
	catalogSyncAppendImageResolution(&params, seen, src)
	catalogSyncAppendImageQuality(&params, seen, src)
	catalogSyncAppendImageCount(&params, seen, src)
	catalogSyncAppendImageOutput(&params, seen, src)
	catalogSyncAppendImageExtra(&params, seen, src)
	catalogSyncAppendImageMask(&params, seen, src)
	return params
}

// catalogSyncAppendImageSize 生成尺寸枚举；支持自定义尺寸时补 custom、width、height 与像素约束。
func catalogSyncAppendImageSize(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	sizes := uniqueCatalogStrings(src.Sizes)
	if len(sizes) == 0 || seen["size"] {
		return
	}
	if src.SupportsCustomSize && !containsCatalogString(sizes, "custom") {
		sizes = append(sizes, "custom")
	}
	options := stringOptions(sizes)
	*out = append(*out, modelcfg.ParamEntry{Name: "size", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamEnum, Label: "尺寸", Open: true,
		Options: options, Default: preferredOption(sizes, "auto"),
	}})
	seen["size"] = true
	if !src.SupportsCustomSize {
		return
	}
	catalogSyncAppendCustomSize(out, seen)
}

// catalogSyncAppendCustomSize 追加自定义宽高；约束与图片协议审查基线保持一致。
func catalogSyncAppendCustomSize(out *modelcfg.ParamSet, seen map[string]bool) {
	minSide, maxSide, step, defaultSide := 16, 3840, 16, 1024
	multiple, minProduct, maxProduct := 16, 655360, 8294400
	maxRatio := 3.0
	*out = append(*out, modelcfg.ParamEntry{Name: "width", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamNumber, Label: "宽度", Open: true, Advanced: true,
		Min: &minSide, Max: &maxSide, Step: &step, Default: defaultSide,
		MultipleOf: &multiple, PairWith: "height",
		MinProduct: &minProduct, MaxProduct: &maxProduct, MaxAspectRatio: &maxRatio,
		VisibleWhen: map[string]any{"size": "custom"},
	}})
	*out = append(*out, modelcfg.ParamEntry{Name: "height", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamNumber, Label: "高度", Open: true, Advanced: true,
		Min: &minSide, Max: &maxSide, Step: &step, Default: defaultSide,
		VisibleWhen: map[string]any{"size": "custom"},
	}})
	seen["width"], seen["height"] = true, true
}

// catalogSyncAppendImageResolution 生成分辨率枚举；auto 由插件跳过，避免上游不接受的默认字段。
func catalogSyncAppendImageResolution(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	resolutions := uniqueCatalogStrings(src.Resolutions)
	if len(resolutions) == 0 || seen["resolution"] {
		return
	}
	options := appendUniqueCatalogString([]string{"auto"}, resolutions...)
	*out = append(*out, modelcfg.ParamEntry{Name: "resolution", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamEnum, Label: "分辨率", Open: true,
		Options: stringOptions(options), Default: "auto",
		Hint: "auto 沿用主站默认档位；显式选择后透传并作为计费档位",
	}})
	seen["resolution"] = true
}

// catalogSyncAppendImageQuality 生成质量枚举，优先使用 auto 默认值。
func catalogSyncAppendImageQuality(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	qualities := uniqueCatalogStrings(src.Qualities)
	if len(qualities) == 0 || seen["quality"] {
		return
	}
	*out = append(*out, modelcfg.ParamEntry{Name: "quality", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamEnum, Label: "质量", Open: true,
		Options: stringOptions(qualities), Default: preferredOption(qualities, "auto"),
	}})
	seen["quality"] = true
}

// catalogSyncAppendImageCount 生成上游 n 参数；上限按主站 max_output_images 限制在 1–10。
func catalogSyncAppendImageCount(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	if src.MaxOutputImages < 1 || seen["n"] {
		return
	}
	maxImages := src.MaxOutputImages
	if maxImages > 10 {
		maxImages = 10
	}
	minImages, step := 1, 1
	*out = append(*out, modelcfg.ParamEntry{Name: "n", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamNumber, Label: "数量", Open: true,
		Min: &minImages, Max: &maxImages, Step: &step, Default: 1, Unit: "张",
		Hint: "直接作为上游 n 发送；画布不会拆任务后再次乘 n",
	}})
	seen["n"] = true
}

// catalogSyncAppendImageOutput 生成输出格式、背景与压缩质量；透传声明也映射为可选参数，默认不改变上游行为。
func catalogSyncAppendImageOutput(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	formats, omitted := catalogSyncImageOutputFormats(src)
	if len(formats) > 0 && !seen["output_format"] {
		options := appendUniqueCatalogString([]string{"auto"}, formats...)
		hint := "auto 沿用上游默认格式；显式选择后原样透传"
		if len(omitted) > 0 {
			hint += "；画布暂不支持安全保存 " + strings.Join(omitted, " / ") + "，已隐藏"
		}
		*out = append(*out, modelcfg.ParamEntry{Name: "output_format", ParamField: modelcfg.ParamField{
			Type: modelcfg.ParamEnum, Label: "输出格式", Open: true, Advanced: true,
			Options: stringOptions(options), Default: "auto", Hint: hint,
		}})
		seen["output_format"] = true
	}
	if catalogSyncImageSupportsBackground(src) && !seen["background"] {
		hint := catalogSyncImageParamDescription(src, "background")
		if hint == "" {
			hint = "auto 沿用上游默认；显式选择后透传"
		}
		*out = append(*out, modelcfg.ParamEntry{Name: "background", ParamField: modelcfg.ParamField{
			Type: modelcfg.ParamEnum, Label: "背景", Open: true, Advanced: true,
			Options: []any{"auto", "opaque", "transparent"}, Default: "auto", Hint: hint,
		}})
		seen["background"] = true
	}
	if catalogSyncImageHasOutputCompression(src) && seen["output_format"] && !seen["output_compression"] {
		minCompression, maxCompression, step := 0, 100, 1
		field := modelcfg.ParamField{
			Type: modelcfg.ParamNumber, Label: "压缩质量", Open: true, Advanced: true,
			Min: &minCompression, Max: &maxCompression, Step: &step, Default: 90, Unit: "%",
		}
		field.VisibleWhen = map[string]any{"output_format": []any{"jpeg", "webp"}}
		*out = append(*out, modelcfg.ParamEntry{Name: "output_compression", ParamField: field})
		seen["output_compression"] = true
	}
}

// catalogSyncAppendImageExtra 生成复杂度、审核、思考强度、图层拆分与 markup 图片参数。
func catalogSyncAppendImageExtra(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	catalogSyncAppendImageComplexity(out, seen, src)
	catalogSyncAppendImageModeration(out, seen, src)
	catalogSyncAppendImageThinking(out, seen, src)
	catalogSyncAppendImageLayerDecomp(out, seen, src)
	catalogSyncAppendImageMarkup(out, seen, src)
}

// catalogSyncAppendImageComplexity 生成复杂度枚举。
func catalogSyncAppendImageComplexity(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	values := uniqueCatalogStrings(src.Complexities)
	if len(values) == 0 || seen["complexity"] {
		return
	}
	*out = append(*out, modelcfg.ParamEntry{Name: "complexity", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamEnum, Label: "复杂度", Open: true, Advanced: true,
		Options: stringOptions(values), Default: preferredOption(values, "high"),
	}})
	seen["complexity"] = true
}

// catalogSyncAppendImageModeration 生成审核级别枚举。
func catalogSyncAppendImageModeration(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	values := uniqueCatalogStrings(src.Moderations)
	if len(values) == 0 && (catalogSyncImageHasPassthrough(src, "moderation") || catalogSyncImageHasParam(src, "moderation")) {
		values = []string{"auto", "low"}
	}
	if len(values) == 0 || seen["moderation"] {
		return
	}
	options := appendUniqueCatalogString([]string{"auto"}, values...)
	*out = append(*out, modelcfg.ParamEntry{Name: "moderation", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamEnum, Label: "审核级别", Open: true, Advanced: true,
		Options: stringOptions(options), Default: preferredOption(options, "auto"),
		Hint: "auto 沿用上游默认，显式选择后透传",
	}})
	seen["moderation"] = true
}

// catalogSyncAppendImageThinking 生成思考强度枚举；auto 表示不向上游发送。
func catalogSyncAppendImageThinking(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	values := uniqueCatalogStrings(src.ThinkingLevels)
	if len(values) == 0 || seen["thinking_level"] {
		return
	}
	options := appendUniqueCatalogString([]string{"auto"}, values...)
	field := modelcfg.ParamField{
		Type: modelcfg.ParamEnum, Label: "思考强度", Open: true, Advanced: true,
		Options: stringOptions(options), Default: "auto",
		Hint: catalogSyncImageParamDescription(src, "thinking_level"),
	}
	*out = append(*out, modelcfg.ParamEntry{Name: "thinking_level", ParamField: field})
	seen["thinking_level"] = true
}

// catalogSyncAppendImageLayerDecomp 生成图层拆分布尔开关；默认 false，由插件仅在 true 时发送。
func catalogSyncAppendImageLayerDecomp(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	p, ok := catalogSyncImageParamByName(src, "layer_decomposition")
	if !ok || p.Type != "boolean" || seen["layer_decomposition"] {
		return
	}
	*out = append(*out, modelcfg.ParamEntry{Name: "layer_decomposition", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamBoolean, Label: "图层拆分", Open: true, Advanced: true,
		Default: false, Hint: p.Description,
	}})
	seen["layer_decomposition"] = true
}

// catalogSyncAppendImageMarkup 生成 markup 图片开关；只有主站显式声明 supports_markup 才开放。
func catalogSyncAppendImageMarkup(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	if !src.SupportsMarkup || seen["markup"] {
		return
	}
	*out = append(*out, modelcfg.ParamEntry{Name: "markup", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamImage, Label: "Markup 图片", Open: true, Advanced: true,
		Hint: "作为 markup 独立图片文件随编辑请求发送", VisibleWhen: map[string]any{"op": "i2i"},
	}})
	seen["markup"] = true
}

// catalogSyncAppendImageMask 生成编辑遮罩参数；只有主站显式声明 supports_mask 才开放。
func catalogSyncAppendImageMask(out *modelcfg.ParamSet, seen map[string]bool, src provider.ImageCatalogCapabilities) {
	if !src.SupportsMask || seen["mask"] {
		return
	}
	*out = append(*out, modelcfg.ParamEntry{Name: "mask", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamImage, Label: "编辑遮罩", Open: true, Advanced: true,
		Hint: "只在编辑请求中作为 mask 文件发送", VisibleWhen: map[string]any{"op": "i2i"},
	}})
	seen["mask"] = true
}

// catalogSyncImageParamIssues 校验主站声明的参数均被画布能力覆盖，避免静默丢参数。
func catalogSyncImageParamIssues(src provider.ImageCatalogCapabilities) []modelcfg.Issue {
	issues := make([]modelcfg.Issue, 0)
	for i, p := range src.Parameters {
		if message := catalogSyncImageParamIssueMessage(src, p); message != "" {
			issues = append(issues, modelcfg.Issue{
				Path: fmt.Sprintf("capabilities.parameters[%d]", i), Message: message,
			})
		}
	}
	return append(issues, catalogSyncImagePassthroughIssues(src)...)
}

// catalogSyncImageParamIssueMessage 返回单个图片参数的类型或取值校验错误；合法时返回空串。
func catalogSyncImageParamIssueMessage(src provider.ImageCatalogCapabilities, p provider.ImageCatalogParameter) string {
	name := strings.ToLower(strings.TrimSpace(p.Name))
	switch name {
	case "background":
		if p.Type != "string" {
			return "background 参数类型必须是 string"
		}
	case "thinking_level":
		if p.Type != "string" || len(src.ThinkingLevels) == 0 {
			return "thinking_level 缺少可选值或类型不合法"
		}
	case "layer_decomposition":
		if p.Type != "boolean" {
			return "layer_decomposition 参数类型必须是 boolean"
		}
	case "output_format", "moderation":
		if p.Type != "string" {
			return name + " 参数类型必须是 string"
		}
	case "complexity":
		if p.Type != "string" || len(src.Complexities) == 0 {
			return "complexity 缺少可选值或类型不合法"
		}
	case "output_compression":
		if p.Type != "number" && p.Type != "integer" {
			return "output_compression 参数类型必须是 number"
		}
	default:
		return "画布暂不支持该图片参数：" + p.Name
	}
	return ""
}

// catalogSyncImagePassthroughIssues 校验透传参数白名单，以及 size 透传是否有可选尺寸支撑。
func catalogSyncImagePassthroughIssues(src provider.ImageCatalogCapabilities) []modelcfg.Issue {
	issues := make([]modelcfg.Issue, 0)
	allowed := map[string]bool{
		"size": true, "output_format": true, "output_compression": true,
		"background": true, "moderation": true,
	}
	for i, name := range src.PassthroughParameters {
		normalized := strings.ToLower(strings.TrimSpace(name))
		if !allowed[normalized] {
			issues = append(issues, modelcfg.Issue{
				Path: fmt.Sprintf("capabilities.passthrough_parameters[%d]", i), Message: "画布暂不支持透传参数：" + name,
			})
			continue
		}
		if normalized == "size" && len(uniqueCatalogStrings(src.Sizes)) == 0 {
			issues = append(issues, modelcfg.Issue{
				Path: fmt.Sprintf("capabilities.passthrough_parameters[%d]", i), Message: "已声明透传 size 但目录未提供可选尺寸",
			})
		}
	}
	return issues
}

// catalogSyncImageOutputFormats 返回画布可安全保存的输出格式；透传声明未列出枚举时使用标准三格式。
func catalogSyncImageOutputFormats(src provider.ImageCatalogCapabilities) ([]string, []string) {
	raw := uniqueCatalogStrings(src.OutputFormats)
	if len(raw) == 0 && (catalogSyncImageHasPassthrough(src, "output_format") || catalogSyncImageHasParam(src, "output_format")) {
		raw = []string{"png", "jpeg", "webp"}
	}
	formats := make([]string, 0, len(raw))
	omitted := make([]string, 0)
	for _, value := range raw {
		format := strings.ToLower(strings.TrimSpace(value))
		if format == "" {
			continue
		}
		if format == "png" || format == "jpeg" || format == "webp" || format == "gif" {
			formats = appendUniqueCatalogString(formats, format)
			continue
		}
		omitted = appendUniqueCatalogString(omitted, format)
	}
	return formats, omitted
}

// catalogSyncImageSupportsBackground 判断模型是否显式支持或允许透传 background。
func catalogSyncImageSupportsBackground(src provider.ImageCatalogCapabilities) bool {
	if src.SupportsBackground || catalogSyncImageHasPassthrough(src, "background") || catalogSyncImageHasParam(src, "background") {
		return true
	}
	return false
}

// catalogSyncImageHasPassthrough 判断主站是否声明允许透传指定参数。
func catalogSyncImageHasPassthrough(src provider.ImageCatalogCapabilities, name string) bool {
	for _, value := range src.PassthroughParameters {
		if strings.EqualFold(strings.TrimSpace(value), name) {
			return true
		}
	}
	return false
}

// catalogSyncImageHasOutputCompression 判断模型是否允许压缩质量参数。
func catalogSyncImageHasOutputCompression(src provider.ImageCatalogCapabilities) bool {
	return catalogSyncImageHasPassthrough(src, "output_compression") || catalogSyncImageHasParam(src, "output_compression")
}

// catalogSyncImageHasParam 判断主站 parameters 是否显式声明了指定参数。
func catalogSyncImageHasParam(src provider.ImageCatalogCapabilities, name string) bool {
	_, ok := catalogSyncImageParamByName(src, name)
	return ok
}

// appendUniqueCatalogString 追加尚未出现的字符串，保持原顺序。
func appendUniqueCatalogString(values []string, extra ...string) []string {
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		seen[value] = true
	}
	for _, value := range extra {
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		values = append(values, value)
	}
	return values
}

// catalogSyncImageLocalCapabilityIssues 用最小图片模型包装能力并复用严格校验。
func catalogSyncImageLocalCapabilityIssues(caps modelcfg.Capabilities) []modelcfg.Issue {
	body, err := catalogSyncNewImageBody("catalog-probe", "catalog-probe", "catalog", "catalog-probe", 100, caps, "")
	if err != nil {
		return []modelcfg.Issue{{Path: "capabilities", Message: err.Error()}}
	}
	_, issues := modelcfg.ParseModel(body)
	out := make([]modelcfg.Issue, 0)
	for _, issue := range issues {
		if strings.HasPrefix(issue.Path, "capabilities") || issue.Path == "label" || issue.Path == "deadline" {
			out = append(out, issue)
		}
	}
	return out
}

// catalogSyncNewImageBody 生成新建图片模型草稿；新模型未启用，协议固定为 openai-image 1.4.2。
func catalogSyncNewImageBody(key, label, channel, upstream string, sortNo int, caps modelcfg.Capabilities, hint string) (json.RawMessage, error) {
	body := map[string]any{
		"key": key, "kind": catalogSyncKindImage, "label": label,
		"deadline": "10m", "enabled": false, "sort": sortNo,
		"channels": []any{map[string]any{
			"channel": channel, "upstream_model": upstream,
			"protocol": map[string]any{
				"plugin": catalogSyncImagePlugin, "version": catalogSyncImageVersion,
				"settings": map[string]any{"pathPrefix": "/v1"},
			},
		}},
		"capabilities": caps,
		"pricing":      map[string]any{"billing": modelcfg.BillingPerCall, "external_billing": true, "unit": 0},
	}
	if strings.TrimSpace(hint) != "" {
		body["hint"] = strings.TrimSpace(hint)
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	return raw, nil
}

// catalogSyncExistingPromptMax 读取现有图片模型的提示词上限，同步时保留人工配置的上游限制。
func catalogSyncExistingPromptMax(body map[string]any) (int, bool) {
	caps, ok := body["capabilities"].(map[string]any)
	if !ok {
		return 0, false
	}
	prompt, ok := caps["prompt"].(map[string]any)
	if !ok {
		return 0, false
	}
	value, ok := catalogSyncIntDefault(prompt["max_length"], 0)
	if !ok || value < 1 || value > catalogSyncMaxPrompt {
		return 0, false
	}
	return value, true
}

// catalogSyncSetImageProtocolVersion 只更新版本号，保留渠道 settings 和其他协议字段。
func catalogSyncSetImageProtocolVersion(body map[string]any, version string) bool {
	channels, ok := body["channels"].([]any)
	if !ok || len(channels) == 0 {
		return false
	}
	channel, ok := channels[0].(map[string]any)
	if !ok {
		return false
	}
	protocol, ok := channel["protocol"].(map[string]any)
	if !ok {
		return false
	}
	protocol["version"] = version
	return true
}

// catalogSyncImageVersionNeedsUpgrade 判断已有 openai-image 版本是否需要升级到当前同步版本。
func catalogSyncImageVersionNeedsUpgrade(version string) bool {
	version = strings.TrimPrefix(strings.ToLower(strings.TrimSpace(version)), "v")
	if version == "" {
		return true
	}
	cur := catalogSyncParseVersion(version)
	target := catalogSyncParseVersion(catalogSyncImageVersion)
	if len(cur) != 3 || len(target) != 3 {
		return false
	}
	for i := 0; i < 3; i++ {
		if cur[i] != target[i] {
			return cur[i] < target[i]
		}
	}
	return false
}

// catalogSyncParseVersion 解析 major.minor.patch；无法解析返回 nil，避免误降级未知版本。
func catalogSyncParseVersion(version string) []int {
	parts := strings.Split(version, ".")
	if len(parts) < 3 {
		return nil
	}
	out := make([]int, 3)
	for i := 0; i < 3; i++ {
		n, err := strconv.Atoi(parts[i])
		if err != nil || n < 0 {
			return nil
		}
		out[i] = n
	}
	return out
}

// catalogSyncImageParamByName 按名称查找主站声明的参数。
func catalogSyncImageParamByName(src provider.ImageCatalogCapabilities, name string) (provider.ImageCatalogParameter, bool) {
	for _, p := range src.Parameters {
		if strings.EqualFold(strings.TrimSpace(p.Name), name) {
			return p, true
		}
	}
	return provider.ImageCatalogParameter{}, false
}

// catalogSyncImageParamDescription 返回主站参数说明；缺失返回空串。
func catalogSyncImageParamDescription(src provider.ImageCatalogCapabilities, name string) string {
	if p, ok := catalogSyncImageParamByName(src, name); ok {
		return p.Description
	}
	return ""
}

// uniqueCatalogStrings 去空白、去重并保留首次出现顺序。
func uniqueCatalogStrings(values []string) []string {
	out := make([]string, 0, len(values))
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		out = append(out, value)
	}
	return out
}

// stringOptions 把字符串列表转成模型能力枚举所需的 []any。
func stringOptions(values []string) []any {
	out := make([]any, 0, len(values))
	for _, value := range values {
		out = append(out, value)
	}
	return out
}

// preferredOption 优先返回 preferred，否则返回列表第一项；空列表返回 nil。
func preferredOption(values []string, preferred string) any {
	if len(values) == 0 {
		return nil
	}
	if containsCatalogString(values, preferred) {
		return preferred
	}
	return values[0]
}

// containsCatalogString 判断字符串切片是否包含目标值。
func containsCatalogString(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
