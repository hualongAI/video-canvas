// 本文件：input.go 的单元测试：按模型能力校验任务输入（提示词、生成方式、生成参数、参考素材）与素材提取。

package modelcfg_test

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"video-canvas/internal/provider/modelcfg"
)

func mcInt(v int) *int { return &v }

func mcFloat(v float64) *float64 { return &v }

func mcImageCaps() modelcfg.Capabilities {
	return modelcfg.Capabilities{
		Ops:    []string{modelcfg.OpT2I, modelcfg.OpI2I},
		Refs:   modelcfg.Refs{Image: modelcfg.RefSpec{On: true, Max: 16, MaxMB: 50}},
		Prompt: modelcfg.PromptSpec{MaxLength: 500},
		Params: modelcfg.ParamSet{
			{Name: "size", ParamField: modelcfg.ParamField{
				Type: modelcfg.ParamEnum, Label: "尺寸", Open: true,
				Options: []any{"auto", "1024x1024", "custom"}, Default: "1024x1024",
			}},
			{Name: "width", ParamField: modelcfg.ParamField{
				Type: modelcfg.ParamNumber, Label: "宽度", Open: true,
				Min: mcInt(16), Max: mcInt(3840), Step: mcInt(16), Default: 1024.0,
				MultipleOf: mcInt(16), PairWith: "height",
				MinProduct: mcInt(655360), MaxProduct: mcInt(8294400),
				MaxAspectRatio: mcFloat(3),
			}},
			{Name: "height", ParamField: modelcfg.ParamField{
				Type: modelcfg.ParamNumber, Label: "高度", Open: true,
				Min: mcInt(16), Max: mcInt(3840), Step: mcInt(16), Default: 1024.0,
			}},
			{Name: "output_format", ParamField: modelcfg.ParamField{
				Type: modelcfg.ParamEnum, Label: "格式", Open: true,
				Options: []any{"png", "jpeg", "webp"}, Default: "png",
			}},
			{Name: "background", ParamField: modelcfg.ParamField{
				Type: modelcfg.ParamEnum, Label: "背景", Open: true,
				Options: []any{"auto", "transparent", "opaque"}, Default: "auto",
				AllowedWhen: []modelcfg.ParamAllowedWhen{{
					When:    map[string]any{"output_format": "jpeg"},
					Allowed: []any{"auto", "opaque"},
					Message: "JPEG 不支持透明背景",
				}},
			}},
			{Name: "mask", ParamField: modelcfg.ParamField{
				Type: modelcfg.ParamImage, Label: "遮罩", Open: true,
			}},
		},
	}
}

// mcVideoCaps 是视频模型的测试能力：三种生成方式，图片最多 2 张、音频最多 1 个，视频素材关闭。
func mcVideoCaps() modelcfg.Capabilities {
	return modelcfg.Capabilities{
		Ops: []string{modelcfg.OpT2V, modelcfg.OpI2V, modelcfg.OpOmni},
		Refs: modelcfg.Refs{
			Image: modelcfg.RefSpec{On: true, Max: 2, MaxMB: 10},
			Audio: modelcfg.RefSpec{On: true, Max: 1, MaxMB: 15},
		},
		Prompt: modelcfg.PromptSpec{MaxLength: 5},
		Params: modelcfg.ParamSet{
			{Name: "aspect_ratio", ParamField: modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "比例", Open: true, Options: []any{"Auto", "16:9"}, Default: "Auto"}},
			{Name: "duration", ParamField: modelcfg.ParamField{Type: modelcfg.ParamNumber, Label: "时长", Open: true, Min: mcInt(4), Max: mcInt(12), Default: 5.0}},
			{Name: "generate_audio", ParamField: modelcfg.ParamField{Type: modelcfg.ParamBoolean, Label: "生成音频", Open: true, Default: true}},
			{Name: "quality", ParamField: modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "质量", Open: false, Options: []any{1.0, 2.0}, Default: 2.0}},
		},
	}
}

