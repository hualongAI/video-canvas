import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { VideoParamPanel } from "@/components/canvas/video-param-panel";
import type { Capabilities } from "@/api/model/type";
import { emptyBindings } from "@/utils/tasks/capabilities";

const imageCaps: Capabilities = {
  ops: ["t2i", "i2i"],
  refs: {
    image: { on: true, max: 16, max_mb: 50 },
    video: { on: false, max: 0, max_mb: 0 },
    audio: { on: false, max: 0, max_mb: 0 },
  },
  prompt: { max_length: 4000 },
  params: {
    size: {
      type: "enum",
      label: "尺寸",
      open: true,
      options: ["1024x1024", "custom"],
      default: "custom",
    },
    width: {
      type: "number",
      label: "宽度",
      open: true,
      min: 16,
      max: 3840,
      step: 16,
      default: 1536,
      multiple_of: 16,
      pair_with: "height",
      min_product: 655360,
      max_product: 8294400,
      max_aspect_ratio: 3,
      visible_when: { size: "custom" },
      hint: "16 的倍数，单边 ≤ 3840",
    },
    height: {
      type: "number",
      label: "高度",
      open: true,
      min: 16,
      max: 3840,
      step: 16,
      default: 1024,
      visible_when: { size: "custom" },
    },
    output_format: {
      type: "enum",
      label: "输出格式",
      open: true,
      options: ["png", "jpeg", "webp"],
      default: "webp",
    },
    output_compression: {
      type: "number",
      label: "压缩质量",
      open: true,
      min: 0,
      max: 100,
      default: 90,
      visible_when: { output_format: ["jpeg", "webp"] },
    },
    background: {
      type: "enum",
      label: "背景",
      open: true,
      options: ["auto", "opaque", "transparent"],
      default: "auto",
      allowed_when: [
        {
          when: { output_format: "jpeg" },
          allowed: ["auto", "opaque"],
          message: "JPEG 不支持透明背景",
        },
      ],
    },
    quality: {
      type: "enum",
      label: "质量",
      open: true,
      options: ["auto", "low", "medium", "high", "xhigh", "max"],
      default: "xhigh",
    },
    complexity: {
      type: "enum",
      label: "复杂度",
      open: true,
      options: ["low", "medium", "high"],
      default: "high",
    },
    mask: {
      type: "image",
      label: "编辑遮罩",
      open: true,
      visible_when: { op: "i2i" },
      hint: "仅编辑时上传",
    },
  },
};

const renderPanel = (params: Record<string, unknown>, op: "t2i" | "i2i" = "t2i") =>
  renderToStaticMarkup(
    <VideoParamPanel
      caps={imageCaps}
      op={op}
      params={params}
      bindings={emptyBindings()}
      errors={{}}
      showErrors={false}
      onChange={() => {}}
      onAddRef={() => {}}
      onRemoveRef={() => {}}
      listAssets={() => []}
    />,
  );

describe("VideoParamPanel 图片能力", () => {
  test("显示最终像素、模型独有质量和复杂度，不回退成统一参数", () => {
    const html = renderPanel({ size: "custom", width: 1536, height: 1024 });
    expect(html).toContain("1,536 × 1,024");
    expect(html).toContain("1,572,864");
    expect(html).toContain("3:2");
    expect(html).toContain("16 的倍数");
    expect(html).toContain("xhigh");
    expect(html).toContain("max");
    expect(html).toContain("复杂度");
  });

  test("压缩只在 JPEG/WebP 显示，遮罩只在编辑方式显示", () => {
    const png = renderPanel({ output_format: "png" }, "t2i");
    expect(png).not.toContain("压缩质量");
    expect(png).toContain("transparent");
    const jpeg = renderPanel({ output_format: "jpeg" }, "t2i");
    expect(jpeg).toContain("压缩质量");
    expect(jpeg).not.toContain(">transparent<");
    expect(renderPanel({}, "t2i")).not.toContain("编辑遮罩");
    expect(renderPanel({}, "i2i")).toContain("编辑遮罩");
  });

  test("使用预设尺寸时按所选尺寸显示最终像素，不使用隐藏的宽高默认值", () => {
    const html = renderPanel({ size: "1024x1024" });
    expect(html).toContain("输出像素");
    expect(html).toContain("1,024 × 1,024");
    expect(html).toContain("1,048,576");
  });
});

