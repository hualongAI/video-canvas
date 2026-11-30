package service

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"

	"video-canvas/internal/drama"
	"video-canvas/internal/llmgateway"
	"video-canvas/internal/marketing"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
	"video-canvas/internal/stepkit"
	"video-canvas/internal/storyboard"
)

const localAgentSystemPrompt = "你是华龙视频画布的本机 Agent。会话历史、画布和素材由浏览器保存；服务器只处理当前这一次请求。直接回答用户，不声称拥有服务器会话记忆。需要用户确认的操作先说明将要修改的内容。"

type localAgentStepCaller struct {
	caller *localAgentCaller
	call   *localAgentCall
}

func (c localAgentStepCaller) Complete(ctx context.Context, snap *provider.Snapshot, messages []llmgateway.Message) (*llmgateway.Result, error) {
	promptChars := 0
	for _, message := range messages {
		promptChars += utf8.RuneCountInString(message.Text)
		for _, part := range message.Parts {
			promptChars += utf8.RuneCountInString(part.Text)
		}
	}
	result, err := c.caller.Complete(ctx, snap, messages, "", 0, nil)
	c.record(result, promptChars)
	return result, err
}

func (c *localAgentCall) add(result *llmgateway.Result, promptChars int) {
	c.prompts += promptChars
	if result == nil {
		return
	}
	c.usage.InputTokens += result.Usage.InputTokens
	c.usage.OutputTokens += result.Usage.OutputTokens
	c.usage.CachedTokens += result.Usage.CachedTokens
	c.missing = c.missing || result.UsageMissing
}

func (c localAgentStepCaller) record(result *llmgateway.Result, promptChars int) {
	c.call.add(result, promptChars)
}

func (s *LocalAgentService) runAction(ctx context.Context, action string, input map[string]any, call *localAgentCall) (any, error) {
	switch {
	case action == "agent.chat":
		return s.runLocalAgentChat(ctx, input, call)
	case action == "drama.start":
		return s.runLocalDrama(ctx, "analyze", input, call)
	case action == "drama.job":
		return s.runLocalDrama(ctx, localString(input, "step"), input, call)
	case action == "drama.adapt":
		return s.runLocalDramaAdapt(ctx, input, call)
	case action == "drama.estimate":
		return localAgentEstimate(action, input)
	case strings.HasPrefix(action, "marketing."):
		return s.runLocalMarketing(ctx, action, input, call)
	case action == "marketing.quote":
		return localAgentEstimate(action, input)
	case action == "storyboard.split":
		return s.runLocalStoryboard(ctx, input, call)
	default:
		return nil, errcode.ErrInvalidParams.WithMsg("不支持的本地计算动作：" + action)
	}
}

func (s *LocalAgentService) runLocalAgentChat(ctx context.Context, input map[string]any, call *localAgentCall) (any, error) {
	system := localString(input, "system")
	if system == "" {
		system = localAgentSystemPrompt
	}
	messages, err := localAgentMessages(input)
	if err != nil {
		return nil, err
	}
	images := localStringSlice(input["images"])
	// 未知动态模型只声明纯提示词能力；不能绕过目录限制直接付费提交图片。
	if len(images) > 0 && !call.snapshot.Model.Capabilities.Vision {
		return nil, errcode.ErrInvalidParams.WithMsg("当前模型未声明图片理解能力，请移除图片或选择支持图片的模型")
	}
	for _, image := range images {
		if !strings.HasPrefix(image, "data:image/") {
			return nil, errcode.ErrInvalidParams.WithMsg("本地图片必须以 data URL 发送")
		}
	}
	if len(images) > 0 {
		messages = addImagesToLastUser(messages, images)
	}
	tools, err := localAgentToolDefs(input["tools"])
	if err != nil {
		return nil, err
	}
	result, err := s.caller.Complete(ctx, call.snapshot, messages, system, localInt(input, "max_tokens"), tools)
	if err != nil {
		return nil, localAgentCallFailure(err)
	}
	promptChars := utf8.RuneCountInString(system)
	for _, message := range messages {
		promptChars += utf8.RuneCountInString(message.Text)
	}
	call.add(result, promptChars)
	return map[string]any{
		"text":          result.Text,
		"thinking":      result.Thinking,
		"tool_calls":    localToolCalls(result.ToolCalls),
		"finish_reason": result.FinishReason,
		"usage":         result.Usage,
	}, nil
}

