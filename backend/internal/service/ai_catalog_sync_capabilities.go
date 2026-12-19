package service

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
)

var catalogSyncParamNameRe = regexp.MustCompile(`^[a-z][a-z0-9_]{0,31}$`)

// catalogSyncCapabilities 把 sub2api 目录能力转换成画布能力；无法完整解析的能力必须报 issue 并让模型整体跳过。
func catalogSyncCapabilities(item provider.VideoCatalogModel) (modelcfg.Capabilities, []modelcfg.Issue) {
	src := item.Capabilities
	ops, opIssues := catalogSyncKnownOps(src.Ops)
	if len(ops) == 0 {
		return modelcfg.Capabilities{}, opIssues
	}
	refs := catalogSyncRefs(src.Refs, ops)
	prompt := src.Prompt.MaxLength
	if prompt < 1 {
		prompt = catalogSyncDefaultPrompt
	}
	if prompt > catalogSyncMaxPrompt {
		prompt = catalogSyncMaxPrompt
	}
	params, paramIssues := catalogSyncParams(src.Params, item.Defaults, src)
	caps := modelcfg.Capabilities{
		Ops: ops, Refs: refs, Prompt: modelcfg.PromptSpec{MaxLength: prompt}, Params: params,
	}
	issues := append(opIssues, paramIssues...)
	if len(issues) > 0 {
		return caps, issues
	}
	return caps, catalogSyncLocalCapabilityIssues(caps)
}

func catalogSyncKnownOps(raw []string) ([]string, []modelcfg.Issue) {
	allowed := map[string]bool{
		modelcfg.OpT2V: true, modelcfg.OpI2V: true, modelcfg.OpOmni: true, modelcfg.OpFlf: true,
		modelcfg.OpEdit: true, modelcfg.OpExtend: true, modelcfg.OpUpscale: true,
	}
	if len(raw) == 0 {
		return nil, []modelcfg.Issue{{Path: "capabilities.ops", Message: "上游未声明生成方式（ops 为空）"}}
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(raw))
	issues := make([]modelcfg.Issue, 0)
	for _, value := range raw {
		op := strings.ToLower(strings.TrimSpace(value))
		if !allowed[op] {
			issues = append(issues, modelcfg.Issue{
				Path: "capabilities.ops", Message: "画布暂不支持视频生成方式：" + strings.TrimSpace(value),
			})
			continue
		}
		if seen[op] {
			continue
		}
		seen[op] = true
		out = append(out, op)
	}
	if len(out) == 0 {
		return nil, []modelcfg.Issue{{Path: "capabilities.ops", Message: "上游声明的生成方式均不受支持"}}
	}
	return out, issues
}

// catalogSyncRefs 转换三类参考素材上限；支持源视频 op 时补齐源视频大小限制。
func catalogSyncRefs(src provider.VideoCatalogRefs, ops []string) modelcfg.Refs {
	image := catalogSyncRef(src.Image, 10)
	video := catalogSyncRef(src.Video, 100)
	audio := catalogSyncRef(src.Audio, 20)
	if !src.Video.On && catalogSyncHasSourceVideoOp(ops) {
		// 编辑 / 延展 / 超分的源视频是固有输入：不打开参考视频开关，但固定 1 个并补齐 max_mb，避免限额变成 0。
		video.Max = 1
		video.MaxMB = catalogSyncRefMaxMB(src.Video.MaxMB, 100)
	}
	return modelcfg.Refs{Image: image, Video: video, Audio: audio}
}

// catalogSyncHasSourceVideoOp 判断生成方式是否包含 edit / extend / upscale 这类源视频 op。
func catalogSyncHasSourceVideoOp(ops []string) bool {
	for _, op := range ops {
		switch op {
		case modelcfg.OpEdit, modelcfg.OpExtend, modelcfg.OpUpscale:
			return true
		}
	}
	return false
}

