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
});
