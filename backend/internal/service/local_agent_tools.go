package service

import (
	"encoding/json"
	"strings"

	"video-canvas/internal/llmgateway"
	"video-canvas/internal/pkg/errcode"
)

var localAgentActions = map[string]bool{
	"agent.chat":              true,
	"agent.tool":              true,
	"drama.start":             true,
	"drama.job":               true,
	"drama.adapt":             true,
	"drama.estimate":          true,
	"marketing.quote":         true,
	"marketing.adapt":         true,
	"marketing.facts":         true,
	"marketing.reverse":       true,
	"marketing.follow":        true,
	"marketing.create":        true,
	"marketing.refresh-facts": true,
	"marketing.refollow":      true,
	"marketing.retry-step":    true,
	"marketing.start":         true,
	"marketing.round":         true,
	"storyboard.split":        true,
}

func localAgentActionAllowed(raw string) bool {
	return localAgentActions[strings.TrimSpace(raw)]
}

func localAgentHistoryToolCalls(raw any) ([]llmgateway.ToolCall, error) {
	if raw == nil {
		return nil, nil
	}
	items, ok := raw.([]any)
	if !ok || len(items) > 32 {
		return nil, errcode.ErrInvalidParams.WithMsg("assistant tool_calls 必须是数组且不超过 32 个")
	}
	out := make([]llmgateway.ToolCall, 0, len(items))
	for _, rawItem := range items {
		item, _ := rawItem.(map[string]any)
		function, _ := item["function"].(map[string]any)
		id := localString(item, "id")
		name := localString(function, "name")
		arguments := localString(function, "arguments")
		if arguments == "" {
			arguments = localString(item, "arguments")
		}
		if id == "" || !validLocalAgentToolName(name) || !json.Valid([]byte(arguments)) {
			return nil, errcode.ErrInvalidParams.WithMsg("assistant tool_calls 结构不合法")
		}
		out = append(out, llmgateway.ToolCall{ID: id, Name: name, Arguments: arguments})
	}
	return out, nil
}

func localAgentToolDefs(raw any) ([]llmgateway.ToolDef, error) {
	if raw == nil {
		return nil, nil
	}
	items, ok := raw.([]any)
	if !ok || len(items) > 64 {
		return nil, errcode.ErrInvalidParams.WithMsg("tools 必须是数组且不超过 64 个")
	}
	out := make([]llmgateway.ToolDef, 0, len(items))
	seen := map[string]bool{}
	for _, rawItem := range items {
		item, _ := rawItem.(map[string]any)
		name := localString(item, "name")
		description := localString(item, "description")
		if !validLocalAgentToolName(name) || seen[name] {
			return nil, errcode.ErrInvalidParams.WithMsg("tools 名称不合法或重复")
		}
		seen[name] = true
		parameters := item["parameters"]
		if parameters == nil {
			parameters = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		if _, ok := parameters.(map[string]any); !ok {
			return nil, errcode.ErrInvalidParams.WithMsg("tools.parameters 必须是 JSON 对象")
		}
		encoded, err := json.Marshal(parameters)
		if err != nil || len(encoded) > 64<<10 {
			return nil, errcode.ErrInvalidParams.WithMsg("tools.parameters 无法编码或超过大小限制")
		}
		if len(description) > 4096 {
			return nil, errcode.ErrInvalidParams.WithMsg("tools.description 超过大小限制")
		}
		out = append(out, llmgateway.ToolDef{Name: name, Description: description, Parameters: encoded})
	}
	return out, nil
}

func validLocalAgentToolName(name string) bool {
	if name == "" || len(name) > 64 {
		return false
	}
	for _, char := range name {
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || char == '_' || char == '-' || char == '.' || char == ':' {
			continue
		}
		return false
	}
	return true
}

func localToolCalls(calls []llmgateway.ToolCall) []map[string]any {
	out := make([]map[string]any, 0, len(calls))
	for _, call := range calls {
		out = append(out, map[string]any{"id": call.ID, "name": call.Name, "arguments": call.Arguments})
	}
	return out
}

func addImagesToLastUser(messages []llmgateway.Message, images []string) []llmgateway.Message {
	if len(messages) > 0 && messages[len(messages)-1].Role == llmgateway.RoleUser {
		last := len(messages) - 1
		parts := []llmgateway.Part{{Text: messages[last].Text}}
		for _, image := range images {
			parts = append(parts, llmgateway.Part{ImageURL: image})
		}
		messages[last].Text = ""
		messages[last].Parts = parts
		return messages
	}
	parts := make([]llmgateway.Part, 0, len(images)+1)
	parts = append(parts, llmgateway.Part{Text: "以下是工具返回的图片。"})
	for _, image := range images {
		parts = append(parts, llmgateway.Part{ImageURL: image})
	}
	return append(messages, llmgateway.Message{Role: llmgateway.RoleUser, Parts: parts})
}