func localAgentMessages(input map[string]any) ([]llmgateway.Message, error) {
	out := []llmgateway.Message{}
	if raw, ok := input["messages"]; ok {
		items, ok := raw.([]any)
		if !ok {
			return nil, errcode.ErrInvalidParams.WithMsg("messages 必须是数组")
		}
		for _, item := range items {
			message, err := localAgentHistoryMessage(item)
			if err != nil {
				return nil, err
			}
			out = append(out, message)
		}
	}
	if len(out) == 0 {
		message := strings.TrimSpace(localString(input, "message"))
		if message == "" {
			return nil, errcode.ErrInvalidParams.WithMsg("对话消息不能为空")
		}
		out = append(out, llmgateway.Message{Role: llmgateway.RoleUser, Text: message})
	}
	return out, nil
}

func localAgentHistoryMessage(raw any) (llmgateway.Message, error) {
	record, _ := raw.(map[string]any)
	role := localString(record, "role")
	text := localString(record, "content")
	if text == "" {
		text = localString(record, "text")
	}
	if role != llmgateway.RoleUser && role != llmgateway.RoleAssistant && role != llmgateway.RoleTool {
		return llmgateway.Message{}, errcode.ErrInvalidParams.WithMsg("messages 项包含不支持的 role")
	}
	message := llmgateway.Message{Role: role, Text: text, ToolCallID: localString(record, "tool_call_id")}
	if role == llmgateway.RoleAssistant {
		calls, err := localAgentHistoryToolCalls(record["tool_calls"])
		if err != nil {
			return llmgateway.Message{}, err
		}
		message.ToolCalls = calls
	}
	if role == llmgateway.RoleTool && message.ToolCallID == "" {
		return llmgateway.Message{}, errcode.ErrInvalidParams.WithMsg("tool 消息必须包含 tool_call_id")
	}
	if strings.TrimSpace(text) == "" && (role != llmgateway.RoleAssistant || len(message.ToolCalls) == 0) {
		return llmgateway.Message{}, errcode.ErrInvalidParams.WithMsg("messages 项必须包含非空 content")
	}
	return message, nil
}

func (s *LocalAgentService) runLocalDrama(ctx context.Context, step string, input map[string]any, call *localAgentCall) (any, error) {
	switch step {
	case "analyze", "plan", "outline", "scripts", "breakdown", "asset_prompts", "storyboard":
	default:
		return nil, errcode.ErrInvalidParams.WithMsg("不支持的短剧步骤：" + step)
	}
	promptBody, err := s.dramaPromptBody(ctx, input)
	if err != nil {
		return nil, err
	}
	prompt, err := drama.PromptWithBody(step, localAgentDramaVariables(input), promptBody)
	if err != nil {
		return nil, errcode.ErrInvalidParams.WithMsg(err.Error())
	}
	output, err := s.runJSONWithRetry(ctx, prompt, call, func(raw []byte) (any, error) {
		return drama.DecodeOutput(step, raw)
	}, func(validation string) string {
		return prompt + "\n\n上次输出未通过校验，请修正后只输出完整 JSON：\n" + validation
	})
	if err != nil {
		return nil, localAgentPublicError(errcode.ErrDramaOutputInvalid.WithMsg("短剧模型输出不合格"), err)
	}
	return map[string]any{"step": step, "output": output, "episodes": input["episodes"]}, nil
}

func (s *LocalAgentService) runLocalDramaAdapt(ctx context.Context, input map[string]any, call *localAgentCall) (any, error) {
	format := localString(input, "format")
	source := localString(input, "source")
	adaptInput := drama.AdaptInput{
		Source: source, Seconds: localInt(input, "seconds"), Ratio: localString(input, "ratio"), Style: localString(input, "style"),
	}
	prompt, err := drama.AdaptPrompt(format, adaptInput)
	if err != nil {
		return nil, errcode.ErrInvalidParams.WithMsg(err.Error())
	}
	output, err := s.runJSONWithRetry(ctx, prompt, call, func(raw []byte) (any, error) {
		decoded, decodeErr := drama.DecodeOutput("adapt", raw)
		if decodeErr != nil {
			return nil, decodeErr
		}
		adapted := decoded.(drama.AdaptOutput)
		if validationErr := drama.ValidateAdapt(format, source, adapted.Prompt, adaptInput.Seconds); validationErr != nil {
			return nil, validationErr
		}
		return adapted, nil
	}, func(validation string) string {
		return prompt + "\n\n上次输出未通过校验，请修正后只输出完整 JSON：\n" + validation
	})
	if err != nil {
		return nil, localAgentPublicError(errcode.ErrDramaAdaptFailed.WithMsg("片段转写结果不合格"), err)
	}
	return map[string]any{"format": format, "output": output}, nil
}

