import { describe, expect, test } from "bun:test";

import type { Capabilities, ModelInfo } from "@/api/model/type";
import { composerParamPlan } from "@/components/home/composer-params";

const refsOff = {
  image: { on: true, max: 16, max_mb: 50 },
  video: { on: false, max: 0, max_mb: 0 },
  audio: { on: false, max: 0, max_mb: 0 },
};

/** 图片模型参数按目录同步的书写顺序：size → resolution → quality → n */
const imageModel = (sizeOptions: string[], qualityOptions = ["auto", "low", "high"]): ModelInfo => ({
  key: "m",
  label: "M",
  capabilities: {
    ops: ["t2i", "i2i"],
    refs: refsOff,
    prompt: { max_length: 32000 },
    params: {
      size: { type: "enum", label: "尺寸", open: true, options: sizeOptions, default: sizeOptions[0] },
      resolution: { type: "enum", label: "分辨率", open: true, options: ["auto", "1K", "2K", "4K"], default: "auto" },
      quality: { type: "enum", label: "画质", open: true, options: qualityOptions, default: "auto" },
      n: { type: "number", label: "数量", open: true, min: 1, max: 4, step: 1, default: 1 },
    },
  } as Capabilities,
} as unknown as ModelInfo);

describe("首页参数条 composerParamPlan 分辨率归类", () => {
  test("像素尺寸 + resolution：底栏放 resolution，size 与 quality 进更多参数", () => {
    const plan = composerParamPlan(
      imageModel(["auto", "1024x1024", "2048x2048", "custom"]),
      {},
      [],
    );
    expect(plan.chips.map((f) => f.name)).toEqual(["resolution", "n"]);
    expect(plan.more.map((f) => f.name)).toEqual(["size", "quality"]);
  });

  test("比例尺寸 + resolution：底栏放 size（比例）与 resolution，quality 进更多参数", () => {
    const plan = composerParamPlan(imageModel(["auto", "1:1", "16:9", "9:16"]), {}, []);
    expect(plan.chips.map((f) => f.name)).toEqual(["size", "resolution", "n"]);
    expect(plan.more.map((f) => f.name)).toEqual(["quality"]);
  });

  test("Gemini 3.x：size 为比例 + custom、quality 只有 auto，底栏是 size（比例）、resolution、n", () => {
    const plan = composerParamPlan(imageModel(["auto", "1:1", "16:9", "custom"], ["auto"]), {}, []);
    expect(plan.chips.map((f) => f.name)).toEqual(["size", "resolution", "n"]);
    expect(plan.more.map((f) => f.name)).toEqual(["quality"]);
  });
});
