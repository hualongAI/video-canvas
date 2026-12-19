package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
)

// catalogSyncPlanModel 为目录中的一条模型计算动作与待写正文。
func (s *AIConfigService) catalogSyncPlanModel(ctx context.Context, channel string, item provider.VideoCatalogModel, byUpstream map[string]catalogSyncExisting, taken map[string]bool, nextSort *int, seen map[string]bool) (catalogSyncStoredModel, error) {
	name := strings.TrimSpace(item.ID)
	if name == "" || seen[name] {
		return catalogSyncStoredModel{}, nil
	}
	seen[name] = true
	item.ID = name
	caps, issues := catalogSyncCapabilities(item)
	displayName := strings.TrimSpace(item.DisplayName)
	if displayName == "" {
		displayName = name
	}
	existing, found := byUpstream[name]
	if !found {
		return catalogSyncPlanNew(channel, item, displayName, caps, issues, taken, nextSort), nil
	}
	return s.catalogSyncPlanExisting(ctx, existing, item, displayName, caps, issues), nil
}

// catalogSyncPlanNew 生成新模型草稿；新建模型一律未启用，需人工确认后单独启用。
func catalogSyncPlanNew(channel string, item provider.VideoCatalogModel, displayName string, caps modelcfg.Capabilities, issues []modelcfg.Issue, taken map[string]bool, nextSort *int) catalogSyncStoredModel {
	key := importModelKey(item.ID, channel, taken)
	sortNo := *nextSort
	*nextSort += 10
	body, err := catalogSyncNewBody(key, displayName, channel, item.ID, sortNo, caps)
	out := catalogSyncStoredModel{Key: key, UpstreamModel: item.ID, DisplayName: displayName}
	if len(issues) > 0 {
		out.Action, out.Issue = "skipped", aiFormatIssues(issues)
		return out
	}
	if err != nil {
		out.Action, out.Issue = "skipped", err.Error()
		return out
	}
	parsed, parseIssues := modelcfg.ParseModel(body)
	if len(parseIssues) > 0 || parsed == nil {
		out.Action, out.Issue = "skipped", "模型草稿校验未通过："+aiFormatIssues(parseIssues)
		return out
	}
	taken[key] = true
	out.Action = "create"
	out.AfterBody = body
	out.AfterFingerprint = catalogSyncFingerprint(body, false, sortNo)
	out.After = catalogSyncSummaryOf(*parsed, false, sortNo)
	return out
}

// catalogSyncPlanExisting 只更新已有模型的 capabilities（标签为空才补展示名），保留启停、排序、渠道与协议。
func (s *AIConfigService) catalogSyncPlanExisting(ctx context.Context, existing catalogSyncExisting, item provider.VideoCatalogModel, displayName string, caps modelcfg.Capabilities, issues []modelcfg.Issue) catalogSyncStoredModel {
	out := catalogSyncStoredModel{
		Key: existing.Key, UpstreamModel: item.ID, DisplayName: displayName,
		BeforeBody:        append(json.RawMessage(nil), existing.Body...),
		BeforeFingerprint: catalogSyncFingerprint(existing.Body, existing.Enabled, existing.Sort),
	}
	var before map[string]any
	if err := decodeCatalogJSON(existing.Body, &before); err != nil {
		out.Action, out.Issue = "skipped", "现有模型正文不是合法 JSON 对象"
		return out
	}
	out.Before = catalogSyncExistingSummary(before, existing)
	if len(issues) > 0 {
		out.Action, out.Issue = "skipped", aiFormatIssues(issues)
		return out
	}
	if kind, _ := before["kind"].(string); strings.TrimSpace(kind) != catalogSyncDefaultKind {
		out.Action, out.Issue = "skipped", "同名上游模型不是视频类型，拒绝覆盖"
		return out
	}
	// 旧版 new-api-video 不认识 3.0.0 新增能力；目标能力超出旧插件支持范围时必须跳过，
	// 保留原协议版本与模型配置，提示先人工升级，避免把提交时才报错的半成品写进旧模型。
	if legacyIssues := catalogSyncLegacyCompatibilityIssues(before, caps); len(legacyIssues) > 0 {
		out.Action, out.Issue = "skipped", aiFormatIssues(legacyIssues)
		return out
	}
	beforeCaps, _ := json.Marshal(before["capabilities"])
	newCaps, _ := json.Marshal(caps)
	if catalogSyncCapabilitySignature(beforeCaps) == catalogSyncCapabilitySignature(newCaps) {
		out.Action = "unchanged"
		out.After = out.Before
		return out
	}
	before["capabilities"] = caps
	if label, _ := before["label"].(string); strings.TrimSpace(label) == "" {
		before["label"] = displayName
	}
	afterBody, err := json.Marshal(before)
	if err != nil {
		out.Action, out.Issue = "skipped", "编码更新后的模型配置失败"
		return out
	}
	if existing.Enabled {
		if _, err := s.checkEnableable(ctx, existing.Key, afterBody); err != nil {
			out.Action, out.Issue = "skipped", "已启用模型更新后无法通过启用检查："+catalogSyncBusinessMessage(err)
			return out
		}
	}
	out.AfterBody = afterBody
	out.AfterFingerprint = catalogSyncFingerprint(afterBody, existing.Enabled, existing.Sort)
	if parsed, parseErr := modelcfg.ParseModel(afterBody); parseErr == nil && parsed != nil {
		out.After = catalogSyncSummaryOf(*parsed, existing.Enabled, existing.Sort)
	} else {
		out.After = catalogSyncSummaryFromBody(afterBody, existing.Enabled, existing.Sort)
	}
	out.Action = "update"
	return out
}

