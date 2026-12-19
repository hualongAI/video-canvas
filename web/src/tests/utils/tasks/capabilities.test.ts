import { describe, expect, test } from "bun:test";

import type { Capabilities } from "@/api/model/type";
import { defaultCapabilities } from "@/utils/admin/model-template";
import { findPreset } from "@/constants/presets";
import { formatPromptPreset, formatPromptRef } from "@/utils/canvas/prompt-tokens";
import {
  acceptableRefKinds,
  hasSourceVideoOp,
  isSourceVideoInput,
  refKindOfFile,
  refLabelForOp,
  refSpecForOp,
  refUploadError,
  buildTaskInput,
  acceptsSourceKind,
  opDisabledHint,
  opForNewManualRef,
  opToAcceptSource,
  hasImageRefs,
  legacyHandleFixes,
  currentOp,
  droppedManualRef,
  inputPorts,
  isAutoOp,
  OP_LABEL,
  paramSummary,
  readParams,
  refKindsOf,
  refMax,
  refPanelOp,
  resolveBindings,
  switchModelParams,
  type IncomingLink,
} from "@/utils/tasks/capabilities";

const video = (): Capabilities => ({
  ops: ["t2v", "i2v", "omni"],
  refs: {
    image: { on: true, max: 2, max_mb: 10 },
    audio: { on: true, max: 1, max_mb: 15 },
    video: { on: false, max: 0, max_mb: 0 },
  },
  prompt: { max_length: 10 },
  params: {
    aspect_ratio: {
      type: "enum",
      label: "比例",
      open: true,
      options: ["Auto", "16:9"],
      default: "Auto",
    },
    duration: {
      type: "number",
      label: "时长",
      open: true,
      min: 4,
      max: 12,
      default: 5,
      unit: "秒",
    },
    generate_audio: { type: "boolean", label: "生成音频", open: true, default: true },
    quality: { type: "enum", label: "质量", open: false, options: [1, 2], default: 2 },
  },
});

const link = (patch: Partial<IncomingLink>): IncomingLink => ({
  edgeId: "e1",
  sourceId: "s1",
  sourceKind: "image",
  sourceLabel: "图片",
  targetHandle: null,
  ...patch,
});

describe("生成方式与输入口", () => {
  test("currentOp：节点选过且仍支持就用它，否则取第一种；文本没有生成方式", () => {
    expect(currentOp(video(), {})).toBe("t2v");
    expect(currentOp(video(), { op: "omni" })).toBe("omni");
    expect(currentOp(video(), { op: "t2i" })).toBe("t2v");
    expect(currentOp(defaultCapabilities("text"), { op: "t2v" })).toBeUndefined();
  });

  test("refKindsOf：文生不引用，图生只引用图片，全能参考按 refs 开关", () => {
    expect(refKindsOf(video(), "t2v")).toEqual([]);
    expect(refKindsOf(video(), "i2v")).toEqual(["image"]);
    expect(refKindsOf(video(), "omni")).toEqual(["image", "audio"]); // 视频素材关闭
  });

  test("refKindsOf：音频模型没有生成方式，开了图片参考就能引用图片（文本 + 图片生成音频）", () => {
    const audio = (): Capabilities => ({
      prompt: { max_length: 100 },
      refs: { image: { on: true, max: 1, max_mb: 10 }, audio: { on: false, max: 0, max_mb: 0 } },
    });
    expect(refKindsOf(audio(), undefined)).toEqual(["image"]);
    expect(inputPorts(audio(), undefined).map((p) => p.id)).toEqual(["prompt", "images"]);
    // 没开图片参考、或者是文本模型：没有素材口
    expect(refKindsOf(defaultCapabilities("audio"), undefined)).toEqual([]);
    expect(refKindsOf(defaultCapabilities("text"), undefined)).toEqual([]);
  });

  test("inputPorts：提示词口 + 当前方式能接收的素材口", () => {
    expect(inputPorts(video(), "t2v").map((p) => p.id)).toEqual(["prompt"]);
    expect(inputPorts(video(), "omni").map((p) => p.id)).toEqual(["prompt", "images", "audios"]);
  });
});

describe("resolveBindings / legacyHandleFixes / acceptsSourceKind", () => {
  test("素材口可接多根线，提示词口取第一根；当前方式不接收的线不绑定", () => {
    const links = [
      link({ edgeId: "t", sourceKind: "script", sourceLabel: "文本", text: "猫" }),
      link({ edgeId: "a", assetId: "1" }),
      link({ edgeId: "b", assetId: "2" }),
      link({ edgeId: "v", sourceKind: "video", assetId: "3" }),
    ];
    const bound = resolveBindings(video(), "omni", links);
    expect(bound.prompt?.edgeId).toBe("t");
    expect(bound.images.map((l) => l.edgeId)).toEqual(["a", "b"]);
    expect(bound.videos).toEqual([]); // 视频素材关闭
    const none = resolveBindings(video(), "t2v", links);
    expect(none.images).toEqual([]);
  });

  test("单输入口：挂在具名口上的旧连线一律改回默认口", () => {
    const links = [
      link({ edgeId: "a", assetId: "1", targetHandle: null }),
      link({ edgeId: "b", assetId: "2", targetHandle: "images" }),
      link({ edgeId: "c", sourceKind: "video", assetId: "3", targetHandle: "videos" }),
    ];
    expect(legacyHandleFixes(links)).toEqual({ b: null, c: null });
  });

  test("落在默认口的线照样按种类绑定", () => {
    const bound = resolveBindings(video(), "omni", [
      link({ edgeId: "a", assetId: "1", targetHandle: null }),
    ]);
    expect(bound.images.map((l) => l.edgeId)).toEqual(["a"]);
  });

  test("按当前模型和生成方式判断收不收这种上游", () => {
    expect(acceptsSourceKind(video(), "omni", "image")).toBe(true);
    expect(acceptsSourceKind(video(), "t2v", "image")).toBe(false);
    expect(acceptsSourceKind(video(), "omni", "video")).toBe(false); // 视频素材关闭
    expect(acceptsSourceKind(video(), "t2v", "script")).toBe(true); // 文字总是进提示词
    expect(acceptsSourceKind(undefined, "omni", "audio")).toBe(true); // 清单没到不拦
  });
});