func TestValidateInput_成功(t *testing.T) {
	tests := []struct {
		name  string
		input map[string]any
		want  map[string]any
	}{
		{"文生：补默认值，忽略不允许的素材", map[string]any{"prompt": "一只猫", "images": []any{12.0}},
			map[string]any{"prompt": "一只猫", "op": "t2v", "aspect_ratio": "Auto", "duration": 5.0, "generate_audio": true, "quality": 2.0}},
		{"图生：素材 id 规范成 uint64", map[string]any{"prompt": "猫", "op": "i2v", "images": []any{12.0, "2041791506008539138"}, "audios": []any{3.0}},
			map[string]any{"prompt": "猫", "op": "i2v", "aspect_ratio": "Auto", "duration": 5.0, "generate_audio": true, "quality": 2.0,
				"images": []uint64{12, 2041791506008539138}}},
		{"全能参考：图片和音频都保留", map[string]any{"prompt": "猫", "op": "omni", "images": []any{json.Number("7")}, "audios": []any{"9"}, "videos": []any{1.0}},
			map[string]any{"prompt": "猫", "op": "omni", "aspect_ratio": "Auto", "duration": 5.0, "generate_audio": true, "quality": 2.0,
				"images": []uint64{7}, "audios": []uint64{9}}},
		{"图生没有图片也放行（前面连的节点可能还没出图）", map[string]any{"prompt": "猫", "op": "i2v"},
			map[string]any{"prompt": "猫", "op": "i2v", "aspect_ratio": "Auto", "duration": 5.0, "generate_audio": true, "quality": 2.0}},
		{"图生空数组也放行", map[string]any{"prompt": "猫", "op": "i2v", "images": []any{}},
			map[string]any{"prompt": "猫", "op": "i2v", "aspect_ratio": "Auto", "duration": 5.0, "generate_audio": true, "quality": 2.0}},
		{"全能参考没有素材也放行", map[string]any{"prompt": "猫", "op": "omni"},
			map[string]any{"prompt": "猫", "op": "omni", "aspect_ratio": "Auto", "duration": 5.0, "generate_audio": true, "quality": 2.0}},
		{"用户改参数", map[string]any{"prompt": "猫", "aspect_ratio": "16:9", "duration": 8.0, "generate_audio": false},
			map[string]any{"prompt": "猫", "op": "t2v", "aspect_ratio": "16:9", "duration": 8.0, "generate_audio": false, "quality": 2.0}},
		{"布尔参数接受字符串", map[string]any{"prompt": "猫", "generate_audio": "false"},
			map[string]any{"prompt": "猫", "op": "t2v", "aspect_ratio": "Auto", "duration": 5.0, "generate_audio": false, "quality": 2.0}},
		{"不开放的参数忽略用户值", map[string]any{"prompt": "猫", "quality": 1.0},
			map[string]any{"prompt": "猫", "op": "t2v", "aspect_ratio": "Auto", "duration": 5.0, "generate_audio": true, "quality": 2.0}},
		{"未知键忽略", map[string]any{"prompt": "猫", "evil": "x", "system": "覆盖"},
			map[string]any{"prompt": "猫", "op": "t2v", "aspect_ratio": "Auto", "duration": 5.0, "generate_audio": true, "quality": 2.0}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, errs := modelcfg.ValidateInput(modelcfg.KindVideo, mcVideoCaps(), tt.input)
			if len(errs) > 0 {
				t.Fatalf("不该有错误：%v", errs)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("结果不符：\n got %#v\nwant %#v", got, tt.want)
			}
		})
	}
}