func (s *LocalAgentService) runJSONWithRetry(
	ctx context.Context,
	prompt string,
	call *localAgentCall,
	decode func([]byte) (any, error),
	retryPrompt func(string) string,
) (any, error) {
	var lastErr error
	current := prompt
	for attempt := 1; attempt <= 2; attempt++ {
		result, err := s.caller.Complete(ctx, call.snapshot, []llmgateway.Message{{Role: llmgateway.RoleUser, Text: current}}, "", 0, nil)
		if err != nil {
			return nil, localAgentCallFailure(err)
		}
		call.add(result, utf8.RuneCountInString(current))
		raw, err := stepkit.ExtractJSON(result.Text)
		if err == nil {
			var output any
			if output, err = decode(raw); err == nil {
				return output, nil
			}
		}
		lastErr = err
		current = retryPrompt(err.Error())
	}
	return nil, lastErr
}

func (s *LocalAgentService) runLocalMarketing(ctx context.Context, action string, input map[string]any, call *localAgentCall) (any, error) {
	if action == "marketing.adapt" {
		return s.runLocalMarketingAdapt(ctx, input, call)
	}
	stepName := localString(input, "step")
	switch action {
	case "marketing.refresh-facts":
		stepName = marketing.NameFacts
	case "marketing.refollow":
		stepName = marketing.NameFollow
	case "marketing.retry-step", "marketing.start", "marketing.round":
		if stepName == "" {
			return nil, errcode.ErrInvalidParams.WithMsg("营销生成必须明确 step")
		}
	default:
		stepName = strings.TrimPrefix(action, "marketing.")
	}
	key := map[string]string{
		marketing.NameFacts: marketing.StepFacts, marketing.NameReverse: marketing.StepReverse,
		marketing.NameFollow: marketing.StepFollow, marketing.NameCreate: marketing.StepCreate,
	}[stepName]
	if key == "" {
		return nil, errcode.ErrInvalidParams.WithMsg("不支持的营销步骤：" + stepName)
	}
	registry := stepkit.NewRegistry()
	marketing.RegisterSteps(registry)
	step, ok := registry.Get(key)
	if !ok {
		return nil, errcode.ErrInternal
	}
	in, err := localMarketingInput(stepName, input)
	if err != nil {
		return nil, err
	}
	runner := stepkit.NewRunner(localAgentStepCaller{caller: s.caller, call: call})
	method, err := s.resolveMarketingMethod(ctx, input, step)
	if err != nil {
		return nil, err
	}
	result, err := runner.Run(ctx, step, method, call.snapshot, in)
	if err != nil {
		return nil, localMarketingError(err)
	}
	var output any
	if err := json.Unmarshal(result.Output, &output); err != nil {
		return nil, errcode.ErrInvalidParams.WithMsg("营销输出无法解析")
	}
	return map[string]any{"step": stepName, "output": output, "flags": result.Flags, "attempts": result.Attempts}, nil
}