describe("buildTaskInput", () => {
  test("文生：提示词 + 方式 + 开放的参数（取默认），不提交素材与未开放的参数", () => {
    const { input, errors } = buildTaskInput(video(), { prompt: " 一只猫 " });
    expect(errors).toEqual({});
    expect(input).toEqual({
      prompt: "一只猫",
      op: "t2v",
      aspect_ratio: "Auto",
      duration: 5,
      generate_audio: true,
    });
  });

  test("手填和上游文字合并：手填在前、上游文字追加；没手填就只用上游文字；两边都没有时报错", () => {
    const text = link({ sourceKind: "script", sourceLabel: "文本", text: "来自上游" });
    const caps = { ...video(), prompt: { max_length: 100 } };
    expect(
      buildTaskInput(caps, { prompt: "手填" }, { ...emptyB(), prompt: text }).input.prompt,
    ).toBe("手填\n\n来自上游");
    expect(buildTaskInput(caps, { prompt: "  " }, { ...emptyB(), prompt: text }).input.prompt).toBe(
      "来自上游",
    );
    const empty = { ...text, text: "" };
    expect(buildTaskInput(video(), {}, { ...emptyB(), prompt: empty }).errors.prompt).toContain(
      "上游",
    );
  });

  test("@ 的素材展开：素材按提交顺序编号，文本换成正文，对不上的退回素材名", () => {
    const img = link({ edgeId: "a", sourceId: "i", assetId: "5" });
    const txt = link({ edgeId: "t", sourceId: "t", sourceKind: "script", text: "镜头一" });
    const prompt = `参考${formatPromptRef("i", "U03")}，按${formatPromptRef("t", "分镜")}，${formatPromptRef("gone", "旧图")}`;
    const built = buildTaskInput(
      { ...video(), prompt: { max_length: 100 } },
      { prompt, op: "i2v", images: ["3"] },
      { ...emptyB(), images: [img] },
      undefined,
      [img, txt],
    );
    expect(built.errors).toEqual({});
    expect(built.input.images).toEqual([5, 3]);
    expect(built.input.prompt).toBe("参考图片1，按镜头一，旧图");
  });

  test("预设展开：运镜换成提示词，模板放最前，只有模板没写字也能提交", () => {
    const motion = findPreset("motion", "dolly_in")!;
    const tpl = findPreset("tpl", "multi_camera_nine_grid")!;
    const caps = { ...video(), prompt: { max_length: 5000 } };
    const withMotion = buildTaskInput(caps, {
      prompt: `海边的少年 ${formatPromptPreset("motion", motion.id, motion.name)}`,
    });
    expect(withMotion.errors).toEqual({});
    expect(withMotion.input.prompt).toBe(`海边的少年，${motion.prompt.trim()}`);

    const onlyTpl = buildTaskInput(caps, {
      prompt: formatPromptPreset("tpl", tpl.id, tpl.name),
    });
    expect(onlyTpl.errors).toEqual({});
    expect(onlyTpl.input.prompt).toBe(tpl.prompt.trim());
  });

  test("预设已下架：按名称当普通文字，不会漏出 token", () => {
    const built = buildTaskInput(
      { ...video(), prompt: { max_length: 100 } },
      { prompt: `夜景 ${formatPromptPreset("style", "gone", "旧风格")}` },
    );
    expect(built.input.prompt).toBe("夜景 旧风格");
  });

  test("按展开后的长度校验，超限时说明是预设撑大的", () => {
    const style = findPreset("style", "wuxia")!;
    const prompt = `夜景 ${formatPromptPreset("style", style.id, style.name)}`;
    const { errors } = buildTaskInput({ ...video(), prompt: { max_length: 50 } }, { prompt });
    expect(errors.prompt).toContain("展开");
    expect(errors.prompt).toContain("50");
  });

  test("提示词必填且受字数上限约束", () => {
    expect(buildTaskInput(video(), {}).errors.prompt).toBe("请填写提示词");
    expect(buildTaskInput(video(), { prompt: "一二三四五六七八九十甲" }).errors.prompt).toContain(
      "10",
    );
  });

  test("参数校验：枚举要在可选值里，数字要在范围内且为整数", () => {
    const bad = buildTaskInput(video(), { prompt: "x", aspect_ratio: "1:1", duration: 13 });
    expect(bad.errors.aspect_ratio).toContain("比例");
    expect(bad.errors.duration).toContain("不能大于 12");
    expect(buildTaskInput(video(), { prompt: "x", duration: 5.5 }).errors.duration).toContain(
      "整数",
    );
    expect(buildTaskInput(video(), { prompt: "x", duration: "8" }).input.duration).toBe(8);
  });

  test("number 离散选项与 multiple_of 校验；string 正常取值并严格检查类型", () => {
    const caps = video();
    caps.params = {
      ...caps.params,
      duration: {
        type: "number",
        label: "时长",
        open: true,
        min: 4,
        max: 12,
        default: 8,
        options: [5, 8, 10],
      },
      width: {
        type: "number",
        label: "宽度",
        open: true,
        min: 16,
        max: 64,
        step: 8,
        default: 32,
        multiple_of: 16,
      },
      style_note: { type: "string", label: "风格说明", open: true, default: "电影感" },
    };
    const ok = buildTaskInput(caps, { prompt: "x", duration: 10, width: 32, style_note: "写实" });
    expect(ok.errors).toEqual({});
    expect(ok.input).toMatchObject({ duration: 10, width: 32, style_note: "写实" });

    const badOption = buildTaskInput(caps, { prompt: "x", duration: 7 });
    expect(badOption.errors.duration).toContain("5 / 8 / 10");

    const badMultiple = buildTaskInput(caps, { prompt: "x", width: 40 });
    expect(badMultiple.errors.width).toContain("16 的倍数");

    const badString = buildTaskInput(caps, { prompt: "x", style_note: 42 });
    expect(badString.errors.style_note).toContain("文本");

    expect(buildTaskInput(caps, { prompt: "x" }).input.style_note).toBe("电影感");

    const emptyDefault = video();
    emptyDefault.params = {
      ...emptyDefault.params,
      style_note: { type: "string", label: "风格说明", open: true, default: "" },
      optional_note: { type: "string", label: "可选说明", open: true },
    };
    const empty = buildTaskInput(emptyDefault, { prompt: "x", style_note: "" });
    expect(empty.errors).toEqual({});
    expect(empty.input.style_note).toBe("");
    expect("optional_note" in empty.input).toBe(false);
  });

  test("allowed_when：条件包含 op、已提交值和非开放参数默认值，隐藏参数不误报", () => {
    const caps = video();
    caps.params = {
      ...caps.params,
      fixed_mode: {
        type: "enum",
        label: "内置模式",
        open: false,
        options: ["a", "b"],
        default: "a",
      },
      output_format: {
        type: "enum",
        label: "格式",
        open: true,
        options: ["mp4", "mov"],
        default: "mp4",
      },
      quality: {
        type: "enum",
        label: "质量",
        open: true,
        options: ["fast", "quality"],
        default: "quality",
        allowed_when: [
          {
            when: { op: "t2v", output_format: "mov", fixed_mode: "a" },
            allowed: ["quality"],
            message: "内置模式下只能用质量模式",
          },
        ],
      },
      hidden_note: {
        type: "enum",
        label: "隐藏项",
        open: true,
        options: ["a", "b"],
        default: "b",
        visible_when: { op: "i2v" },
        allowed_when: [{ when: { op: "t2v" }, allowed: ["b"], message: "隐藏项不该报错" }],
      },
    };
    const blocked = buildTaskInput(caps, {
      prompt: "x",
      output_format: "mov",
      quality: "fast",
      hidden_note: "a",
    });
    expect(blocked.errors.quality).toBe("内置模式下只能用质量模式");
    expect(blocked.errors.hidden_note).toBeUndefined();
    expect(blocked.input.hidden_note).toBeUndefined();

    // 条件未全部命中（output_format 仍是默认 mp4）时不报错。
    const notMatched = buildTaskInput(caps, { prompt: "x", quality: "fast" });
    expect(notMatched.errors).toEqual({});

    const passed = buildTaskInput(caps, {
      prompt: "x",
      output_format: "mov",
      quality: "quality",
    });
    expect(passed.errors).toEqual({});
  });

  test("pair_with：按后端口径校验像素总量与长宽比，错误记在声明约束的字段", () => {
    const caps = video();
    caps.params = {
      ...caps.params,
      width: {
        type: "number",
        label: "宽度",
        open: true,
        min: 0,
        max: 4000,
        default: 1024,
        pair_with: "height",
        min_product: 655360,
        max_product: 4000000,
        max_aspect_ratio: 3,
      },
      height: {
        type: "number",
        label: "高度",
        open: false,
        min: 0,
        max: 4000,
        default: 1024,
      },
    };
    const low = buildTaskInput(caps, { prompt: "x", width: 512 });
    expect(low.errors.width).toContain("不能少于 655360");
    expect(low.errors.height).toBeUndefined();

    const high = buildTaskInput(caps, { prompt: "x", width: 4000 });
    expect(high.errors.width).toContain("不能超过 4000000");

    const ratio = buildTaskInput(caps, { prompt: "x", width: 3840 });
    expect(ratio.errors.width).toContain("长短边比例");

    const square = buildTaskInput(caps, { prompt: "x", width: 1024 });
    expect(square.errors).toEqual({});
  });

  test("图生：必须有图片；连线 + 手动添加合并去重，超上限报错", () => {
    expect(buildTaskInput(video(), { prompt: "x", op: "i2v" }).errors.images).toContain(
      "至少 1 张",
    );
    const a = link({ edgeId: "a", assetId: "1" });
    const b = link({ edgeId: "b", assetId: "2" });
    const ok = buildTaskInput(
      video(),
      { prompt: "x", op: "i2v", images: ["2"] },
      { ...emptyB(), images: [a, b] },
    );
    expect(ok.errors).toEqual({});
    expect(ok.input.images).toEqual([1, 2]); // 手动的 2 与连线的 2 去重
    const over = buildTaskInput(
      video(),
      { prompt: "x", op: "i2v", images: ["3"] },
      { ...emptyB(), images: [a, b] },
    );
    expect(over.errors.images).toContain("最多 2 个");
  });

  test("文生方式忽略已有的素材；还没出图的上游提交时跳过，不点名报错", () => {
    expect(buildTaskInput(video(), { prompt: "x", images: ["1"] }).input.images).toBeUndefined();
    const pending = link({ edgeId: "a", assetId: undefined, sourceLabel: "图片 1" });
    const ready = link({ edgeId: "b", assetId: "2" });
    const built = buildTaskInput(
      video(),
      { prompt: "x", op: "i2v" },
      { ...emptyB(), images: [pending, ready] },
    );
    expect(built.errors).toEqual({});
    expect(built.input.images).toEqual([2]);
    // 全是空的上游：连着节点就不拦，提交时不带素材
    const only = buildTaskInput(
      video(),
      { prompt: "x", op: "i2v" },
      { ...emptyB(), images: [pending] },
    );
    expect(only.errors).toEqual({});
  });

  test("全能参考：至少一个素材", () => {
    expect(buildTaskInput(video(), { prompt: "x", op: "omni" }).errors.images).toContain(
      "至少 1 个",
    );
    const audio = link({ edgeId: "a", sourceKind: "audio", assetId: "9" });
    const built = buildTaskInput(
      video(),
      { prompt: "x", op: "omni" },
      { ...emptyB(), audios: [audio] },
    );
    expect(built.errors).toEqual({});
    expect(built.input.audios).toEqual([9]);
  });

  test("全能参考：前面连着素材节点（哪怕还没出图）就不报错，也能提交", () => {
    const empty = link({ edgeId: "e", sourceKind: "image" }); // 图片节点还没素材
    const built = buildTaskInput(
      video(),
      { prompt: "x", op: "omni" },
      { ...emptyB(), images: [empty] },
    );
    expect(built.errors).toEqual({});
    expect(built.input.images).toBeUndefined();
  });

  test("图生方式：前面连着图片节点（还没出图）也不报错；什么都没连才报错", () => {
    const empty = link({ edgeId: "e", sourceKind: "image" });
    const built = buildTaskInput(
      video(),
      { prompt: "x", op: "i2v" },
      { ...emptyB(), images: [empty] },
    );
    expect(built.errors).toEqual({});
    expect(buildTaskInput(video(), { prompt: "x", op: "i2v" }).errors.images).toContain(
      "至少 1 张",
    );
  });

  test("文本模型没有 op 和素材", () => {
    const { input, errors } = buildTaskInput(defaultCapabilities("text"), { prompt: "你好" });
    expect(errors).toEqual({});
    expect(input).toEqual({ prompt: "你好" });
  });

  test("还没拿到能力（模型清单未加载）时什么也不提交", () => {
    expect(buildTaskInput(undefined, { prompt: "x" })).toEqual({ input: {}, errors: {} });
  });
});

