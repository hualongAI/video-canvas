package service

import (
	"strings"

	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
)

// userGatewayMediaFamilies 是公开模型命名族与媒体用途的对应表。
// /v1/models 只返回 ID，不带类型；未知 ID 目前按请求用途解释，于是图片 Key 请求视频目录时，
// gpt-image-* 会被当成视频、文本模型会出现在生图目录。这张表只用来拒绝与用途矛盾的动态解释，
// 不授予任何能力，也不替代运营登记；完全陌生的名称继续走原有的保守动态逻辑。
// 顺序有意义：先匹配视频族，再匹配图片族，最后才是文本族，避免 doubao-seedream 被 doubao 文本族吞掉。
var userGatewayMediaFamilies = []struct {
	kind     string
	prefixes []string
}{
	{kind: modelcfg.KindVideo, prefixes: []string{
		"grok-imagine-video", "seedance", "doubao-seedance", "dreamina-seedance", "muse-video",
		"kling", "veo", "sora", "hunyuan-video", "cogvideox", "hailuo", "minimax-hailuo",
		"pixverse", "vidu", "wan2", "luma-ray", "ray2",
	}},
	{kind: modelcfg.KindImage, prefixes: []string{
		"gpt-image", "chatgpt-image", "dall-e", "grok-imagine-image", "grok-imagine",
		"gemini-nano-banana", "seedream", "doubao-seedream", "midjourney", "stable-diffusion",
		"sdxl", "flux", "imagen", "ideogram", "recraft", "kolors", "pixart", "qwen-image",
		"hunyuan-image", "wanx", "cogview",
	}},
	{kind: modelcfg.KindText, prefixes: []string{
		"gpt-", "chatgpt", "o1", "o3", "o4", "codex", "claude", "deepseek", "grok-2", "grok-3", "grok-4",
		"gemini", "llama", "mistral", "mixtral", "qwen", "glm", "kimi", "moonshot", "ernie", "hunyuan",
		"doubao", "yi-", "minimax", "step",
	}},
}

// imageOnlyFamily 返回名称去掉日期等后缀前的主干是否以图片族开头；grok-imagine 裸名在网关里固定是图片模型。
// userGatewayKnownMediaKind 按命名族推断未登记模型 ID 的用途，无法判断返回空串。
// 只用于 userGatewayDynamicModelInfo 与 DynamicSnapshot 的用途守卫。
func userGatewayKnownMediaKind(upstream string) string {
	name := strings.ToLower(strings.TrimSpace(upstream))
	if name == "" {
		return ""
	}
	for _, family := range userGatewayMediaFamilies {
		for _, prefix := range family.prefixes {
			if !strings.HasPrefix(name, prefix) {
				continue
			}
			// gemini-3-pro-image / gemini-2.5-flash-image 是图片，gemini-2.5-flash 是文本：
			// 图片族里只列 nano-banana，其余 gemini 图片型号靠后缀识别。
			if family.kind == modelcfg.KindText && strings.HasPrefix(name, "gemini") && isGeminiImageModel(name) {
				return modelcfg.KindImage
			}
			return family.kind
		}
	}
	return ""
}

// isGeminiImageModel 判断 Gemini 型号是否为图片生成型号（型号页以 image 结尾，或带 nano-banana 别名）。
func isGeminiImageModel(name string) bool {
	return strings.HasSuffix(name, "-image") || strings.Contains(name, "nano-banana")
}

// userGatewayRejectsFamilyKind 判断把该上游 ID 解释成 kind 是否与已知命名族矛盾。
// Agent 动态目录复用文本模型，文本族对 Agent 不算矛盾。
func userGatewayRejectsFamilyKind(kind, upstream string) bool {
	known := userGatewayKnownMediaKind(upstream)
	if known == "" || known == kind {
		return false
	}
	return known != modelcfg.KindText || kind != modelcfg.KindAgent
}

// userGatewayFamilyGuard 是动态目录与动态快照共用的命名族守卫：矛盾时按模型不可用处理。
func userGatewayFamilyGuard(kind, upstream string) error {
	if userGatewayRejectsFamilyKind(kind, upstream) {
		return provider.ErrModelUnavailable
	}
	return nil
}