func TestValidateInput_失败(t *testing.T) {
	tests := []struct {
		name      string
		input     map[string]any
		wantField string
		wantMsg   string
	}{
		{"缺提示词", map[string]any{}, "prompt", "不能为空"},
		{"提示词只有空白", map[string]any{"prompt": "   "}, "prompt", "不能为空"},
		{"提示词超长", map[string]any{"prompt": "一二三四五六"}, "prompt", "不能超过 5"},
		{"生成方式不在列表里", map[string]any{"prompt": "猫", "op": "t2i"}, "op", "t2v"},
		{"比例不在可选值里", map[string]any{"prompt": "猫", "aspect_ratio": "1:1"}, "aspect_ratio", "Auto / 16:9"},
		{"时长超出范围", map[string]any{"prompt": "猫", "duration": 13.0}, "duration", "不能大于 12"},
		{"时长小于最小", map[string]any{"prompt": "猫", "duration": 3.0}, "duration", "不能小于 4"},
		{"时长不是整数", map[string]any{"prompt": "猫", "duration": 5.5}, "duration", "整数"},
		{"布尔参数乱填", map[string]any{"prompt": "猫", "generate_audio": "maybe"}, "generate_audio", "true 或 false"},
		{"图片超过上限", map[string]any{"prompt": "猫", "op": "i2v", "images": []any{1.0, 2.0, 3.0}}, "images", "最多 2 个图片"},
		{"素材 id 无效", map[string]any{"prompt": "猫", "op": "i2v", "images": []any{0.0}}, "images", "无效"},
		{"素材不是数组", map[string]any{"prompt": "猫", "op": "i2v", "images": 5.0}, "images", "数组"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, errs := modelcfg.ValidateInput(modelcfg.KindVideo, mcVideoCaps(), tt.input)
			if got != nil || len(errs) == 0 {
				t.Fatalf("期望失败，得到 %v", got)
			}
			for _, e := range errs {
				if e.Field == tt.wantField && strings.Contains(e.Message, tt.wantMsg) {
					return
				}
			}
			t.Fatalf("期望字段 %s 的错误含 %q，实际 %v", tt.wantField, tt.wantMsg, errs)
		})
	}
}

// mcFrameCaps 是带首尾帧的视频能力：图片上限 2 张，首尾帧正好用满。
func mcFrameCaps() modelcfg.Capabilities {
	caps := mcVideoCaps()
	caps.Ops = []string{modelcfg.OpT2V, modelcfg.OpI2V, modelcfg.OpFlf}
	caps.Refs.Image.Max = 2
	return caps
}

func TestValidateInput_首尾帧(t *testing.T) {
	caps := mcFrameCaps()
	for _, tt := range []struct {
		name    string
		images  []any
		wantMsg string
	}{
		{"恰好两张：第 1 张首帧、第 2 张尾帧，顺序原样保留", []any{12.0, 7.0}, ""},
		{"没有图片也放行（前面连的节点可能还没出图）", nil, ""},
		{"只有一张图", []any{1.0}, "首尾帧需要恰好 2 张"},
		{"超过两张", []any{1.0, 2.0, 3.0}, "首尾帧需要恰好 2 张"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			in := map[string]any{"prompt": "猫", "op": "flf"}
			if tt.images != nil {
				in["images"] = tt.images
			}
			got, errs := modelcfg.ValidateInput(modelcfg.KindVideo, caps, in)
			if tt.wantMsg == "" {
				if len(errs) > 0 || got["op"] != "flf" {
					t.Fatalf("不该有错误：%v（%v）", errs, got)
				}
				if tt.images != nil && !reflect.DeepEqual(got["images"], []uint64{12, 7}) {
					t.Fatalf("首尾帧顺序变了：%v", got["images"])
				}
				if got["duration"] != 5.0 || got["generate_audio"] != true {
					t.Fatalf("首尾帧的生成参数照常补默认值：%v", got)
				}
				return
			}
			for _, e := range errs {
				if e.Field == "images" && strings.Contains(e.Message, tt.wantMsg) {
					return
				}
			}
			t.Fatalf("期望 images 的错误含 %q，实际 %v", tt.wantMsg, errs)
		})
	}
	if kinds := modelcfg.RefKindsUsed(caps, modelcfg.OpFlf); !reflect.DeepEqual(kinds, []string{"image"}) {
		t.Fatalf("首尾帧只引用图片，实际 %v", kinds)
	}
}

