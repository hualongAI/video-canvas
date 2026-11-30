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