describe("switchModelParams", () => {
  test("保留提示词与同名同类型且仍成立的参数，丢弃其余", () => {
    const next = video();
    next.params!.duration.max = 6;
    const switched = switchModelParams(video(), next, {
      prompt: "猫",
      op: "omni",
      aspect_ratio: "16:9",
      duration: 10,
      images: ["1"],
      stale: "x",
    });
    expect(switched.params).toEqual({
      prompt: "猫",
      op: "omni",
      aspect_ratio: "16:9",
      images: ["1"],
    });
    expect(switched.droppedNames.sort()).toEqual(["duration", "stale"]);
  });

  test("新模型不再支持当前生成方式时回落到第一种，该方式下不能用的手动素材一并丢弃", () => {
    const next = video();
    next.ops = ["t2v", "i2v"]; // 去掉 omni
    const switched = switchModelParams(video(), next, { prompt: "猫", op: "omni", images: ["1"] });
    expect(switched.params).toEqual({ prompt: "猫" });
    expect(switched.droppedNames).toEqual(["images"]);
  });

  test("新模型不再接收手动素材时丢弃并报出", () => {
    const text = defaultCapabilities("text");
    const switched = switchModelParams(video(), text, { prompt: "x", op: "i2v", images: ["1"] });
    expect(switched.params).toEqual({ prompt: "x" });
    expect(switched.droppedLabels).toEqual(["参考图片"]);
  });
});