func TestValidateInput_多个错误一次返回(t *testing.T) {
	_, errs := modelcfg.ValidateInput(modelcfg.KindVideo, mcVideoCaps(), map[string]any{"duration": 99.0, "aspect_ratio": "x"})
	fields := map[string]bool{}
	for _, e := range errs {
		fields[e.Field] = true
	}
	for _, f := range []string{"prompt", "duration", "aspect_ratio"} {
		if !fields[f] {
			t.Errorf("缺少字段 %s 的错误：%v", f, errs)
		}
	}
}

func TestValidateInput_图片像素格式和遮罩(t *testing.T) {
	got, errs := modelcfg.ValidateInput(modelcfg.KindImage, mcImageCaps(), map[string]any{
		"prompt": "一只猫", "op": "i2i", "size": "custom",
		"width": 1536.0, "height": 1024.0,
		"output_format": "jpeg", "background": "opaque", "mask": 42.0,
	})
	if len(errs) > 0 {
		t.Fatalf("合法像素与编辑参数不应失败：%v", errs)
	}
	if got["width"] != 1536.0 || got["height"] != 1024.0 || got["mask"] != uint64(42) {
		t.Fatalf("像素或遮罩没有规范化：%#v", got)
	}
	refs := modelcfg.MediaRefsFor(mcImageCaps(), got)
	if len(refs) != 1 || refs[0].Key != "mask" || refs[0].Ref() != "mask" || refs[0].ID != 42 {
		t.Fatalf("遮罩应成为单文件引用：%+v", refs)
	}

	cases := []struct {
		name   string
		patch  map[string]any
		fields []string
		text   string
	}{
		{"宽高必须为 16 的倍数", map[string]any{"width": 1534.0}, []string{"width"}, "16"},
		{"总像素不能低于能力下限", map[string]any{"width": 512.0, "height": 1024.0}, []string{"width"}, "655360"},
		{"总像素不能高于能力上限", map[string]any{"width": 3840.0, "height": 3840.0}, []string{"width"}, "8294400"},
		{"长边短边比例不能超过 3", map[string]any{"width": 3840.0, "height": 1024.0}, []string{"width"}, "3"},
		{"JPEG 不能透明背景", map[string]any{"background": "transparent"}, []string{"background"}, "JPEG"},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			in := map[string]any{"prompt": "一只猫", "op": "i2i", "size": "custom", "width": 1536.0, "height": 1024.0, "output_format": "jpeg", "background": "opaque"}
			for k, v := range tt.patch {
				in[k] = v
			}
			_, errs := modelcfg.ValidateInput(modelcfg.KindImage, mcImageCaps(), in)
			for _, e := range errs {
				for _, field := range tt.fields {
					if e.Field == field && strings.Contains(e.Message, tt.text) {
						return
					}
				}
			}
			t.Fatalf("期望字段 %v 的错误含 %q，实际 %v", tt.fields, tt.text, errs)
		})
	}
}

func TestValidateInput_关闭的素材类型被忽略(t *testing.T) {
	caps := mcVideoCaps()
	caps.Refs.Image.On = false
	got, errs := modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{"prompt": "猫", "op": "omni", "images": []any{1.0}, "audios": []any{2.0}})
	if len(errs) > 0 {
		t.Fatalf("不该有错误：%v", errs)
	}
	if _, ok := got["images"]; ok {
		t.Fatalf("关闭的图片素材应被忽略：%v", got)
	}
	if !reflect.DeepEqual(got["audios"], []uint64{2}) {
		t.Fatalf("音频应保留：%v", got)
	}
}