func summarizeCatalogSync(models []catalogSyncStoredModel) CatalogSyncSummary {
	var summary CatalogSyncSummary
	for _, m := range models {
		switch m.Action {
		case "create":
			summary.Create++
		case "update":
			summary.Update++
		case "unchanged":
			summary.Unchanged++
		default:
			summary.Skipped++
		}
	}
	return summary
}

func catalogSyncCapabilitySignature(raw []byte) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var caps modelcfg.Capabilities
	if err := json.Unmarshal(trimmed, &caps); err == nil {
		// JSONB 会重排对象键，重新解码后 ParamSet 的顺序可能变成字母序；
		// 参数展示顺序属于写入顺序，不参与“能力是否变化”的判定，避免每次预览都误报 update。
		params := append(modelcfg.ParamSet(nil), caps.Params...)
		sort.SliceStable(params, func(i, j int) bool { return params[i].Name < params[j].Name })
		caps.Params = params
		if canonical, err := json.Marshal(caps); err == nil {
			sum := sha256.Sum256(canonical)
			return hex.EncodeToString(sum[:])
		}
	}
	sum := sha256.Sum256(trimmed)
	return hex.EncodeToString(sum[:])
}

func catalogSyncFingerprint(body []byte, enabled bool, sortNo int) string {
	canonical := body
	var value any
	if decodeCatalogJSON(body, &value) == nil {
		if raw, err := json.Marshal(value); err == nil {
			canonical = raw
		}
	}
	sum := sha256.New()
	_, _ = sum.Write(canonical)
	_, _ = fmt.Fprintf(sum, "|%t|%d", enabled, sortNo)
	return hex.EncodeToString(sum.Sum(nil))
}

func decodeCatalogJSON(raw []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	return dec.Decode(dst)
}

func catalogSyncSummaryOf(cfg modelcfg.ModelConfig, enabled bool, sortNo int) *CatalogSyncModelSummary {
	summary := &CatalogSyncModelSummary{
		Label: cfg.Label, Enabled: enabled, Sort: sortNo,
		Ops:        append([]string(nil), cfg.Capabilities.Ops...),
		ParamNames: catalogSyncParamNames(cfg.Capabilities.Params),
	}
	if len(cfg.Channels) > 0 {
		summary.UpstreamModel = cfg.Channels[0].UpstreamModel
		if p := cfg.Channels[0].Protocol; p != nil {
			summary.Plugin, summary.PluginVersion = p.Plugin, p.Version
		}
	}
	return summary
}

func catalogSyncParamNames(params modelcfg.ParamSet) []string {
	out := make([]string, 0, len(params))
	for _, p := range params {
		out = append(out, p.Name)
	}
	return out
}

