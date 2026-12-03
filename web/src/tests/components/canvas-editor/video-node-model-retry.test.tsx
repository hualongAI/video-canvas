import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Editor, TiptapEditorHTMLElement } from "@tiptap/core";
import type { ReactFlowProvider as ReactFlowProviderType } from "@xyflow/react";

import type { TaskPromptPanel as TaskPromptPanelType } from "@/components/canvas-editor/video-node";
import type { TaskNodeModel } from "@/hooks/use-task-node";
import { installDom, type DomEnv } from "@/tests/helpers/dom";
import type { CanvasNodeData } from "@/types";

let dom: DomEnv;
let TaskPromptPanel: typeof TaskPromptPanelType;
let ReactFlowProvider: typeof ReactFlowProviderType;
let mounted: Awaited<ReturnType<DomEnv["mount"]>> | null = null;
let editor: Editor | undefined;
let editorDestroyed: Promise<void> | undefined;

beforeAll(async () => {
  dom = await installDom();
  ({ TaskPromptPanel } = await import("@/components/canvas-editor/video-node"));
  ({ ReactFlowProvider } = await import("@xyflow/react"));
});

afterEach(async () => {
  if (!mounted) return;
  if (editor && !editor.isDestroyed) {
    editorDestroyed = new Promise<void>((resolve) => editor?.once("unmount", () => resolve()));
  }
  await mounted.unmount();
  await editorDestroyed;

  const deadline = Date.now() + 250;
  while (Date.now() < deadline) {
    const settled =
      (!editor || editor.isDestroyed) &&
      !dom.win.document.querySelector(".ProseMirror") &&
      dom.win.document.querySelectorAll("style[data-tiptap-style]").length === 0;
    if (settled) break;
    await dom.flush(10);
  }
  mounted.container.remove();
  mounted = null;
  editor = undefined;
  editorDestroyed = undefined;
});

afterAll(async () => {
  await dom.flush();
  dom.restore();
});

const data: CanvasNodeData = {
  kind: "video",
  label: "视频",
  params: { prompt: "" },
};

test("模型加载失败不自动强制刷新，打开模型菜单时才手动刷新", async () => {
  let reloads = 0;
  const vm = {
    addRef: () => {},
    availableCredits: null,
    bindings: { notices: [] },
    blockedReason: "模型清单加载失败，请稍后重试",
    caps: undefined,
    errors: {},
    linkSource: () => {},
    manualRefItems: [],
    mention: { list: () => ({ canvas: [] }) },
    model: undefined,
    modelKey: "",
    modelOptions: [],
    modelsStatus: "error",
    offline: false,
    params: {},
    price: undefined,
    promptBinding: null,
    refItems: [],
    reloadModels: async () => {
      reloads += 1;
      return false;
    },
    removeRef: () => {},
    running: false,
    setModel: () => {},
    setOp: () => {},
    setPrompt: () => {},
    submit: async () => null,
    submitting: false,
    unlink: () => {},
    uploadKinds: [],
  } as unknown as TaskNodeModel;

  mounted = await dom.mount(
    <ReactFlowProvider>
      <TaskPromptPanel vm={vm} data={data} kind="video" nodeId="video-1" width={480} />
    </ReactFlowProvider>,
  );
  await dom.flush();

  editor = mounted.container.querySelector<TiptapEditorHTMLElement>('[role="textbox"]')?.editor;
  expect(reloads).toBe(0);

  const trigger = mounted.container.querySelector('[aria-label="选择模型"]');
  expect(trigger).not.toBeNull();
  await dom.act(async () => {
    trigger?.dispatchEvent(new dom.win.PointerEvent("pointerdown", { bubbles: true, buttons: 1 }));
  });
  await dom.click(trigger);
  await dom.flush();

  expect(reloads).toBe(1);
});
