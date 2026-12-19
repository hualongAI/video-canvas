import { describe, expect, test } from "bun:test";

import {
  createParamField,
  OPS_OF_KIND,
  PARAM_TYPE_LABEL,
  PARAM_TYPE_OPTIONS,
  paramSetOps,
  RESERVED_PARAM_NAMES,
  validateParamName,
} from "@/pages/admin/ai/models/capability-editors";

describe("生成方式与参数编辑辅助", () => {
  test("视频可选生成方式补齐 edit / extend / upscale，图片仍只有文生与图生", () => {
    expect(OPS_OF_KIND.video).toEqual(["t2v", "i2v", "omni", "flf", "edit", "extend", "upscale"]);
    expect(OPS_OF_KIND.image).toEqual(["t2i", "i2i"]);
  });

  test("新增参数类型提供 enum / number / boolean / string / image 五种选择与标签", () => {
    expect(PARAM_TYPE_OPTIONS.map((option) => option.value)).toEqual([
      "enum",
      "number",
      "boolean",
      "string",
      "image",
    ]);
    expect(PARAM_TYPE_LABEL).toEqual({
      enum: "枚举",
      number: "数字",
      boolean: "开关",
      string: "文本",
      image: "图片",
    });
  });

  test("参数名校验：必填、格式、长度、保留键、重名与上限", () => {
    expect(validateParamName("")).toContain("请输入");
    expect(validateParamName("   ")).toContain("请输入");
    expect(validateParamName("Quality")).toContain("小写字母开头");
    expect(validateParamName("1quality")).toContain("小写字母开头");
    expect(validateParamName("quality-1")).toContain("小写字母开头");
    expect(validateParamName("画质")).toContain("小写字母开头");
    expect(validateParamName("a".repeat(33))).toContain("32");
    expect(validateParamName("a".repeat(32))).toBeNull();
    expect(validateParamName("quality_2")).toBeNull();

    for (const reserved of [
      "prompt",
      "op",
      "system",
      "max_tokens",
      "images",
      "videos",
      "audios",
      "model",
    ]) {
      expect(RESERVED_PARAM_NAMES).toContain(reserved);
      expect(validateParamName(reserved)).toContain("保留键");
    }
    expect(validateParamName("quality", ["quality"])).toContain("已存在");

    const full = Array.from({ length: 20 }, (_, index) => `param_${index}`);
    expect(validateParamName("extra", full)).toContain("最多 20");
  });

  test("按类型初始化合理且可直接保存的默认结构", () => {
    expect(createParamField("quality", "enum")).toEqual({
      type: "enum",
      label: "quality",
      open: true,
      options: ["选项1"],
      default: "选项1",
    });
    expect(createParamField("seed", "number")).toEqual({
      type: "number",
      label: "seed",
      open: true,
      min: 0,
      max: 10,
      step: 1,
      default: 0,
    });
    expect(createParamField("debug", "boolean")).toEqual({
      type: "boolean",
      label: "debug",
      open: true,
      default: false,
    });
    expect(createParamField("note", "string")).toEqual({
      type: "string",
      label: "note",
      open: true,
      default: "",
    });
    expect(createParamField("mask", "image")).toEqual({
      type: "image",
      label: "mask",
      open: true,
    });
    expect(createParamField("mask", "image").default).toBeUndefined();
    expect(createParamField("mask", "image").options).toBeUndefined();
  });

  test("paramSetOps.add 追加到末尾并保留原参数顺序", () => {
    const first = createParamField("quality", "enum");
    const second = createParamField("seed", "number");
    const set = paramSetOps.add(paramSetOps.add({}, "quality", first), "seed", second);
    expect(Object.keys(set)).toEqual(["quality", "seed"]);
    expect(set.quality).toEqual(first);
    expect(set.seed).toEqual(second);
  });
});