describe("其它", () => {
  test("readParams：旧节点的 prompt 兼容", () => {
    expect(readParams({ prompt: "旧" })).toEqual({ prompt: "旧" });
    expect(readParams({ prompt: "旧", params: { prompt: "新" } })).toEqual({ prompt: "新" });
  });

  test("paramSummary：开放参数的当前取值", () => {
    expect(paramSummary(video(), {})).toBe("Auto · 5秒 · 生成音频开");
    expect(
      paramSummary(video(), { aspect_ratio: "16:9", duration: 8, generate_audio: false }),
    ).toBe("16:9 · 8秒 · 生成音频关");
    const withText = video();
    withText.params!.style_note = {
      type: "string",
      label: "风格",
      open: true,
      unit: "风",
    };
    expect(paramSummary(withText, { style_note: "电影感" })).toContain("电影感风");
  });
});

describe("图片：生成方式自动切换", () => {
  const image = () => defaultCapabilities("image");
  const textToImageOnly = (): Capabilities => ({ ...image(), ops: ["t2i"] });

  test("isAutoOp：同时支持文生图和图生图的模型才自动切换，视频不算", () => {
    expect(isAutoOp(image())).toBe(true);
    expect(isAutoOp(textToImageOnly())).toBe(false);
    expect(isAutoOp(video())).toBe(false);
    expect(isAutoOp(undefined)).toBe(false);
  });

  test("currentOp：没有图片引用是文生图，有就是图生图，忽略节点里存的 op", () => {
    expect(currentOp(image(), {})).toBe("t2i");
    expect(currentOp(image(), {}, true)).toBe("i2i");
    expect(currentOp(image(), { op: "i2i" })).toBe("t2i");
    expect(currentOp(image(), { op: "t2i" }, true)).toBe("i2i");
  });

  test("currentOp：只支持一种方式的模型不受引用影响；视频仍按用户选的", () => {
    expect(currentOp(textToImageOnly(), {}, true)).toBe("t2i");
    expect(currentOp(video(), { op: "omni" }, true)).toBe("omni");
    expect(currentOp(video(), {}, true)).toBe("t2v");
  });

  test("refPanelOp：自动切换的模型始终按图生图摆出素材口，别的照原样", () => {
    expect(refPanelOp(image(), "t2i")).toBe("i2i");
    expect(refKindsOf(image(), refPanelOp(image(), "t2i"))).toEqual(["image"]);
    expect(refPanelOp(video(), "t2v")).toBe("t2v");
    expect(refPanelOp(textToImageOnly(), "t2i")).toBe("t2i");
  });

  test("acceptsSourceKind：图片节点没有引用时也收图片，这样才能拉第一根线进来", () => {
    expect(acceptsSourceKind(image(), "t2i", "image")).toBe(true);
    expect(acceptsSourceKind(image(), "t2i", "script")).toBe(true);
    expect(acceptsSourceKind(image(), "t2i", "video")).toBe(false); // 参考视频关闭
    expect(acceptsSourceKind(textToImageOnly(), "t2i", "image")).toBe(false);
  });

  test("buildTaskInput：没有引用提交文生图，不报缺参考图", () => {
    const { input, errors } = buildTaskInput(image(), { prompt: "一只猫" });
    expect(errors).toEqual({});
    expect(input.op).toBe("t2i");
    expect(input.images).toBeUndefined();
  });

  test("buildTaskInput：连线引用图片提交图生图，素材进 images", () => {
    const a = link({ edgeId: "a", assetId: "1" });
    const { input, errors } = buildTaskInput(
      image(),
      { prompt: "改成雪夜" },
      { ...emptyB(), images: [a] },
    );
    expect(errors).toEqual({});
    expect(input.op).toBe("i2i");
    expect(input.images).toEqual([1]);
  });

  test("buildTaskInput：手动添加的参考图同样触发图生图", () => {
    const { input, errors } = buildTaskInput(image(), { prompt: "x", images: ["7"] });
    expect(errors).toEqual({});
    expect(input.op).toBe("i2i");
    expect(input.images).toEqual([7]);
  });

  test("buildTaskInput：单值 image 参数只在可见方式提交，asset ID 规范成数字且不会误当布尔", () => {
    const caps = image();
    caps.params = {
      ...caps.params,
      mask: {
        type: "image",
        label: "遮罩",
        open: true,
        visible_when: { op: "i2i" },
      },
    };
    const textOnly = buildTaskInput(caps, { prompt: "x", op: "t2i", mask: "42" });
    expect(textOnly.errors).toEqual({});
    expect(textOnly.input.mask).toBeUndefined();

    const edit = buildTaskInput(caps, { prompt: "x", op: "i2i", images: ["7"], mask: "42" });
    expect(edit.errors).toEqual({});
    expect(edit.input.mask).toBe(42);

    const missing = buildTaskInput(caps, { prompt: "x", op: "i2i", images: ["7"] });
    expect(missing.errors.mask).toBeUndefined();
    expect(missing.input.mask).toBeUndefined();
  });

  test("buildTaskInput：连着的图片都还没出图时按文生图提交，不报错", () => {
    const pending = link({ edgeId: "a", assetId: undefined, sourceLabel: "图片 A" });
    const { input, errors } = buildTaskInput(
      image(),
      { prompt: "x" },
      { ...emptyB(), images: [pending] },
    );
    expect(errors).toEqual({});
    expect(input.op).toBe("t2i");
    expect(input.images).toBeUndefined();
  });

  test("hasImageRefs：只有已出图的上游或手动图才算有图片引用", () => {
    const pending = link({ edgeId: "a", assetId: undefined });
    expect(hasImageRefs({}, { images: [pending] })).toBe(false);
    expect(hasImageRefs({}, { images: [link({ edgeId: "b", assetId: "3" })] })).toBe(true);
    expect(hasImageRefs({ images: ["7"] }, { images: [pending] })).toBe(true);
  });

  test("switchModelParams：换到自动切换的模型，手动参考图保留", () => {
    const switched = switchModelParams(image(), image(), { prompt: "x", images: ["3"] });
    expect(switched.params.images).toEqual(["3"]);
    expect(switched.droppedLabels).toEqual([]);
  });

  test("switchModelParams：同类型 string 参数保留，换成非 string 时丢弃并报出", () => {
    const oldCaps = video();
    oldCaps.params!.style_note = {
      type: "string",
      label: "风格说明",
      open: true,
      default: "电影感",
    };
    const same = switchModelParams(oldCaps, oldCaps, {
      prompt: "x",
      style_note: "写实",
    });
    expect(same.params.style_note).toBe("写实");
    expect(same.droppedNames).toEqual([]);

    const next = video();
    next.params!.style_note = {
      type: "enum",
      label: "风格说明",
      open: true,
      options: ["写实", "电影感"],
      default: "电影感",
    };
    const changed = switchModelParams(oldCaps, next, { prompt: "x", style_note: "写实" });
    expect(changed.params.style_note).toBeUndefined();
    expect(changed.droppedLabels).toEqual(["风格说明"]);
  });
});

