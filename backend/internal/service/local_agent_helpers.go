package service

import (
	"encoding/json"
	"strings"

	"video-canvas/internal/marketing"
)

func localAgentEstimate(action string, input map[string]any) (any, error) {
	if action == "marketing.quote" {
		count := max(1, localInt(input, "count"))
		steps := []map[string]any{
			{"step": "facts", "credits": 8},
			{"step": "reverse", "credits": 18},
			{"step": "follow", "credits": 24},
			{"step": "create", "credits": count * 16},
		}
		total := 0
		for _, step := range steps {
			total += step["credits"].(int)
		}
		return map[string]any{"credits": total, "steps": steps}, nil
	}
	episodes := 1
	if values := localIntSlice(input["episodes"]); len(values) > 0 {
		episodes = len(values)
	}
	return map[string]any{
		"credits": max(1, episodes*3), "episodes_min": episodes, "episodes_max": episodes,
		"episodes_exact": true, "minutes": max(1, (episodes+1)/2), "gap_episodes": []int{},
	}, nil
}

func localMarketingFacts(raw any) (marketing.ProductFacts, error) {
	var out marketing.ProductFacts
	err := localDecodeJSON(raw, &out)
	return out, err
}

func localMarketingReverse(raw any) (marketing.Reverse, error) {
	var out marketing.Reverse
	err := localDecodeJSON(raw, &out)
	return out, err
}

func localDecodeJSON(raw any, out any) error {
	data, err := json.Marshal(raw)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, out)
}

func localString(values map[string]any, key string) string {
	if values == nil {
		return ""
	}
	value, _ := values[key].(string)
	return strings.TrimSpace(value)
}

func localInt(values map[string]any, key string) int {
	if values == nil {
		return 0
	}
	switch value := values[key].(type) {
	case int:
		return value
	case float64:
		return int(value)
	case json.Number:
		result, _ := value.Int64()
		return int(result)
	default:
		return 0
	}
}

func localFloat(values map[string]any, key string) float64 {
	if values == nil {
		return 0
	}
	switch value := values[key].(type) {
	case float64:
		return value
	case int:
		return float64(value)
	case json.Number:
		result, _ := value.Float64()
		return result
	default:
		return 0
	}
}

func localBool(values map[string]any, key string) bool {
	if values == nil {
		return false
	}
	value, _ := values[key].(bool)
	return value
}

func localStringSlice(raw any) []string {
	values, ok := raw.([]any)
	if !ok {
		if typed, typedOK := raw.([]string); typedOK {
			return append([]string(nil), typed...)
		}
		return []string{}
	}
	out := make([]string, 0, len(values))
	for _, value := range values {
		if text, ok := value.(string); ok {
			out = append(out, text)
		}
	}
	return out
}

func localFloatSlice(raw any) []float64 {
	values, ok := raw.([]any)
	if !ok {
		return []float64{}
	}
	out := make([]float64, 0, len(values))
	for _, value := range values {
		if number, ok := value.(float64); ok {
			out = append(out, number)
		}
	}
	return out
}

func localIntSlice(raw any) []int {
	values, ok := raw.([]any)
	if !ok {
		return []int{}
	}
	out := make([]int, 0, len(values))
	for _, value := range values {
		if number, ok := value.(float64); ok {
			out = append(out, int(number))
		}
	}
	return out
}