func localMarketingInput(step string, input map[string]any) (stepkit.Input, error) {
	settings, _ := input["settings"].(map[string]any)
	brief := marketing.Brief{
		Platform: localString(settings, "platform"), Language: localString(settings, "language"),
		Duration: localInt(settings, "duration"), AspectRatio: localString(settings, "aspect_ratio"),
		Description: localString(settings, "description"),
	}
	if brief.Duration == 0 {
		brief.Duration = localInt(input, "duration")
	}
	switch step {
	case marketing.NameFacts:
		images := localStringSlice(input["images"])
		if len(images) == 0 {
			return stepkit.Input{}, errcode.ErrInvalidParams.WithMsg("商品事实卡需要本地商品图 data URL")
		}
		return marketing.FactsInput(brief, images), nil
	case marketing.NameReverse:
		cuts := localFloatSlice(input["cuts"])
		images := localStringSlice(input["frames"])
		return marketing.ReverseInput(brief, localFloat(input, "duration"), cuts, nil, images), nil
	case marketing.NameFollow:
		facts, err := localMarketingFacts(input["facts"])
		if err != nil {
			return stepkit.Input{}, errcode.ErrInvalidParams.WithMsg("facts 无效")
		}
		reverse, err := localMarketingReverse(input["reverse"])
		if err != nil {
			return stepkit.Input{}, errcode.ErrInvalidParams.WithMsg("reverse 无效")
		}
		return marketing.FollowInput(brief, facts, reverse, marketing.AssetNote{
			ProductImages: localInt(input, "product_images"), HasModel: localBool(input, "has_model"),
		}), nil
	case marketing.NameCreate:
		facts, err := localMarketingFacts(input["facts"])
		if err != nil {
			return stepkit.Input{}, errcode.ErrInvalidParams.WithMsg("facts 无效")
		}
		var reverse *marketing.Reverse
		if raw := input["reverse"]; raw != nil {
			value, decodeErr := localMarketingReverse(raw)
			if decodeErr != nil {
				return stepkit.Input{}, errcode.ErrInvalidParams.WithMsg("reverse 无效")
			}
			reverse = &value
		}
		return marketing.CreateInput(brief, facts, localStringSlice(input["angles"]), localInt(input, "count"), reverse), nil
	default:
		return stepkit.Input{}, errcode.ErrInvalidParams
	}
}

func (s *LocalAgentService) runLocalMarketingAdapt(ctx context.Context, input map[string]any, call *localAgentCall) (any, error) {
	adaptInput := marketing.AdaptInput{
		Source: localString(input, "source"), Seconds: localFloat(input, "seconds"),
		ProductImages: localInt(input, "product_images"), HasModel: localBool(input, "has_model"),
		HasRefVideo: localBool(input, "has_ref_video"), MaxLen: localInt(input, "max_len"),
	}
	prompt, err := marketing.AdaptPrompt(adaptInput)
	if err != nil {
		return nil, errcode.ErrInvalidParams.WithMsg(err.Error())
	}
	output, err := s.runJSONWithRetry(ctx, prompt, call, func(raw []byte) (any, error) {
		adapted, decodeErr := marketing.DecodeAdapt(string(raw))
		if decodeErr != nil {
			return nil, decodeErr
		}
		if validationErr := marketing.ValidateAdapt(adaptInput, adapted); validationErr != nil {
			return nil, validationErr
		}
		return map[string]any{"prompt": adapted}, nil
	}, func(validation string) string {
		return prompt + "\n\n上次输出未通过校验，请修正后只输出 JSON：\n" + validation
	})
	if err != nil {
		return nil, errcode.ErrMarketingAdaptFailed.WithMsg("营销提示词转写不合格")
	}
	return output, nil
}

func (s *LocalAgentService) runLocalStoryboard(ctx context.Context, input map[string]any, call *localAgentCall) (any, error) {
	script := strings.TrimSpace(localString(input, "script"))
	if script == "" {
		return nil, errcode.ErrStoryboardScriptEmpty
	}
	if utf8.RuneCountInString(script) > storyboard.ScriptMax {
		return nil, errcode.ErrStoryboardScriptTooLong
	}
	step := storyboard.SplitStep()
	runner := stepkit.NewRunner(localAgentStepCaller{caller: s.caller, call: call})
	result, err := runner.Run(ctx, step, stepkit.BuiltinMethod(step), call.snapshot, storyboard.SplitInput(script))
	if err != nil {
		switch {
		case errors.Is(err, stepkit.ErrOutputInvalid):
			return nil, errcode.ErrStoryboardSplitFailed
		case errors.Is(err, stepkit.ErrModelCapability):
			return nil, errcode.ErrInvalidParams.WithMsg(err.Error())
		default:
			return nil, localAgentCallFailure(err)
		}
	}
	shots, err := storyboard.DecodeShots(result.Output)
	if err != nil {
		return nil, errcode.ErrStoryboardSplitFailed
	}
	return map[string]any{"shots": shots, "attempts": result.Attempts}, nil
}

func localMarketingError(err error) error {
	switch {
	case errors.Is(err, stepkit.ErrModelCapability):
		return errcode.ErrInvalidParams.WithMsg(err.Error())
	case errors.Is(err, stepkit.ErrOutputInvalid):
		return errcode.ErrInvalidParams.WithMsg("营销模型两次输出均不符合结构要求")
	default:
		return localAgentCallFailure(err)
	}
}