function emptyB() {
  return { images: [], videos: [], audios: [] } as {
    prompt?: IncomingLink;
    images: IncomingLink[];
    videos: IncomingLink[];
    audios: IncomingLink[];
  };
}

describe("opToAcceptSource：连线时当前方式收不下就换一种", () => {
  test("文生视频接图片 / 音频：切到全能参考", () => {
    expect(opToAcceptSource(video(), "t2v", "image")).toBe("omni");
    expect(opToAcceptSource(video(), "t2v", "audio")).toBe("omni");
  });

  test("图生视频接音频：切到全能参考；接图片本来就收，不切", () => {
    expect(opToAcceptSource(video(), "i2v", "audio")).toBe("omni");
    expect(opToAcceptSource(video(), "i2v", "image")).toBeUndefined();
  });

  test("文字总是收，已经是全能参考也不用切", () => {
    expect(opToAcceptSource(video(), "t2v", "script")).toBeUndefined();
    expect(opToAcceptSource(video(), "omni", "image")).toBeUndefined();
  });

  test("没有全能参考的模型：退而求其次切到收这种素材的方式", () => {
    const caps = { ...video(), ops: ["t2v", "i2v"] as Capabilities["ops"] };
    expect(opToAcceptSource(caps, "t2v", "image")).toBe("i2v");
    expect(opToAcceptSource(caps, "t2v", "audio")).toBeUndefined();
  });

  test("哪种方式都收不下（视频素材关闭）或清单没到：不切", () => {
    expect(opToAcceptSource(video(), "t2v", "video")).toBeUndefined();
    expect(opToAcceptSource(undefined, "t2v", "image")).toBeUndefined();
  });
});