func catalogSyncExistingSummary(body map[string]any, existing catalogSyncExisting) *CatalogSyncModelSummary {
	summary := &CatalogSyncModelSummary{Enabled: existing.Enabled, Sort: existing.Sort, UpstreamModel: existing.UpstreamModel}
	if label, ok := body["label"].(string); ok {
		summary.Label = label
	}
	catalogSyncFillChannelSummary(body, summary)
	catalogSyncFillCapabilitySummary(body, summary)
	return summary
}

func catalogSyncFillChannelSummary(body map[string]any, summary *CatalogSyncModelSummary) {
	channels, ok := body["channels"].([]any)
	if !ok || len(channels) == 0 {
		return
	}
	ch, ok := channels[0].(map[string]any)
	if !ok {
		return
	}
	if upstream, ok := ch["upstream_model"].(string); ok {
		summary.UpstreamModel = upstream
	}
	p, ok := ch["protocol"].(map[string]any)
	if !ok {
		return
	}
	summary.Plugin, _ = p["plugin"].(string)
	summary.PluginVersion, _ = p["version"].(string)
}

func catalogSyncFillCapabilitySummary(body map[string]any, summary *CatalogSyncModelSummary) {
	caps, ok := body["capabilities"].(map[string]any)
	if !ok {
		return
	}
	if ops, ok := caps["ops"].([]any); ok {
		for _, op := range ops {
			if s, ok := op.(string); ok {
				summary.Ops = append(summary.Ops, s)
			}
		}
	}
	if params, ok := caps["params"].(map[string]any); ok {
		for name := range params {
			summary.ParamNames = append(summary.ParamNames, name)
		}
		sort.Strings(summary.ParamNames)
	}
}

func catalogSyncSummaryFromBody(body json.RawMessage, enabled bool, sortNo int) *CatalogSyncModelSummary {
	var raw map[string]any
	if decodeCatalogJSON(body, &raw) != nil {
		return nil
	}
	return catalogSyncExistingSummary(raw, catalogSyncExisting{Enabled: enabled, Sort: sortNo})
}

// catalogSyncNumberBounds 从上游 min / max 或离散选项推导数值范围，缺少完整范围时拒绝生成半成品参数。
func catalogSyncNumberBounds(p provider.VideoCatalogParam, optionInts []int) (int, int, string) {
	minVal, maxVal := 0, 0
	switch {
	case p.Min != nil && p.Max != nil:
		minVal, maxVal = *p.Min, *p.Max
	case p.Min == nil && p.Max == nil && len(optionInts) > 0:
		minVal, maxVal = optionInts[0], optionInts[len(optionInts)-1]
	default:
		return 0, 0, "number 参数缺少完整的最小值和最大值"
	}
	if minVal < 0 || minVal > maxVal {
		return 0, 0, "number 参数的取值范围不合法"
	}
	return minVal, maxVal, ""
}

// catalogSyncNumberStep 优先保留上游步长，缺失时按离散选项推导可对齐的步长。
func catalogSyncNumberStep(p provider.VideoCatalogParam, optionInts []int) (int, string) {
	if p.Step != nil {
		if *p.Step < 1 {
			return 0, "number 参数的步长不合法"
		}
		return *p.Step, ""
	}
	if len(optionInts) > 0 {
		return catalogSyncDiscreteStep(optionInts), ""
	}
	return 0, ""
}

// catalogSyncNumberDefault 选择合法默认值：有离散选项时必须命中选项，否则按范围夹取或取最小值。
func catalogSyncNumberDefault(raw any, minVal, maxVal int, options []any, optionInts []int) (int, string) {
	if raw == nil {
		if len(optionInts) > 0 {
			return optionInts[0], ""
		}
		return minVal, ""
	}
	value, ok := catalogSyncIntDefault(raw, minVal)
	if !ok {
		return 0, "number 参数默认值无法解析为整数"
	}
	if len(options) > 0 {
		for _, option := range optionInts {
			if option == value {
				return value, ""
			}
		}
		return 0, "number 参数默认值不在离散选项内"
	}
	if value < minVal {
		value = minVal
	}
	if value > maxVal {
		value = maxVal
	}
	return value, ""
}