func TestRefKindsUsed_方式允许且开关打开的种类(t *testing.T) {
	caps := mcVideoCaps()
	caps.Refs.Video = modelcfg.RefSpec{On: true, Max: 1, MaxMB: 50}
	cases := []struct {
		name string
		op   string
		want []string
	}{
		{"文生不用素材", modelcfg.OpT2V, nil},
		{"图生只用图片", modelcfg.OpI2V, []string{"image"}},
		{"全能参考用三种", modelcfg.OpOmni, []string{"image", "video", "audio"}},
		{"没有生成方式只可能是图片", "", []string{"image"}},
	}
	for _, c := range cases {
		if got := modelcfg.RefKindsUsed(caps, c.op); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s：%v，期望 %v", c.name, got, c.want)
		}
	}
	caps.Refs.Image.On = false
	if got := modelcfg.RefKindsUsed(caps, modelcfg.OpOmni); !reflect.DeepEqual(got, []string{"video", "audio"}) {
		t.Errorf("关掉图片开关后：%v", got)
	}
}

func TestSourceVideoOpsIgnoreReferenceVideoSwitch(t *testing.T) {
	caps := mcVideoCaps()
	caps.Ops = []string{modelcfg.OpEdit, modelcfg.OpExtend, modelcfg.OpUpscale}
	caps.Refs.Video = modelcfg.RefSpec{On: false, Max: 0, MaxMB: 0}

	for _, op := range []string{modelcfg.OpEdit, modelcfg.OpExtend, modelcfg.OpUpscale} {
		if got := modelcfg.RefKindsUsed(caps, op); !reflect.DeepEqual(got, []string{"video"}) {
			t.Fatalf("%s 应始终使用源视频，实际 %v", op, got)
		}
	}

	got, errs := modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{
		"prompt": "改颜色", "op": modelcfg.OpEdit, "videos": []any{9.0}, "images": []any{1.0},
	})
	if len(errs) > 0 {
		t.Fatalf("refs.video 关闭时源视频仍应合法：%v", errs)
	}
	if !reflect.DeepEqual(got["videos"], []uint64{9}) {
		t.Fatalf("源视频未保留：%v", got)
	}
	if _, ok := got["images"]; ok {
		t.Fatalf("编辑方式不应携带参考图片：%v", got)
	}

	_, errs = modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{
		"prompt": "改颜色", "op": modelcfg.OpEdit, "videos": []any{9.0, 10.0},
	})
	if len(errs) != 1 || errs[0].Field != "videos" {
		t.Fatalf("编辑方式只允许 1 个源视频：%v", errs)
	}

	_, errs = modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{
		"op": modelcfg.OpUpscale, "videos": []any{9.0}, "prompt": "",
	})
	if len(errs) == 0 || errs[0].Field != "resolution" {
		t.Fatalf("超分缺清晰度应报 resolution：%v", errs)
	}
	caps.Params = modelcfg.ParamSet{
		{Name: "resolution", ParamField: modelcfg.ParamField{
			Type: modelcfg.ParamEnum, Label: "清晰度", Open: true,
			Options: []any{"720P", "1080P"}, Default: "1080P",
		}},
	}
	got, errs = modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{
		"op": modelcfg.OpUpscale, "videos": []any{9.0}, "prompt": "",
	})
	if len(errs) > 0 {
		t.Fatalf("超分允许不带提示词：%v", errs)
	}
	if _, ok := got["prompt"]; ok {
		t.Fatalf("空提示词不应写入任务输入：%v", got)
	}
	if got["resolution"] != "1080P" {
		t.Fatalf("超分应取清晰度默认值：%v", got)
	}
}