describe("opDisabledHint：有没有参考素材决定哪些生成方式灰掉", () => {
  test("没有参考素材：要引用素材的方式禁用，提示要连什么节点", () => {
    expect(opDisabledHint(video(), "t2v", false)).toBeUndefined();
    expect(opDisabledHint(video(), "i2v", false)).toBe("需要连接图片节点");
    expect(opDisabledHint(video(), "omni", false)).toBe("需要连接图片/音频节点"); // 视频素材关闭
  });

  test("已有参考素材：文生方式禁用，其余可选", () => {
    expect(opDisabledHint(video(), "t2v", true)).toBe("已有参考素材，文生视频不可用");
    expect(opDisabledHint(video(), "i2v", true)).toBeUndefined();
    expect(opDisabledHint(video(), "omni", true)).toBeUndefined();
  });

  test("清单没到不禁用", () => {
    expect(opDisabledHint(undefined, "omni", false)).toBeUndefined();
  });
});

describe("参考素材的共用规则（画布参考卡和首页输入卡片都用）", () => {
  test("refKindOfFile：按 MIME 前缀判断种类，其余为 null", () => {
    expect(refKindOfFile({ type: "image/png" })).toBe("image");
    expect(refKindOfFile({ type: "video/mp4" })).toBe("video");
    expect(refKindOfFile({ type: "audio/mpeg" })).toBe("audio");
    expect(refKindOfFile({ type: "application/pdf" })).toBeNull();
    expect(refKindOfFile({ type: "" })).toBeNull();
  });

  test("acceptableRefKinds：开着且至少有一种生成方式收的种类", () => {
    expect(acceptableRefKinds(video())).toEqual(["image", "audio"]); // 视频参考没开
    expect(acceptableRefKinds(defaultCapabilities("video"))).toEqual(["image", "video", "audio"]);
    expect(acceptableRefKinds(defaultCapabilities("image"))).toEqual(["image"]);
    expect(acceptableRefKinds(defaultCapabilities("audio"))).toEqual([]);
    expect(acceptableRefKinds(undefined)).toEqual([]);
  });

  test("refUploadError：不收 / 已满 / 太大 / 可以", () => {
    const spec = { on: true, max: 2, max_mb: 1 };
    const small = { size: 100 };
    expect(refUploadError(undefined, "image", small, 0)).toBe("当前模型不支持参考图片");
    expect(refUploadError({ on: false, max: 2, max_mb: 1 }, "video", small, 0)).toBe(
      "当前模型不支持参考视频",
    );
    expect(refUploadError(spec, "image", small, 2)).toBe("参考图片最多 2 个");
    expect(refUploadError(spec, "image", { size: 2 * 1024 * 1024 }, 0)).toBe(
      "单个参考图片不能超过 1 MB",
    );
    expect(refUploadError(spec, "image", small, 1)).toBeNull();
  });
});