// catalogSyncNumberOptionInts 提取并排序整数选项；只用于推导范围 / 步长，原始选项仍原样保存在参数里。
func catalogSyncNumberOptionInts(options []any) ([]int, bool) {
	if len(options) == 0 {
		return nil, true
	}
	out := make([]int, 0, len(options))
	for _, option := range options {
		value, ok := catalogSyncNumberOptionInt(option)
		if !ok {
			return nil, false
		}
		out = append(out, value)
	}
	sort.Ints(out)
	return out, true
}

// catalogSyncNumberOptionInt 把单个选项转成整数；非数字或小数视为无法解析。
func catalogSyncNumberOptionInt(raw any) (int, bool) {
	var n float64
	switch v := raw.(type) {
	case json.Number:
		f, err := v.Float64()
		if err != nil {
			return 0, false
		}
		n = f
	case float64:
		n = v
	case float32:
		n = float64(v)
	case int:
		n = float64(v)
	case int64:
		n = float64(v)
	default:
		return 0, false
	}
	if n != float64(int(n)) {
		return 0, false
	}
	return int(n), true
}

// catalogSyncDiscreteStep 计算离散整数选项相邻差值的最大公约数，作为滑块步长。
func catalogSyncDiscreteStep(values []int) int {
	if len(values) <= 1 {
		return 1
	}
	sorted := append([]int(nil), values...)
	sort.Ints(sorted)
	step := 0
	for i := 1; i < len(sorted); i++ {
		diff := sorted[i] - sorted[0]
		step = catalogSyncGCD(step, diff)
	}
	if step < 1 {
		return 1
	}
	return step
}

// catalogSyncGCD 计算两个整数的最大公约数。
func catalogSyncGCD(a, b int) int {
	for b != 0 {
		a, b = b, a%b
	}
	if a < 0 {
		return -a
	}
	return a
}

// cloneCondition 复制条件 map，避免调用方修改上游对象。
func cloneCondition(in map[string]any) map[string]any {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// cloneAllowedWhen 复制条件约束列表，避免共享上游切片。
func cloneAllowedWhen(in []provider.VideoCatalogAllowedWhen) []modelcfg.ParamAllowedWhen {
	if len(in) == 0 {
		return nil
	}
	out := make([]modelcfg.ParamAllowedWhen, 0, len(in))
	for _, rule := range in {
		out = append(out, modelcfg.ParamAllowedWhen{When: cloneCondition(rule.When), Allowed: append([]any(nil), rule.Allowed...), Message: rule.Message})
	}
	return out
}

// pruneCondition 去掉条件里不存在或非 op 的参数键。
func pruneCondition(in map[string]any, names map[string]bool) map[string]any {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]any, len(in))
	for k, v := range in {
		if k == "op" || names[k] {
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// pruneAllowedWhen 去掉条件失效或允许值为空的条件约束。
func pruneAllowedWhen(in []modelcfg.ParamAllowedWhen, names map[string]bool) []modelcfg.ParamAllowedWhen {
	if len(in) == 0 {
		return nil
	}
	out := make([]modelcfg.ParamAllowedWhen, 0, len(in))
	for _, rule := range in {
		when := pruneCondition(rule.When, names)
		if len(when) == 0 || len(rule.Allowed) == 0 {
			continue
		}
		rule.When = when
		out = append(out, rule)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// catalogSyncLabel 返回参数标题，缺失时退回参数名。
func catalogSyncLabel(label, fallback string) string {
	if s := strings.TrimSpace(label); s != "" {
		return s
	}
	return fallback
}

// catalogSyncIntDefault 把 JSON 数字或数字字符串解析为整数；解析失败返回 false。
func catalogSyncIntDefault(raw any, fallback int) (int, bool) {
	if raw == nil {
		return fallback, true
	}
	var n float64
	switch v := raw.(type) {
	case json.Number:
		f, err := v.Float64()
		if err != nil {
			return fallback, false
		}
		n = f
	case float64:
		n = v
	case float32:
		n = float64(v)
	case int:
		n = float64(v)
	case int64:
		n = float64(v)
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil {
			return fallback, false
		}
		n = f
	default:
		return fallback, false
	}
	if n != float64(int(n)) {
		return fallback, false
	}
	return int(n), true
}