func TestValidateInput_源视频必须恰好一个(t *testing.T) {
	caps := mcVideoCaps()
	caps.Ops = []string{modelcfg.OpEdit, modelcfg.OpExtend, modelcfg.OpUpscale}
	caps.Refs.Video = modelcfg.RefSpec{On: false, Max: 0, MaxMB: 0}
	caps.Params = modelcfg.ParamSet{
		{Name: "resolution", ParamField: modelcfg.ParamField{
			Type: modelcfg.ParamEnum, Label: "清晰度", Open: true,
			Options: []any{"720P", "1080P"}, Default: "1080P",
		}},
	}
	for _, op := range []string{modelcfg.OpEdit, modelcfg.OpExtend, modelcfg.OpUpscale} {
		for _, tc := range []struct {
			name string
			in   map[string]any
			want string
		}{
			{"缺 videos", map[string]any{"prompt": "改颜色", "op": op}, "需要恰好 1 个源视频"},
			{"videos 为空数组", map[string]any{"prompt": "改颜色", "op": op, "videos": []any{}}, "需要恰好 1 个源视频"},
			{"videos 为 null", map[string]any{"prompt": "改颜色", "op": op, "videos": nil}, "需要恰好 1 个源视频"},
			{"两个源视频", map[string]any{"prompt": "改颜色", "op": op, "videos": []any{9.0, 10.0}}, "需要恰好 1 个"},
		} {
			t.Run(op+"-"+tc.name, func(t *testing.T) {
				_, errs := modelcfg.ValidateInput(modelcfg.KindVideo, caps, tc.in)
				for _, e := range errs {
					if e.Field == "videos" && strings.Contains(e.Message, tc.want) {
						return
					}
				}
				t.Fatalf("期望 videos 错误含 %q，实际 %v", tc.want, errs)
			})
		}
	}
}

func TestValidateInput_超分清晰度来源与空白(t *testing.T) {
	base := mcVideoCaps()
	base.Ops = []string{modelcfg.OpUpscale}
	base.Refs.Video = modelcfg.RefSpec{On: false, Max: 0, MaxMB: 0}
	withResolution := func(field modelcfg.ParamField) modelcfg.Capabilities {
		caps := base
		caps.Params = modelcfg.ParamSet{{Name: "resolution", ParamField: field}}
		return caps
	}

	cases := []struct {
		name    string
		field   modelcfg.ParamField
		input   map[string]any
		want    string
		wantErr bool
	}{
		{
			"开放值有效",
			modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "清晰度", Open: true, Options: []any{"720P", "1080P"}, Default: "720P"},
			map[string]any{"op": modelcfg.OpUpscale, "videos": []any{9.0}, "resolution": "1080P"},
			"1080P", false,
		},
		{
			"开放默认值有效",
			modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "清晰度", Open: true, Options: []any{"720P", "1080P"}, Default: "720P"},
			map[string]any{"op": modelcfg.OpUpscale, "videos": []any{9.0}},
			"720P", false,
		},
		{
			"不开放默认值有效",
			modelcfg.ParamField{Type: modelcfg.ParamString, Label: "清晰度", Open: false, Default: "1080P"},
			map[string]any{"op": modelcfg.OpUpscale, "videos": []any{9.0}},
			"1080P", false,
		},
		{
			"字符串参数空白默认值",
			modelcfg.ParamField{Type: modelcfg.ParamString, Label: "清晰度", Open: true, Default: "   "},
			map[string]any{"op": modelcfg.OpUpscale, "videos": []any{9.0}, "resolution": "   "},
			"resolution", true,
		},
		{
			"没有 resolution 参数",
			modelcfg.ParamField{},
			map[string]any{"op": modelcfg.OpUpscale, "videos": []any{9.0}},
			"resolution", true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			caps := base
			if tc.field.Type != "" {
				caps = withResolution(tc.field)
			}
			got, errs := modelcfg.ValidateInput(modelcfg.KindVideo, caps, tc.input)
			if tc.wantErr {
				for _, e := range errs {
					if e.Field == tc.want {
						return
					}
				}
				t.Fatalf("期望字段 %s 的错误，实际 %v", tc.want, errs)
			}
			if len(errs) > 0 {
				t.Fatalf("不该有错误：%v", errs)
			}
			if got["resolution"] != tc.want {
				t.Fatalf("resolution 应为 %q：%v", tc.want, got)
			}
		})
	}
}