describe("手动素材与当前生成方式（画布引用条）", () => {
  test("opForNewManualRef：当前方式收不下时切到收它的方式，图片模型不切", () => {
    // 文生视频下传了图片：优先全能参考，其次图生视频
    expect(opForNewManualRef(video(), "t2v", "image")).toBe("omni");
    expect(opForNewManualRef(video(), "i2v", "audio")).toBe("omni");
    const onlyI2v = { ...video(), ops: ["t2v", "i2v"] as Capabilities["ops"] };
    expect(opForNewManualRef(onlyI2v, "t2v", "image")).toBe("i2v");
    // 已经收得下就不切；哪种方式都收不下（视频参考没开）也不切，交给上传前校验拦
    expect(opForNewManualRef(video(), "omni", "image")).toBeUndefined();
    expect(opForNewManualRef(video(), "t2v", "video")).toBeUndefined();
    // 图片模型的方式由有没有参考图决定，不往参数里写 op
    expect(opForNewManualRef(defaultCapabilities("image"), "t2i", "image")).toBeUndefined();
    expect(opForNewManualRef(undefined, undefined, "image")).toBeUndefined();
  });

  test("droppedManualRef：手动素材当前方式一个都没收进去时指出来，拦住提交", () => {
    // 文生视频不收参考图：之前加的图片就被丢下了
    const caps = video();
    const built = buildTaskInput(
      caps,
      { prompt: "x", op: "t2v", images: [11], audios: [12] },
      undefined,
      "t2v",
    );
    expect(built.input.images).toBeUndefined();
    expect(droppedManualRef(built, { images: [11], audios: [12] })).toBe("images");
    // 切到全能参考后两种都用上了
    const omni = buildTaskInput(caps, { prompt: "x", op: "omni", images: [11], audios: [12] });
    expect(omni.input.images).toEqual([11]);
    expect(omni.input.audios).toEqual([12]);
    expect(droppedManualRef(omni, { images: [11], audios: [12] })).toBeUndefined();
    // 已经报了数量超限的不再重复提示；没有手动素材的返回 undefined
    expect(
      droppedManualRef({ input: {}, errors: { images: "参考图片最多 1 个" } }, { images: [1, 2] }),
    ).toBeUndefined();
    expect(droppedManualRef({ input: {}, errors: {} }, {})).toBeUndefined();
  });
});

describe("首尾帧（视频）：恰好两张图，顺序有意义", () => {
  const frames = (): Capabilities => {
    const caps = video();
    caps.ops = ["t2v", "i2v", "flf"];
    caps.refs.image.max = 2;
    return caps;
  };

  test("OP_LABEL / refKindsOf：首尾帧只引用图片", () => {
    expect(OP_LABEL.flf).toBe("首尾帧");
    expect(refKindsOf(frames(), "flf")).toEqual(["image"]);
    expect(acceptableRefKinds(frames())).toEqual(["image"]);
  });

  test("buildTaskInput：恰好两张通过并保持顺序；一张、三张都拦住", () => {
    const caps = frames();
    const ok = buildTaskInput(caps, { prompt: "转场", op: "flf", images: [11, 12] });
    expect(ok.errors).toEqual({});
    expect(ok.input.op).toBe("flf");
    expect(ok.input.images).toEqual([11, 12]);

    // 一张时报错拦住提交（有错误时 input 不会被发送）
    const one = buildTaskInput(caps, { prompt: "转场", op: "flf", images: [11] });
    expect(one.errors.images).toContain("首尾帧需要恰好 2 张");

    const three = buildTaskInput(caps, { prompt: "转场", op: "flf", images: [11, 12, 13] });
    expect(three.errors.images).toContain("首尾帧需要恰好 2 张");
  });

  test("没有图片时不在这里报（前面连的节点可能还没出图），由提交时的空素材提示处理", () => {
    const built = buildTaskInput(frames(), { prompt: "转场", op: "flf" });
    expect(built.input.op).toBe("flf");
    expect(built.errors.images).toContain("首尾帧");
  });

  test("文生视频下加第一张图切到图生视频；首尾帧要两张，不当第一张图的落点", () => {
    expect(opForNewManualRef(frames(), "t2v", "image")).toBe("i2v");
    expect(opForNewManualRef(frames(), "flf", "image")).toBeUndefined();
  });
});