// catalogSyncRef 转换单个参考素材开关、数量与大小上限；关闭时保持零值。
func catalogSyncRef(src provider.VideoCatalogRefSpec, defaultMB int) modelcfg.RefSpec {
	out := modelcfg.RefSpec{On: src.On}
	if !src.On {
		return out
	}
	out.Max = src.Max
	if out.Max < 1 {
		out.Max = 1
	}
	if out.Max > catalogSyncMaxRefCount {
		out.Max = catalogSyncMaxRefCount
	}
	out.MaxMB = catalogSyncRefMaxMB(src.MaxMB, defaultMB)
	return out
}

// catalogSyncRefMaxMB 规范化参考素材大小上限：缺失补默认值，超上限截断。
func catalogSyncRefMaxMB(raw, defaultMB int) int {
	if raw < 1 {
		raw = defaultMB
	}
	if raw > catalogSyncMaxRefMB {
		raw = catalogSyncMaxRefMB
	}
	return raw
}

// catalogSyncParams 转换上游参数并补齐顶层标准参数；任何无法完整解析的项都返回 issue 让模型跳过。
func catalogSyncParams(src []provider.VideoCatalogParam, defaults map[string]any, caps provider.VideoCatalogCapabilities) (modelcfg.ParamSet, []modelcfg.Issue) {
	out := make(modelcfg.ParamSet, 0, len(src))
	issues := make([]modelcfg.Issue, 0)
	seen := map[string]bool{}
	for i, p := range src {
		name := strings.ToLower(strings.TrimSpace(p.Name))
		if name == "" || !catalogSyncParamNameRe.MatchString(name) {
			issues = append(issues, modelcfg.Issue{
				Path: fmt.Sprintf("capabilities.params[%d]", i), Message: "参数名不合法",
			})
			continue
		}
		if seen[name] {
			issues = append(issues, modelcfg.Issue{
				Path: "capabilities.params." + name, Message: "参数名重复",
			})
			continue
		}
		field, issue := catalogSyncParamField(name, p, defaults)
		if issue != "" {
			issues = append(issues, modelcfg.Issue{Path: "capabilities.params." + name, Message: issue})
			continue
		}
		seen[name] = true
		out = append(out, modelcfg.ParamEntry{Name: name, ParamField: field})
	}
	// 上游若只给顶层 durations / resolutions / aspect_ratios，则补齐对应的标准参数。
	catalogSyncEnsureStandardParams(&out, seen, defaults, caps)
	issues = append(issues, catalogSyncDependencyIssues(out)...)
	catalogSyncPruneDependencies(&out)
	return out, issues
}

// catalogSyncParamField 按上游类型分派单个生成参数转换；未知类型返回可读 issue。
func catalogSyncParamField(name string, p provider.VideoCatalogParam, defaults map[string]any) (modelcfg.ParamField, string) {
	defaultValue := p.Default
	if defaultValue == nil && defaults != nil {
		defaultValue = defaults[name]
	}
	switch strings.ToLower(strings.TrimSpace(p.Type)) {
	case modelcfg.ParamEnum:
		return catalogSyncEnumParam(name, p, defaultValue)
	case modelcfg.ParamNumber:
		return catalogSyncNumberParam(name, p, defaultValue)
	case modelcfg.ParamBoolean:
		return catalogSyncBooleanParam(name, p, defaultValue)
	case modelcfg.ParamString:
		return catalogSyncStringParam(name, p, defaultValue)
	case modelcfg.ParamImage:
		return catalogSyncImageParam(name, p, defaultValue)
	default:
		return modelcfg.ParamField{}, "不支持的参数类型"
	}
}

// catalogSyncEnumParam 转换枚举参数；缺少可选值时让模型整体跳过，避免生成空选项控件。
func catalogSyncEnumParam(name string, p provider.VideoCatalogParam, defaultValue any) (modelcfg.ParamField, string) {
	options := catalogSyncUniqueOptions(p.Options)
	if len(options) == 0 {
		return modelcfg.ParamField{}, "enum 参数缺少可选值"
	}
	return modelcfg.ParamField{
		Type: modelcfg.ParamEnum, Label: catalogSyncLabel(p.Label, name), Open: p.Open,
		Hint: p.Hint, Advanced: p.Advanced, Options: options, Default: catalogSyncEnumDefault(options, defaultValue),
		Unit: p.Unit, VisibleWhen: cloneCondition(p.VisibleWhen), AllowedWhen: cloneAllowedWhen(p.AllowedWhen),
	}, ""
}