func TestValidateInput_字符串参数(t *testing.T) {
	caps := mcVideoCaps()
	caps.Params = modelcfg.ParamSet{
		{Name: "style_note", ParamField: modelcfg.ParamField{
			Type: modelcfg.ParamString, Label: "风格说明", Open: true, Default: "电影感",
		}},
		{Name: "fixed_note", ParamField: modelcfg.ParamField{
			Type: modelcfg.ParamString, Label: "内置说明", Open: false, Default: "固定值",
		}},
		{Name: "quality", ParamField: modelcfg.ParamField{
			Type: modelcfg.ParamEnum, Label: "质量", Open: true,
			Options: []any{"fast", "quality"}, Default: "quality",
			AllowedWhen: []modelcfg.ParamAllowedWhen{{
				When: map[string]any{"style_note": "写实"}, Allowed: []any{"quality"}, Message: "写实风格只能用质量模式",
			}},
		}},
	}
	got, errs := modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{"prompt": "猫"})
	if len(errs) > 0 {
		t.Fatalf("不该有错误：%v", errs)
	}
	if got["style_note"] != "电影感" || got["fixed_note"] != "固定值" {
		t.Fatalf("字符串默认值应规范化：%v", got)
	}

	got, errs = modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{
		"prompt": "猫", "style_note": "写实", "quality": "fast",
	})
	if len(errs) == 0 {
		t.Fatalf("allowed_when 应拦截非法组合：%v", got)
	}
	if got != nil {
		t.Fatalf("有错误时不应返回输入：%v", got)
	}

	// 非开放参数忽略用户值，继续用默认值。
	got, errs = modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{
		"prompt": "猫", "fixed_note": "用户覆盖",
	})
	if len(errs) > 0 || got["fixed_note"] != "固定值" {
		t.Fatalf("非开放 string 参数应取默认值：%v %v", got, errs)
	}

	// 严格接受字符串，数字不能当作文本。
	_, errs = modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{
		"prompt": "猫", "style_note": 123.0,
	})
	if len(errs) == 0 || !strings.Contains(errs[0].Message, "文本") {
		t.Fatalf("数字传给 string 参数应报错：%v", errs)
	}
}

func TestValidateInput_数字离散选项(t *testing.T) {
	caps := mcVideoCaps()
	caps.Params = modelcfg.ParamSet{
		{Name: "duration", ParamField: modelcfg.ParamField{
			Type: modelcfg.ParamNumber, Label: "时长", Open: true,
			Min: mcInt(4), Max: mcInt(12), Default: 5.0,
			Options: []any{5.0, 8.0, 10.0},
		}},
	}
	got, errs := modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{"prompt": "猫", "duration": 8.0})
	if len(errs) > 0 || got["duration"] != 8.0 {
		t.Fatalf("合法离散时长应通过：%v %v", got, errs)
	}
	_, errs = modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{"prompt": "猫", "duration": 7.0})
	if len(errs) == 0 || !strings.Contains(errs[0].Message, "5 / 8 / 10") {
		t.Fatalf("不在离散选项里应报错：%v", errs)
	}
	_, errs = modelcfg.ValidateInput(modelcfg.KindVideo, caps, map[string]any{"prompt": "猫", "duration": 13.0})
	if len(errs) == 0 || !strings.Contains(errs[0].Message, "不能大于 12") {
		t.Fatalf("min/max 校验应保留：%v", errs)
	}
}

func TestValidateInput_文本与音频没有生成方式(t *testing.T) {
	caps := modelcfg.Capabilities{Prompt: modelcfg.PromptSpec{MaxLength: 100}}
	got, errs := modelcfg.ValidateInput(modelcfg.KindText, caps, map[string]any{"prompt": "你好", "op": "t2v", "images": []any{1.0}})
	if len(errs) > 0 {
		t.Fatalf("不该有错误：%v", errs)
	}
	if !reflect.DeepEqual(got, map[string]any{"prompt": "你好"}) {
		t.Fatalf("文本输入只应有 prompt：%v", got)
	}
}

