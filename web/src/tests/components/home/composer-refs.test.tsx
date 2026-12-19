import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ComposerRefs } from "@/components/home/composer-refs";
import type { Capabilities, GenerationOp } from "@/api/model/type";
import type { ComposerRef } from "@/utils/conversation/submission";

const image = (id: string): ComposerRef => ({
  kind: "image",
  id,
  assetId: id,
  url: `https://example.com/${id}.png`,
  name: `${id}.png`,
  status: "done",
});

const video = (ops: GenerationOp[]): Capabilities => ({
  ops,
  refs: {
    image: { on: true, max: 2, max_mb: 10 },
    audio: { on: false, max: 0, max_mb: 0 },
    video: { on: false, max: 0, max_mb: 0 },
  },
  prompt: { max_length: 4000 },
});

const render = (caps: Capabilities, op: GenerationOp | undefined, refs: ComposerRef[]) =>
  renderToStaticMarkup(
    <ComposerRefs
      mode="video"
      refs={refs}
      caps={caps}
      status="ready"
      op={op}
      onFiles={() => {}}
      onFirstFrame={() => {}}
      onLastFrame={() => {}}
      onRetry={() => {}}
      onRemove={() => {}}
    />,
  );

describe("输入卡片的首尾帧槽位", () => {
  test("模型支持首尾帧：尾帧槽可放，不再写「等网关支持」", () => {
    const html = render(video(["t2v", "i2v", "flf"]), "flf", [image("a"), image("b")]);
    expect(html).not.toContain("等网关支持");
    expect(html).not.toContain("当前模型不支持首尾帧");
  });

  test("首尾帧方式：第 1 张在首帧槽、第 2 张在尾帧槽，参考图槽不再重复列它们", () => {
    const html = render(video(["t2v", "i2v", "flf"]), "flf", [image("a"), image("b")]);
    const first = html.slice(
      html.indexOf("composer-slot-first"),
      html.indexOf("composer-slot-last"),
    );
    const last = html.slice(
      html.indexOf("composer-slot-last"),
      html.indexOf("composer-slot-audio"),
    );
    const refs = html.slice(
      html.indexOf("composer-slot-image"),
      html.indexOf("composer-slot-first"),
    );
    expect(first).toContain("a.png");
    expect(first).not.toContain("b.png");
    expect(last).toContain("b.png");
    expect(last).not.toContain("a.png");
    expect(refs).not.toContain("a.png");
    expect(refs).not.toContain("b.png");
  });

  test("模型不支持首尾帧：尾帧槽置灰并说明原因", () => {
    const html = render(video(["t2v", "i2v"]), "i2v", [image("a")]);
    expect(html).toContain("当前模型不支持首尾帧");
  });

  test("refs.video 关闭但支持视频编辑：仍显示源视频槽，固定最多 1 个", () => {
    const caps: Capabilities = {
      ...video(["t2v", "edit"]),
      refs: {
        ...video(["t2v", "edit"]).refs,
        video: { on: false, max: 0, max_mb: 0 },
      },
    };
    const html = render(caps, "edit", []);
    expect(html).toContain("composer-slot-video");
    expect(html).toContain("源视频");
    expect(html).not.toContain("参考视频");
    expect(html).toContain("最多 1 个");
  });

  test("编辑方式下即使 refs.video 配了更大上限，源视频仍只收 1 个", () => {
    const caps: Capabilities = {
      ...video(["edit"]),
      refs: {
        ...video(["edit"]).refs,
        video: { on: true, max: 5, max_mb: 100 },
      },
    };
    const html = render(caps, "edit", []);
    expect(html).toContain("源视频");
    expect(html).toContain("最多 1 个");
    expect(html).not.toContain("最多 5 个");
  });

  test("只支持视频编辑的模型即使 refs.image 开启，参考图槽也置灰，只保留源视频入口", () => {
    const html = render(video(["edit"]), "edit", []);
    expect(html).toContain("当前模型不支持参考图片");
    expect(html).toContain("源视频");
  });

  test("refs.video 开启且当前是全能参考时显示参考视频；切到编辑方式仍是固定 1 个源视频", () => {
    const caps: Capabilities = {
      ...video(["t2v", "omni", "edit"]),
      refs: {
        ...video(["t2v", "omni", "edit"]).refs,
        video: { on: true, max: 3, max_mb: 20 },
      },
    };
    const omni = render(caps, "omni", []);
    expect(omni).toContain("参考视频");
    expect(omni).not.toContain("源视频");
    expect(omni).toContain("最多 3 个");

    const edit = render(caps, "edit", []);
    expect(edit).toContain("源视频");
    expect(edit).not.toContain("参考视频");
    expect(edit).toContain("最多 1 个");
  });

  test("只支持超分的模型即使当前是文生方式，也保留源视频上传入口并标成源视频", () => {
    const caps = video(["t2v", "upscale"]);
    const html = render(caps, "t2v", []);
    expect(html).toContain("composer-slot-video");
    expect(html).toContain("源视频");
    expect(html).toContain("最多 1 个");
  });
});
