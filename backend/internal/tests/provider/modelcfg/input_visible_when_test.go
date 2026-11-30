package modelcfg_test

import (
	"encoding/json"
	"reflect"
	"testing"

	"video-canvas/internal/provider/modelcfg"
)

func visibleWhenImageCaps() modelcfg.Capabilities {
	return modelcfg.Capabilities{
		Ops:    []string{modelcfg.OpT2I, modelcfg.OpI2I},
		Refs:   modelcfg.Refs{Image: modelcfg.RefSpec{On: true, Max: 4, MaxMB: 50}},
		Prompt: modelcfg.PromptSpec{MaxLength: 500},
		Params: modelcfg.ParamSet{
			// 故意把依赖字段放在条件来源之前，验证结果不依赖 ParamSet 顺序。
			{Name: "mask", ParamField: modelcfg.ParamField{
				Type: modelcfg.ParamImage, Label: "遮罩", Open: true,
				VisibleWhen: map[string]any{"op": modelcfg.OpI2I},
			}},
			{Name: "input_fidelity", ParamField: modelcfg.ParamField{
				Type: modelcfg.ParamEnum, Label: "输入保真度", Open: true,
				Options: []any{"low", "high"}, Default: "high",
				VisibleWhen: map[string]any{"op": modelcfg.OpI2I},
			}},
			{Name: "output_compression", ParamField: modelcfg.ParamField{
				Type: modelcfg.ParamNumber, Label: "压缩质量", Open: true,
				Min: mcInt(0), Max: mcInt(100), Default: 90.0,
				VisibleWhen: map[string]any{"output_format": []any{"jpeg", "webp"}},
			}},
			{Name: "output_format", ParamField: modelcfg.ParamField{
				Type: modelcfg.ParamEnum, Label: "输出格式", Open: true,
				Options: []any{"png", "jpeg", "webp"}, Default: "png",
			}},
			{Name: "size", ParamField: modelcfg.ParamField{
				Type: modelcfg.ParamEnum, Label: "尺寸", Open: true,
				Options: []any{"1024x1024", "custom"}, Default: "1024x1024",
			}},
		},
	}
}

func TestValidateInput_隐藏参数及其默认值不进入插件输入(t *testing.T) {
	got, errs := modelcfg.ValidateInput(modelcfg.KindImage, visibleWhenImageCaps(), map[string]any{
		"prompt":             "文生图",
		"op":                 modelcfg.OpT2I,
		"size":               "1024x1024",
		"mask":               jsonNumberForVisibleWhenTest("42"),
		"input_fidelity":     "not-a-valid-option",
		"output_compression": 73.0,
	})
	if len(errs) > 0 {
		t.Fatalf("隐藏参数即使值无效也应被忽略：%v", errs)
	}
	want := map[string]any{
		"prompt":        "文生图",
		"op":            modelcfg.OpT2I,
		"output_format": "png",
		"size":          "1024x1024",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("隐藏 mask / input_fidelity / output_compression 不应进入 input：\n got %#v\nwant %#v", got, want)
	}
}

func TestValidateInput_可见参数按规范化条件发送且顺序无关(t *testing.T) {
	got, errs := modelcfg.ValidateInput(modelcfg.KindImage, visibleWhenImageCaps(), map[string]any{
		"prompt":        "图生图",
		"op":            modelcfg.OpI2I,
		"output_format": "jpeg",
		"mask":          jsonNumberForVisibleWhenTest("42"),
	})
	if len(errs) > 0 {
		t.Fatalf("可见参数不该失败：%v", errs)
	}
	want := map[string]any{
		"prompt":             "图生图",
		"op":                 modelcfg.OpI2I,
		"input_fidelity":     "high",
		"output_compression": 90.0,
		"output_format":      "jpeg",
		"mask":               uint64(42),
		"size":               "1024x1024",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("可见参数未按规范化条件发送：\n got %#v\nwant %#v", got, want)
	}
}

func TestValidateInput_隐藏过滤后仍保留allowedWhen错误(t *testing.T) {
	caps := visibleWhenImageCaps()
	caps.Params = append(caps.Params,
		modelcfg.ParamEntry{Name: "background", ParamField: modelcfg.ParamField{
			Type: modelcfg.ParamEnum, Label: "背景", Open: true,
			Options: []any{"auto", "transparent", "opaque"}, Default: "auto",
			AllowedWhen: []modelcfg.ParamAllowedWhen{{
				When:    map[string]any{"output_format": "jpeg"},
				Allowed: []any{"auto", "opaque"},
				Message: "JPEG 不支持透明背景",
			}},
		}},
	)
	_, errs := modelcfg.ValidateInput(modelcfg.KindImage, caps, map[string]any{
		"prompt":        "图生图",
		"op":            modelcfg.OpI2I,
		"output_format": "jpeg",
		"background":    "transparent",
	})
	for _, err := range errs {
		if err.Field == "background" && err.Message == "背景 JPEG 不支持透明背景" {
			return
		}
	}
	t.Fatalf("可见参数的 allowed_when 错误必须保留，实际 %v", errs)
}

func jsonNumberForVisibleWhenTest(value string) json.Number {
	return json.Number(value)
}