// 音频模型没有生成方式，但可以开图片参考（文本 + 图片生成音频）：images 保留并规范成 uint64，
// 参考音频、参考视频不接收；图片参考没开启时 images 被忽略。
func TestValidateInput_音频模型的图片参考(t *testing.T) {
	caps := modelcfg.Capabilities{
		Prompt: modelcfg.PromptSpec{MaxLength: 100},
		Refs:   modelcfg.Refs{Image: modelcfg.RefSpec{On: true, Max: 1, MaxMB: 10}, Audio: modelcfg.RefSpec{On: true, Max: 3, MaxMB: 10}},
	}
	got, errs := modelcfg.ValidateInput(modelcfg.KindAudio, caps, map[string]any{"prompt": "读出来", "images": []any{7.0}, "audios": []any{9.0}})
	if len(errs) > 0 {
		t.Fatalf("不该有错误：%v", errs)
	}
	if !reflect.DeepEqual(got, map[string]any{"prompt": "读出来", "images": []uint64{7}}) {
		t.Fatalf("应只保留图片素材：%v", got)
	}

	_, errs = modelcfg.ValidateInput(modelcfg.KindAudio, caps, map[string]any{"prompt": "x", "images": []any{1.0, 2.0}})
	if len(errs) != 1 || errs[0].Field != "images" {
		t.Fatalf("超过上限应报 images：%v", errs)
	}

	caps.Refs.Image.On = false
	got, errs = modelcfg.ValidateInput(modelcfg.KindAudio, caps, map[string]any{"prompt": "x", "images": []any{7.0}})
	if len(errs) > 0 || !reflect.DeepEqual(got, map[string]any{"prompt": "x"}) {
		t.Fatalf("图片参考没开启时应忽略 images：%v %v", got, errs)
	}
}

func TestValidateInput_枚举数字与字符串互认(t *testing.T) {
	caps := modelcfg.Capabilities{Prompt: modelcfg.PromptSpec{MaxLength: 100}, Params: modelcfg.ParamSet{
		{Name: "count", ParamField: modelcfg.ParamField{Type: modelcfg.ParamEnum, Label: "数量", Open: true, Options: []any{1.0, 2.0, 4.0}, Default: 1.0}},
	}}
	got, errs := modelcfg.ValidateInput(modelcfg.KindAudio, caps, map[string]any{"prompt": "x", "count": "4"})
	if len(errs) > 0 || got["count"] != 4.0 {
		t.Fatalf("字符串 \"4\" 应匹配数字选项 4：%v %v", got, errs)
	}
}

func TestMediaRefs_兼容落库后的形态(t *testing.T) {
	in := map[string]any{
		"images": []any{"2041791506008539138", 7.0, "bad"},
		"audios": []uint64{9},
		"videos": []string{"5"},
		"other":  []any{1.0},
	}
	refs := modelcfg.MediaRefs(in)
	var got []string
	for _, r := range refs {
		got = append(got, r.Ref()+"="+r.Kind)
	}
	want := "images.0=image,images.1=image,videos.0=video,audios.0=audio"
	if strings.Join(got, ",") != want {
		t.Fatalf("got %v，期望 %s", got, want)
	}
	if refs[0].ID != 2041791506008539138 {
		t.Fatalf("大 id 丢精度：%d", refs[0].ID)
	}
}

func TestAsAssetID(t *testing.T) {
	for _, tt := range []struct {
		in   any
		want uint64
		ok   bool
	}{
		{12.0, 12, true}, {"12", 12, true}, {json.Number("12"), 12, true}, {uint64(12), 12, true},
		{0.0, 0, false}, {-1.0, 0, false}, {1.5, 0, false}, {float64(1 << 54), 0, false}, {"abc", 0, false}, {nil, 0, false},
	} {
		got, ok := modelcfg.AsAssetID(tt.in)
		if ok != tt.ok || got != tt.want {
			t.Errorf("AsAssetID(%#v) = %d, %v，期望 %d, %v", tt.in, got, ok, tt.want, tt.ok)
		}
	}
}
