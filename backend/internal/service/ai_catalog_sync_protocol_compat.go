package service

import (
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"video-canvas/internal/provider/modelcfg"
)

// catalogSyncLegacyOps 是旧版 new-api-video（按 2.3.0 上限）实际支持的生成方式。
var catalogSyncLegacyOps = []string{
	modelcfg.OpT2V, modelcfg.OpI2V, modelcfg.OpOmni, modelcfg.OpFlf,
}

// catalogSyncLegacyParams 是旧版 new-api-video（按 2.3.0 上限）实际支持的能力参数名。
var catalogSyncLegacyParams = []string{"duration", "resolution", "aspect_ratio"}

// catalogSyncLegacyCompatibilityIssues 检查已有模型的旧协议能否执行目标能力。
// 仅约束 new-api-video 主版本小于 3 的模型；其他插件和 3.x 及以上版本保持原有同步行为。
func catalogSyncLegacyCompatibilityIssues(body map[string]any, caps modelcfg.Capabilities) []modelcfg.Issue {
	plugin, version, settings := catalogSyncProtocolOf(body)
	plugin, version = strings.TrimSpace(plugin), strings.TrimSpace(version)
	if plugin != catalogSyncNewPlugin || !catalogSyncLegacyVersion(version) {
		return nil
	}
	if version == "" {
		version = "未知版本"
	}
	dialect := catalogSyncLegacyDialect(settings)
	issues := catalogSyncLegacyOpIssues(version, caps.Ops)
	issues = append(issues, catalogSyncLegacyDialectIssues(version, dialect, caps)...)
	issues = append(issues, catalogSyncLegacyParamIssues(version, caps.Params)...)
	return issues
}

// catalogSyncLegacyVersion 判断已登记的 new-api-video 是否仍受 2.3.0 的能力上限约束。
// 3.x 及以上的新协议按后续版本兼容处理；空版本或无法解析的版本保守按旧协议处理。
func catalogSyncLegacyVersion(version string) bool {
	version = strings.TrimPrefix(strings.ToLower(strings.TrimSpace(version)), "v")
	if version == "" {
		return true
	}
	major := version
	if cut := strings.IndexAny(version, ".-+"); cut >= 0 {
		major = version[:cut]
	}
	value, err := strconv.Atoi(major)
	if err != nil {
		return true
	}
	return value < 3
}

// catalogSyncProtocolOf 从已解码的模型正文里取 channels[0].protocol 的插件、版本与设置。
func catalogSyncProtocolOf(body map[string]any) (string, string, map[string]any) {
	channels, _ := body["channels"].([]any)
	if len(channels) == 0 {
		return "", "", nil
	}
	channel, _ := channels[0].(map[string]any)
	protocol, _ := channel["protocol"].(map[string]any)
	plugin, _ := protocol["plugin"].(string)
	version, _ := protocol["version"].(string)
	settings, _ := protocol["settings"].(map[string]any)
	return plugin, version, settings
}

// catalogSyncLegacyDialect 按 2.3.0 插件 inputDialect 的规则取接口方言：缺省或未知值都按 jws。
func catalogSyncLegacyDialect(settings map[string]any) string {
	dialect, _ := settings["dialect"].(string)
	switch dialect {
	case "xai", "jws-full":
		return dialect
	default:
		return "jws"
	}
}

// catalogSyncLegacyOpIssues 找出旧插件无法正确执行的生成方式（edit / extend / upscale）。
func catalogSyncLegacyOpIssues(version string, ops []string) []modelcfg.Issue {
	unsupported := make([]string, 0)
	seen := map[string]bool{}
	for _, op := range ops {
		if slices.Contains(catalogSyncLegacyOps, op) || seen[op] {
			continue
		}
		seen[op] = true
		unsupported = append(unsupported, op)
	}
	if len(unsupported) == 0 {
		return nil
	}
	return []modelcfg.Issue{catalogSyncLegacyIssue("capabilities.ops", version,
		"不支持生成方式 "+strings.Join(unsupported, " / "))}
}

