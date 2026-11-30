import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Editor, TiptapEditorHTMLElement } from "@tiptap/core";

import type { NodePromptInput as NodePromptInputType } from "@/components/canvas/node-prompt-input";
import type { useBillingStore as UseBillingStoreType } from "@/store/billing";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

let dom: DomEnv;
let NodePromptInput: typeof NodePromptInputType;
let useBillingStore: typeof UseBillingStoreType;
let mounted: Awaited<ReturnType<DomEnv["mount"]>> | null = null;
let editor: Editor | undefined;
let editorDestroyed: Promise<void> | undefined;

beforeAll(async () => {
  dom = await installDom();
  ({ NodePromptInput } = await import("@/components/canvas/node-prompt-input"));
  ({ useBillingStore } = await import("@/store/billing"));
});

afterAll(async () => {
  await dom.flush();
  dom.restore();
});

afterEach(async () => {
  if (mounted) {
    if (editor && !editor.isDestroyed) {
      editorDestroyed = new Promise<void>((resolve) => editor?.once("unmount", () => resolve()));
    }
    await mounted.unmount();
    await editorDestroyed;

    const deadline = Date.now() + 250;
    while (Date.now() < deadline) {
      const domSettled =
        (!editor || editor.isDestroyed) &&
        !dom.win.document.querySelector(".ProseMirror") &&
        dom.win.document.querySelectorAll("style[data-tiptap-style]").length === 0;
      if (domSettled) break;
      await dom.flush(10);
    }
    const domSettled =
      (!editor || editor.isDestroyed) &&
      !dom.win.document.querySelector(".ProseMirror") &&
      dom.win.document.querySelectorAll("style[data-tiptap-style]").length === 0;
    mounted.container.remove();
    mounted = null;
    editor = undefined;
    editorDestroyed = undefined;
    if (!domSettled) throw new Error("Tiptap DOM cleanup did not settle");
  }
  useBillingStore.setState({ hualongBillingEnabled: false });
});

describe("Hualong 模式节点生成积分文案", () => {
  test("可见文本和悬停标题移除 0 积分，同时保留阻断原因", async () => {
    useBillingStore.setState({ hualongBillingEnabled: true });
    mounted = await dom.mount(
      <NodePromptInput
        value=""
        onValueChange={() => {}}
        models={[
          {
            id: "gpt-image-external",
            label: "外部计费图片",
            credits: 0,
            priceLabel: "0 积分",
          },
        ]}
        modelId="gpt-image-external"
        onModelChange={() => {}}
        credits={0}
        creditsDetail="0 积分"
        canSubmit={false}
        hint="请先补齐参数"
        onSubmit={() => {}}
        secondarySubmit={{
          label: "生成（含音色）",
          blockedReason: "请先补齐参数",
          extraCredits: 0,
          onSubmit: () => {},
        }}
      />,
    );
    await dom.flush();
    editor = mounted.container.querySelector<TiptapEditorHTMLElement>('[role="textbox"]')?.editor;
    const html = mounted.container.innerHTML;

    expect(html).toContain("请先补齐参数");
    expect(html).not.toContain("0 积分");
    expect(html).not.toContain("本次消耗");
    expect(html).not.toContain("形象");
  });
});
