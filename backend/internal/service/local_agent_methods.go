package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"

	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/stepkit"
)

const localAgentSkillMethodLimit = 64 << 10

func (s *LocalAgentService) dramaPromptBody(ctx context.Context, input map[string]any) (string, error) {
	binding, _ := input["prompt_binding"].(map[string]any)
	if localString(binding, "source") == "skill" && localInt(binding, "version") > 0 &&
		s.hasPinnedSkillMethodLoader() {
		return s.resolveSkillMethodBody(ctx, localString(binding, "skill_name"), localInt(binding, "version"))
	}
	if body := localString(input, "prompt_body"); body != "" {
		return body, nil
	}
	if body := localString(binding, "body"); body != "" {
		return body, nil
	}
	if localString(binding, "source") != "skill" {
		return "", nil
	}
	return s.resolveSkillMethodBody(ctx, localString(binding, "skill_name"), localInt(binding, "version"))
}

func localAgentDramaVariables(input map[string]any) map[string]any {
	out := make(map[string]any, len(input))
	for key, value := range input {
		if key != "prompt_body" && key != "prompt_binding" {
			out[key] = value
		}
	}
	return out
}

func (s *LocalAgentService) resolveMarketingMethod(ctx context.Context, input map[string]any, step stepkit.Step) (stepkit.Method, error) {
	binding, _ := input["method_binding"].(map[string]any)
	if stepKey := localString(binding, "step_key"); stepKey != "" && stepKey != step.Key {
		return stepkit.Method{}, errcode.ErrInvalidParams.WithMsg("方法绑定与当前环节不一致")
	}
	source := localString(binding, "source")
	version := localInt(binding, "version")
	if source == "skill" && version > 0 && s.hasPinnedSkillMethodLoader() {
		body, err := s.resolveSkillMethodBody(ctx, localString(binding, "skill_name"), version)
		if err != nil {
			return stepkit.Method{}, err
		}
		if body != "" {
			return localAgentMethodWithBody(binding, body), nil
		}
	}
	body := localString(input, "method_body")
	if body == "" {
		body = localString(binding, "body")
	}
	if body != "" {
		return localAgentMethodWithBody(binding, body), nil
	}
	resolveEffective := localBool(binding, "resolve_effective") || source == "unknown"
	if resolveEffective {
		return s.resolveEffectiveStepMethod(ctx, step.Key)
	}
	if source == "skill" {
		name := localString(binding, "skill_name")
		resolvedBody, err := s.resolveSkillMethodBody(ctx, name, version)
		if err != nil {
			return stepkit.Method{}, err
		}
		if resolvedBody != "" {
			return localAgentMethodWithBody(binding, resolvedBody), nil
		}
	}
	return stepkit.BuiltinMethod(step), nil
}

func (s *LocalAgentService) hasPinnedSkillMethodLoader() bool {
	s.toolsMu.RLock()
	defer s.toolsMu.RUnlock()
	return s.tools.SkillMethod != nil
}

func (s *LocalAgentService) resolveEffectiveStepMethod(ctx context.Context, stepKey string) (stepkit.Method, error) {
	s.toolsMu.RLock()
	resolve := s.tools.ResolveStepMethod
	s.toolsMu.RUnlock()
	if resolve == nil {
		return stepkit.Method{}, errcode.ErrAgentUnavailable.WithMsg("当前环节方法解析不可用")
	}
	return resolve(ctx, stepKey)
}

func (s *LocalAgentService) resolveSkillMethodBody(ctx context.Context, name string, version int) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", nil
	}
	s.toolsMu.RLock()
	methodLoader := s.tools.SkillMethod
	reader := s.tools.SkillRead
	s.toolsMu.RUnlock()
	if version > 0 && methodLoader != nil {
		text, err := methodLoader(ctx, name, version, localAgentSkillMethodLimit)
		if err != nil {
			return "", err
		}
		if text != nil {
			return text.Body, nil
		}
		return "", nil
	}
	if reader == nil {
		return "", errcode.ErrAgentUnavailable.WithMsg("技能正文不可用")
	}
	value, err := reader(ctx, name, "")
	if err != nil {
		return "", err
	}
	return localAgentSkillBody(value), nil
}

func localAgentMethodWithBody(binding map[string]any, body string) stepkit.Method {
	source := localString(binding, "source")
	if source == "" || source == "builtin" || source == "unknown" {
		source = stepkit.SourceSkill
	}
	return stepkit.Method{
		Source: source, SkillName: localString(binding, "skill_name"), SkillTitle: localString(binding, "skill_title"),
		Version: localInt(binding, "version"), Body: body, SHA256: localAgentTextSHA(body),
	}
}

func localAgentTextSHA(body string) string {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])
}

func localAgentSkillBody(value any) string {
	if direct, ok := value.(map[string]any); ok {
		if body := localString(direct, "body"); body != "" {
			return body
		}
		if body, _ := direct["Body"].(string); body != "" {
			return body
		}
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return ""
	}
	var decoded map[string]any
	if json.Unmarshal(raw, &decoded) != nil {
		return ""
	}
	if body := localString(decoded, "body"); body != "" {
		return body
	}
	body, _ := decoded["Body"].(string)
	return body
}