// catalogSyncBooleanParam 转换布尔参数；默认值类型不合法时 fail-closed。
func catalogSyncBooleanParam(name string, p provider.VideoCatalogParam, defaultValue any) (modelcfg.ParamField, string) {
	value := false
	if defaultValue != nil {
		b, ok := defaultValue.(bool)
		if !ok {
			return modelcfg.ParamField{}, "boolean 参数默认值必须是布尔值"
		}
		value = b
	}
	return modelcfg.ParamField{
		Type: modelcfg.ParamBoolean, Label: catalogSyncLabel(p.Label, name), Open: p.Open,
		Hint: p.Hint, Advanced: p.Advanced, Default: value, Unit: p.Unit,
		VisibleWhen: cloneCondition(p.VisibleWhen), AllowedWhen: cloneAllowedWhen(p.AllowedWhen),
	}, ""
}

// catalogSyncStringParam 转换文本参数；保留模型声明的 string 能力并校验默认值类型。
func catalogSyncStringParam(name string, p provider.VideoCatalogParam, defaultValue any) (modelcfg.ParamField, string) {
	if len(p.Options) > 0 {
		return modelcfg.ParamField{}, "string 参数不支持可选值定义"
	}
	value := ""
	if defaultValue != nil {
		s, ok := defaultValue.(string)
		if !ok {
			return modelcfg.ParamField{}, "string 参数默认值必须是文本"
		}
		value = s
	}
	var fieldDefault any
	if defaultValue != nil || !p.Open {
		fieldDefault = value
	}
	return modelcfg.ParamField{
		Type: modelcfg.ParamString, Label: catalogSyncLabel(p.Label, name), Open: p.Open,
		Hint: p.Hint, Advanced: p.Advanced, Default: fieldDefault, Unit: p.Unit,
		VisibleWhen: cloneCondition(p.VisibleWhen), AllowedWhen: cloneAllowedWhen(p.AllowedWhen),
	}, ""
}

// catalogSyncImageParam 转换单图参数；上游若声明了不支持的选项或默认值则跳过该模型。
func catalogSyncImageParam(name string, p provider.VideoCatalogParam, defaultValue any) (modelcfg.ParamField, string) {
	if len(p.Options) > 0 || defaultValue != nil {
		return modelcfg.ParamField{}, "image 参数不支持可选值或默认值"
	}
	return modelcfg.ParamField{
		Type: modelcfg.ParamImage, Label: catalogSyncLabel(p.Label, name), Open: p.Open,
		Hint: p.Hint, Advanced: p.Advanced, VisibleWhen: cloneCondition(p.VisibleWhen),
		AllowedWhen: cloneAllowedWhen(p.AllowedWhen),
	}, ""
}

// catalogSyncNumberParam 转换数值参数；保留离散选项，并用 min / max / step 表达范围。
func catalogSyncNumberParam(name string, p provider.VideoCatalogParam, rawDefault any) (modelcfg.ParamField, string) {
	// 上游 number.Options 原样保留，不改成 enum，也不把离散选项压成连续范围。
	options := append([]any(nil), p.Options...)
	optionInts, optionsOK := catalogSyncNumberOptionInts(options)
	if len(options) > 0 && !optionsOK {
		return modelcfg.ParamField{}, "number 参数的离散选项必须是整数"
	}
	minVal, maxVal, issue := catalogSyncNumberBounds(p, optionInts)
	if issue != "" {
		return modelcfg.ParamField{}, issue
	}
	stepVal, issue := catalogSyncNumberStep(p, optionInts)
	if issue != "" {
		return modelcfg.ParamField{}, issue
	}
	value, issue := catalogSyncNumberDefault(rawDefault, minVal, maxVal, options, optionInts)
	if issue != "" {
		return modelcfg.ParamField{}, issue
	}
	minCopy, maxCopy := minVal, maxVal
	field := modelcfg.ParamField{
		Type: modelcfg.ParamNumber, Label: catalogSyncLabel(p.Label, name), Open: p.Open,
		Hint: p.Hint, Advanced: p.Advanced, Default: value, Min: &minCopy, Max: &maxCopy,
		Unit: p.Unit, VisibleWhen: cloneCondition(p.VisibleWhen), MultipleOf: p.MultipleOf,
		PairWith: p.PairWith, MinProduct: p.MinProduct, MaxProduct: p.MaxProduct,
		MaxAspectRatio: p.MaxAspectRatio, AllowedWhen: cloneAllowedWhen(p.AllowedWhen),
	}
	if len(options) > 0 {
		field.Options = options
	}
	if p.Step != nil {
		stepCopy := stepVal
		field.Step = &stepCopy
	} else if len(optionInts) > 0 {
		stepCopy := stepVal
		field.Step = &stepCopy
	}
	return field, ""
}