// catalogSyncLegacyDialectIssues 检查目标能力与旧插件 dialect 是否匹配：
// jws 只接收图片且不支持首尾帧；xai 只接收图片（首尾帧 / reference_images）；只有 jws-full 接收视频与音频。
func catalogSyncLegacyDialectIssues(version, dialect string, caps modelcfg.Capabilities) []modelcfg.Issue {
	var issues []modelcfg.Issue
	if dialect == "jws" && slices.Contains(caps.Ops, modelcfg.OpFlf) {
		issues = append(issues, catalogSyncLegacyIssue("capabilities.ops", version,
			"的 jws 方言不支持首尾帧（flf）"))
	}
	if dialect == "jws-full" {
		return issues
	}
	if caps.Refs.Video.On {
		issues = append(issues, catalogSyncLegacyIssue("capabilities.refs.video", version,
			fmt.Sprintf("的 %s 方言不接收参考视频（videos）", dialect)))
	}
	if caps.Refs.Audio.On {
		issues = append(issues, catalogSyncLegacyIssue("capabilities.refs.audio", version,
			fmt.Sprintf("的 %s 方言不接收参考音频（audios）", dialect)))
	}
	return issues
}

// catalogSyncLegacyParamIssues 检查旧插件能读取的参数：只允许 duration / resolution / aspect_ratio，
// 并拒绝 string 参数及 generate_audio / seed 等 3.0.0 才透传的新参数。
func catalogSyncLegacyParamIssues(version string, params modelcfg.ParamSet) []modelcfg.Issue {
	issues := make([]modelcfg.Issue, 0)
	for _, entry := range params {
		path := "capabilities.params." + entry.Name
		if entry.Type == modelcfg.ParamString {
			issues = append(issues, catalogSyncLegacyIssue(path, version,
				"不支持 string 文本参数 "+entry.Name))
			continue
		}
		if !slices.Contains(catalogSyncLegacyParams, entry.Name) {
			issues = append(issues, catalogSyncLegacyIssue(path, version,
				fmt.Sprintf("不支持参数 %s（仅支持 duration / resolution / aspect_ratio）", entry.Name)))
			continue
		}
		if msg := catalogSyncLegacyParamTypeIssue(entry); msg != "" {
			issues = append(issues, catalogSyncLegacyIssue(path, version, msg))
		}
	}
	return issues
}

// catalogSyncLegacyParamTypeIssue 检查旧插件读取参数值的类型要求：
// duration 走 toNumber，接受 number 或可转数字的枚举；resolution / aspect_ratio 只发送字符串。
func catalogSyncLegacyParamTypeIssue(entry modelcfg.ParamEntry) string {
	switch entry.Name {
	case "duration":
		if entry.Type == modelcfg.ParamNumber ||
			(entry.Type == modelcfg.ParamEnum && catalogSyncLegacyNumericOptions(entry.Options)) {
			return ""
		}
		return fmt.Sprintf("的 duration 参数只兼容 number 或数值枚举（当前 %s）", entry.Type)
	case "resolution", "aspect_ratio":
		if entry.Type == modelcfg.ParamEnum && catalogSyncLegacyStringOptions(entry.Options) {
			return ""
		}
		return fmt.Sprintf("的 %s 参数只兼容字符串枚举（当前 %s）", entry.Name, entry.Type)
	default:
		return ""
	}
}

// catalogSyncLegacyNumericOptions 判断枚举选项是否都能被旧插件 toNumber 转成数字。
func catalogSyncLegacyNumericOptions(options []any) bool {
	if len(options) == 0 {
		return false
	}
	for _, option := range options {
		if !catalogSyncLegacyNumeric(option) {
			return false
		}
	}
	return true
}

// catalogSyncLegacyNumeric 判断单个枚举值能否被旧插件 toNumber 解析。
func catalogSyncLegacyNumeric(raw any) bool {
	switch v := raw.(type) {
	case json.Number:
		_, err := v.Float64()
		return err == nil
	case float64, float32, int, int64:
		return true
	case string:
		trimmed := strings.TrimSpace(v)
		if trimmed == "" {
			return false
		}
		_, err := strconv.ParseFloat(trimmed, 64)
		return err == nil
	default:
		return false
	}
}

// catalogSyncLegacyStringOptions 判断枚举选项是否全部是字符串；旧插件对非字符串会静默丢弃。
func catalogSyncLegacyStringOptions(options []any) bool {
	if len(options) == 0 {
		return false
	}
	for _, option := range options {
		if _, ok := option.(string); !ok {
			return false
		}
	}
	return true
}

// catalogSyncLegacyIssue 统一生成带人工升级指引的旧协议兼容性 issue。
func catalogSyncLegacyIssue(path, version, detail string) modelcfg.Issue {
	return modelcfg.Issue{
		Path: path,
		Message: fmt.Sprintf("旧协议 new-api-video@%s %s；请先人工升级该模型到 new-api-video %s 后再同步",
			version, detail, catalogSyncNewVersion),
	}
}