describe("视频编辑、延展、超分", () => {
  const sourceVideoCaps = (): Capabilities => ({
    ops: ["edit", "extend", "upscale"],
    refs: {
      image: { on: true, max: 2, max_mb: 10 },
      audio: { on: false, max: 0, max_mb: 0 },
      video: { on: false, max: 0, max_mb: 0 },
    },
    prompt: { max_length: 100 },
    params: {
      resolution: {
        type: "enum",
        label: "清晰度",
        open: true,
        options: ["720P", "1080P"],
        default: "1080P",
      },
    },
  });

  test("中文名、引用素材种类与输入口按后端规则映射", () => {
    expect(OP_LABEL.edit).toBe("视频编辑");
    expect(OP_LABEL.extend).toBe("视频延展");
    expect(OP_LABEL.upscale).toBe("视频超分");
    const caps = sourceVideoCaps();
    expect(refKindsOf(caps, "edit")).toEqual(["video"]);
    expect(refKindsOf(caps, "extend")).toEqual(["video"]);
    expect(refKindsOf(caps, "upscale")).toEqual(["video"]);
    expect(inputPorts(caps, "edit").map((item) => item.id)).toEqual(["prompt", "videos"]);
    expect(inputPorts(caps, "upscale").map((item) => item.id)).toEqual(["prompt", "videos"]);
    expect(acceptableRefKinds(caps)).toEqual(["video"]);
  });

  test("refs.video 关闭时，编辑 / 延展 / 超分仍能连入源视频并固定上限 1 个", () => {
    const caps = sourceVideoCaps();
    const source = link({
      edgeId: "v1",
      sourceId: "video-node",
      sourceKind: "video",
      sourceLabel: "源视频",
      assetId: "9",
    });
    for (const op of ["edit", "extend", "upscale"] as const) {
      expect(acceptsSourceKind(caps, op, "video")).toBe(true);
      const bound = resolveBindings(caps, op, [source]);
      expect(bound.videos.map((item) => item.edgeId)).toEqual(["v1"]);
      expect(refMax(caps, "video", op)).toBe(1);
    }
    expect(opToAcceptSource({ ...caps, ops: ["t2v", "upscale"] }, "t2v", "video")).toBe("upscale");
  });

  test("共享 helper：源视频规格与标签不依赖 refs.video，且上传视频会自动切到收它的方式", () => {
    const caps = sourceVideoCaps();
    caps.ops = ["t2v", "upscale"];
    expect(hasSourceVideoOp(caps)).toBe(true);
    expect(isSourceVideoInput(caps, "video", "t2v")).toBe(true);
    expect(refLabelForOp(caps, "video", "t2v")).toBe("源视频");
    expect(refSpecForOp(caps, "video", "t2v")).toMatchObject({ on: true, max: 1 });
    expect(acceptableRefKinds(caps)).toEqual(["video"]);
    expect(opForNewManualRef(caps, "t2v", "video")).toBe("upscale");

    // refs.video 打开且当前方式是全能参考时，视频仍按参考视频处理；编辑方式本身固定源视频 1 个。
    const both = sourceVideoCaps();
    both.ops = ["t2v", "omni", "edit"];
    both.refs.video = { on: true, max: 3, max_mb: 20 };
    expect(isSourceVideoInput(both, "video", "t2v")).toBe(false);
    expect(refLabelForOp(both, "video", "t2v")).toBe("参考视频");
    expect(refSpecForOp(both, "video", "t2v")).toMatchObject({ on: true, max: 3 });
    expect(isSourceVideoInput(both, "video", "edit")).toBe(true);
    expect(refLabelForOp(both, "video", "edit")).toBe("源视频");
    expect(refSpecForOp(both, "video", "edit")).toMatchObject({ on: true, max: 1 });
  });

  test("edit / extend 必须有源视频和提示词，提交的 input 带 op 与 videos", () => {
    const caps = sourceVideoCaps();
    for (const op of ["edit", "extend"] as const) {
      expect(buildTaskInput(caps, { prompt: "保持原镜头", op }).errors.videos).toContain("源视频");
      expect(buildTaskInput(caps, { prompt: "", op, videos: [9] }).errors.prompt).toBe(
        "请填写提示词",
      );
      const built = buildTaskInput(caps, { prompt: "保持原镜头", op, videos: [9] });
      expect(built.errors).toEqual({});
      expect(built.input).toMatchObject({ prompt: "保持原镜头", op, videos: [9] });
      expect(built.input.images).toBeUndefined();
    }
  });

  test("upscale 必须有源视频和清晰度，但可以没有提示词", () => {
    const caps = sourceVideoCaps();
    expect(buildTaskInput(caps, { op: "upscale", resolution: "1080P" }).errors.videos).toContain(
      "源视频",
    );
    const built = buildTaskInput(caps, { op: "upscale", videos: [9] });
    expect(built.errors).toEqual({});
    expect(built.input).toMatchObject({ op: "upscale", videos: [9], resolution: "1080P" });
    expect(built.input.prompt).toBeUndefined();

    const noResolution = { ...caps, params: {} };
    const missing = buildTaskInput(noResolution, { op: "upscale", videos: [9] });
    expect(missing.errors.resolution).toContain("resolution");
    expect(missing.errors.prompt).toBeUndefined();
  });

  test("编辑 / 延展 / 超分的源视频不依赖 refs.video，但超过 1 个会报错", () => {
    const caps = sourceVideoCaps();
    const single = buildTaskInput(caps, { op: "upscale", videos: [9] });
    expect(single.errors).toEqual({});
    expect(single.input.videos).toEqual([9]);
    const over = buildTaskInput(caps, { op: "upscale", videos: [9, 10] });
    expect(over.errors.videos).toContain("最多 1 个");
    expect(over.errors.videos).toContain("源视频");
  });

  test("生成方式禁用提示按源视频说明", () => {
    const caps = sourceVideoCaps();
    expect(opDisabledHint(caps, "upscale", false)).toBe("需要连接视频节点");
    expect(opDisabledHint(caps, "edit", false)).toBe("需要连接视频节点");
  });
});