// catalogSyncEnsureStandardParams 用顶层 durations / resolutions / aspect_ratios 补齐标准参数。
func catalogSyncEnsureStandardParams(out *modelcfg.ParamSet, seen map[string]bool, defaults map[string]any, caps provider.VideoCatalogCapabilities) {
	catalogSyncAppendDuration(out, seen, defaults, caps.Durations)
	catalogSyncAppendStringEnum(out, seen, "resolution", "清晰度", caps.Resolutions, defaults["resolution"])
	catalogSyncAppendStringEnum(out, seen, "aspect_ratio", "画面比例", caps.AspectRatios, defaults["aspect_ratio"])
}

// catalogSyncAppendDuration 用顶层 durations 构造 number 参数：保留精确选项，并用 min / max / step 表达范围。
func catalogSyncAppendDuration(out *modelcfg.ParamSet, seen map[string]bool, defaults map[string]any, durations []int) {
	if seen["duration"] || len(durations) == 0 {
		return
	}
	values := make([]int, 0, len(durations))
	unique := map[int]bool{}
	for _, d := range durations {
		if !unique[d] {
			unique[d] = true
			values = append(values, d)
		}
	}
	sort.Ints(values)
	minVal, maxVal := values[0], values[len(values)-1]
	stepVal := catalogSyncDiscreteStep(values)
	options := make([]any, 0, len(values))
	for _, d := range values {
		options = append(options, d)
	}
	def := values[0]
	if rawDefault := defaults["duration"]; rawDefault != nil {
		if parsed, ok := catalogSyncIntDefault(rawDefault, minVal); ok && unique[parsed] {
			def = parsed
		}
	}
	minCopy, maxCopy, stepCopy := minVal, maxVal, stepVal
	*out = append(*out, modelcfg.ParamEntry{Name: "duration", ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamNumber, Label: "时长", Open: true, Options: options,
		Default: def, Min: &minCopy, Max: &maxCopy, Step: &stepCopy, Unit: "秒",
	}})
	seen["duration"] = true
}

// catalogSyncAppendStringEnum 把顶层 resolutions / aspect_ratios 补成字符串枚举参数。
func catalogSyncAppendStringEnum(out *modelcfg.ParamSet, seen map[string]bool, name, label string, values []string, defaultValue any) {
	if seen[name] || len(values) == 0 {
		return
	}
	rawOptions := make([]any, 0, len(values))
	for _, value := range values {
		rawOptions = append(rawOptions, value)
	}
	options := catalogSyncUniqueOptions(rawOptions)
	*out = append(*out, modelcfg.ParamEntry{Name: name, ParamField: modelcfg.ParamField{
		Type: modelcfg.ParamEnum, Label: label, Open: true, Options: options,
		Default: catalogSyncEnumDefault(options, defaultValue),
	}})
	seen[name] = true
}

// catalogSyncUniqueOptions 去重可选值并保持首次出现的顺序。
func catalogSyncUniqueOptions(raw []any) []any {
	out := make([]any, 0, len(raw))
	seen := make(map[string]bool, len(raw))
	for _, option := range raw {
		keyBytes, err := json.Marshal(option)
		if err != nil {
			continue
		}
		key := string(keyBytes)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, option)
	}
	return out
}