describe("VideoParamPanel 源视频", () => {
  test("refs.video 关闭时，编辑方式仍显示源视频卡且上限 1 个", () => {
    const caps: Capabilities = {
      ops: ["edit"],
      refs: {
        image: { on: true, max: 4, max_mb: 10 },
        video: { on: false, max: 0, max_mb: 0 },
        audio: { on: false, max: 0, max_mb: 0 },
      },
      prompt: { max_length: 4000 },
      params: {},
    };
    const html = renderToStaticMarkup(
      <VideoParamPanel
        caps={caps}
        op="edit"
        params={{}}
        bindings={emptyBindings()}
        errors={{}}
        showErrors={false}
        onChange={() => {}}
        onAddRef={() => {}}
        onRemoveRef={() => {}}
        listAssets={() => []}
      />,
    );
    expect(html).toContain("源视频");
    expect(html).toContain("0 / 1");
    expect(html).not.toContain("0 MB");
  });

  test("refs.video 开启且当前是全能参考时显示参考视频；超分方式显示源视频", () => {
    const caps: Capabilities = {
      ops: ["t2v", "omni", "upscale"],
      refs: {
        image: { on: true, max: 4, max_mb: 10 },
        video: { on: true, max: 3, max_mb: 20 },
        audio: { on: true, max: 1, max_mb: 15 },
      },
      prompt: { max_length: 4000 },
      params: {},
    };
    const renderOp = (op: "omni" | "upscale") =>
      renderToStaticMarkup(
        <VideoParamPanel
          caps={caps}
          op={op}
          params={{}}
          bindings={emptyBindings()}
          errors={{}}
          showErrors={false}
          onChange={() => {}}
          onAddRef={() => {}}
          onRemoveRef={() => {}}
          listAssets={() => []}
        />,
      );
    const omni = renderOp("omni");
    expect(omni).toContain("参考视频");
    expect(omni).not.toContain("源视频");
    const upscale = renderOp("upscale");
    expect(upscale).toContain("源视频");
    expect(upscale).toContain("0 / 1");
  });
});

describe("VideoParamPanel 文本与离散数字参数", () => {
  const paramCaps: Capabilities = {
    ops: ["t2v"],
    refs: {
      image: { on: false, max: 0, max_mb: 0 },
      video: { on: false, max: 0, max_mb: 0 },
      audio: { on: false, max: 0, max_mb: 0 },
    },
    prompt: { max_length: 4000 },
    params: {
      duration: {
        type: "number",
        label: "时长",
        open: true,
        min: 4,
        max: 12,
        default: 8,
        options: [5, 8, 10],
        unit: "秒",
      },
      style_note: {
        type: "string",
        label: "风格说明",
        open: true,
        default: "电影感",
      },
    },
  };
  const html = renderToStaticMarkup(
    <VideoParamPanel
      caps={paramCaps}
      op="t2v"
      params={{}}
      bindings={emptyBindings()}
      errors={{}}
      showErrors={false}
      onChange={() => {}}
      onAddRef={() => {}}
      onRemoveRef={() => {}}
      listAssets={() => []}
    />,
  );

  test("number 有 options 时渲染精确选项，不渲染连续滑块", () => {
    expect(html).toContain("5秒");
    expect(html).toContain("8秒");
    expect(html).toContain("10秒");
    expect(html).toContain('aria-checked="true"');
    expect(html).not.toContain("最短 4");
    expect(html).not.toContain('type="range"');
  });

  test("string 参数渲染文本输入框并回显默认值", () => {
    expect(html).toContain('aria-label="风格说明"');
    expect(html).toContain('type="text"');
    expect(html).toContain('value="电影感"');
  });
});

describe("VideoParamPanel allowed_when 条件", () => {
  const conditionalCaps: Capabilities = {
    ops: ["t2v", "i2v"],
    refs: {
      image: { on: true, max: 1, max_mb: 20 },
      video: { on: false, max: 0, max_mb: 0 },
      audio: { on: false, max: 0, max_mb: 0 },
    },
    prompt: { max_length: 4000 },
    params: {
      aspect_ratio: {
        type: "enum",
        label: "比例",
        open: true,
        options: ["16:9", "9:16", "1:1"],
        default: "16:9",
        allowed_when: [{ when: { op: "t2v" }, allowed: ["16:9"], message: "文生只支持 16:9" }],
      },
      duration: {
        type: "number",
        label: "时长",
        open: true,
        min: 4,
        max: 10,
        options: [5, 8, 10],
        default: 5,
        unit: "秒",
        allowed_when: [{ when: { op: "t2v" }, allowed: [5, 8], message: "文生最长 8 秒" }],
      },
    },
  };
  const render = (op: "t2v" | "i2v") =>
    renderToStaticMarkup(
      <VideoParamPanel
        caps={conditionalCaps}
        op={op}
        params={{}}
        bindings={emptyBindings()}
        errors={{}}
        showErrors={false}
        onChange={() => {}}
        onAddRef={() => {}}
        onRemoveRef={() => {}}
        listAssets={() => []}
      />,
    );

  test("比例网格按当前 op 的 allowed_when 过滤选项", () => {
    const text = render("t2v");
    expect(text).toContain(">16:9<");
    expect(text).not.toContain(">9:16<");
    expect(text).not.toContain(">1:1<");

    const image = render("i2v");
    expect(image).toContain(">16:9<");
    expect(image).toContain(">9:16<");
    expect(image).toContain(">1:1<");
  });

  test("数字离散选项按当前 op 的 allowed_when 过滤", () => {
    const text = render("t2v");
    expect(text).toContain("5秒");
    expect(text).toContain("8秒");
    expect(text).not.toContain("10秒");

    expect(render("i2v")).toContain("10秒");
  });
});