// catalogSyncEnumDefault 在可选值里匹配默认值；无法匹配时退回第一项。
func catalogSyncEnumDefault(options []any, raw any) any {
	if len(options) == 0 {
		return nil
	}
	if raw != nil {
		rawBytes, err := json.Marshal(raw)
		if err == nil {
			for _, option := range options {
				if optionBytes, err := json.Marshal(option); err == nil && bytes.Equal(optionBytes, rawBytes) {
					return option
				}
			}
		}
	}
	return options[0]
}

// catalogSyncDependencyIssues 找出条件依赖 / 配对参数引用了不存在参数的问题，避免静默裁剪后能力不完整。
func catalogSyncDependencyIssues(params modelcfg.ParamSet) []modelcfg.Issue {
	names := make(map[string]bool, len(params))
	for _, e := range params {
		names[e.Name] = true
	}
	issues := make([]modelcfg.Issue, 0)
	for _, e := range params {
		issues = append(issues, catalogSyncConditionIssues("capabilities.params."+e.Name+".visible_when", e.VisibleWhen, names)...)
		for i, rule := range e.AllowedWhen {
			path := fmt.Sprintf("capabilities.params.%s.allowed_when[%d].when", e.Name, i)
			issues = append(issues, catalogSyncConditionIssues(path, rule.When, names)...)
		}
		if e.PairWith != "" && !names[e.PairWith] {
			issues = append(issues, modelcfg.Issue{
				Path: "capabilities.params." + e.Name + ".pair_with", Message: "配对参数不存在",
			})
		}
	}
	return issues
}

// catalogSyncConditionIssues 检查条件 map 里除 op 外的参数名是否都存在。
func catalogSyncConditionIssues(path string, cond map[string]any, names map[string]bool) []modelcfg.Issue {
	issues := make([]modelcfg.Issue, 0)
	for key := range cond {
		if key == "op" || names[key] {
			continue
		}
		issues = append(issues, modelcfg.Issue{Path: path + "." + key, Message: "引用的参数不存在"})
	}
	return issues
}

// catalogSyncPruneDependencies 裁剪指向不存在参数的条件与约束，保持最终配置可解析。
func catalogSyncPruneDependencies(out *modelcfg.ParamSet) {
	names := make(map[string]bool, len(*out))
	for _, e := range *out {
		names[e.Name] = true
	}
	for i := range *out {
		f := &(*out)[i].ParamField
		f.VisibleWhen = pruneCondition(f.VisibleWhen, names)
		f.AllowedWhen = pruneAllowedWhen(f.AllowedWhen, names)
		if f.PairWith != "" && !names[f.PairWith] {
			f.PairWith = ""
			f.MinProduct, f.MaxProduct, f.MaxAspectRatio = nil, nil, nil
		}
	}
}

// catalogSyncLocalCapabilityIssues 复用 modelcfg 的严格校验，返回 capabilities / prompt / deadline 相关的问题。
func catalogSyncLocalCapabilityIssues(caps modelcfg.Capabilities) []modelcfg.Issue {
	// 用一个最小合法模型包装能力，复用 modelcfg 的严格上限校验；pricing 用外部计费占位。
	body, err := catalogSyncNewBody("catalog-probe", "catalog-probe", "catalog", "catalog-probe", 100, caps)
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

// catalogSyncNewBody 生成新建模型草稿正文；新建模型一律未启用，协议固定为已审查的 new-api-video 3.0.0。
func catalogSyncNewBody(key, label, channel, upstream string, sortNo int, caps modelcfg.Capabilities) (json.RawMessage, error) {
	body := map[string]any{
		"key": key, "kind": catalogSyncDefaultKind, "label": label,
		"deadline": "30m", "enabled": false, "sort": sortNo,
		"channels": []any{map[string]any{
			"channel": channel, "upstream_model": upstream,
			"protocol": map[string]any{"plugin": catalogSyncNewPlugin, "version": catalogSyncNewVersion, "settings": map[string]any{}},
		}},
		"capabilities": caps,
		"pricing":      map[string]any{"billing": modelcfg.BillingPerCall, "external_billing": true, "unit": 0},
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	return raw, nil
}
