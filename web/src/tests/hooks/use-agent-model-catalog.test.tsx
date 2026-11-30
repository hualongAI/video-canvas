import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type {
  act as ReactAct,
  createElement as CreateElement,
  useEffect as UseEffect,
} from "react";
import type { Root, createRoot as CreateRoot } from "react-dom/client";

import type { ModelInfo } from "@/api/model/type";
import type { useAgentModelCatalog as UseAgentModelCatalog } from "@/hooks/use-agent-controller";
import type { useHualongCredentialsStore as UseHualongCredentialsStore } from "@/store/credentials";
import type { useModelsStore as UseModelsStore } from "@/store/models";

const GLOBALS = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "Node",
  "Element",
  "HTMLElement",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
];
const saved: Record<string, unknown> = {};
let win: Window & typeof globalThis;
let act: typeof ReactAct;
let createElement: typeof CreateElement;
let useEffect: typeof UseEffect;
let createRoot: typeof CreateRoot;
let useAgentModelCatalog: typeof UseAgentModelCatalog;
let useModelsStore: typeof UseModelsStore;
let useHualongCredentialsStore: typeof UseHualongCredentialsStore;

const model = (key: string): ModelInfo => ({
  key,
  kind: "agent",
  label: key,
  pricing: { billing: "token", token: { in: 1, out: 1 } },
  capabilities: {
    refs: {
      image: { on: false, max: 0, max_mb: 0 },
      video: { on: false, max: 0, max_mb: 0 },
      audio: { on: false, max: 0, max_mb: 0 },
    },
    prompt: { max_length: 2000 },
    context: { window: 128000, output: 4096 },
  },
});

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const jsdom = new JSDOM("<!doctype html><html><body></body></html>", {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  win = jsdom.window as unknown as Window & typeof globalThis;
  const g = globalThis as unknown as Record<string, unknown>;
  for (const key of GLOBALS) {
    saved[key] = g[key];
    Object.defineProperty(g, key, {
      value: (jsdom.window as unknown as Record<string, unknown>)[key],
      configurable: true,
      writable: true,
    });
  }
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const react = await import("react");
  act = react.act;
  createElement = react.createElement;
  useEffect = react.useEffect;
  createRoot = (await import("react-dom/client")).createRoot;
  useAgentModelCatalog = (await import("@/hooks/use-agent-controller")).useAgentModelCatalog;
  useModelsStore = (await import("@/store/models")).useModelsStore;
  useHualongCredentialsStore = (await import("@/store/credentials")).useHualongCredentialsStore;
});

beforeEach(() => {
  useModelsStore.getState().clear();
  useHualongCredentialsStore.setState({
    status: "ready",
    view: {
      credentials: [
        {
          id: "text-key-a",
          name: "文字 A",
          maskedKey: "********a",
          groupIds: ["1"],
          groupNames: ["文字"],
          usages: ["text"],
          defaultFor: ["text"],
        },
      ],
      defaults: { image: null, video: null, text: "text-key-a" },
    },
  });
});

afterAll(() => {
  const g = globalThis as unknown as Record<string, unknown>;
  for (const key of GLOBALS) {
    Object.defineProperty(g, key, { value: saved[key], configurable: true, writable: true });
  }
  delete g.IS_REACT_ACT_ENVIRONMENT;
});

describe("useAgentModelCatalog", () => {
  test("直接订阅共享 agent 模型缓存，文字默认 Key 一并返回", async () => {
    useModelsStore.setState({
      byKind: {
        agent: { status: "ready", models: [model("agent-a")], loadedAt: Date.now() },
      },
    });
    const current: { value: ReturnType<typeof useAgentModelCatalog> | null } = { value: null };
    function Probe() {
      const catalog = useAgentModelCatalog();
      useEffect(() => {
        current.value = catalog;
      });
      return null;
    }
    const container = win.document.createElement("div");
    let root: Root;
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(Probe));
    });
    expect(current.value?.models.map((item) => item.key)).toEqual(["agent-a"]);
    expect(current.value?.credentialId).toBe("text-key-a");

    await act(async () => {
      useModelsStore.setState({
        byKind: {
          agent: { status: "ready", models: [model("agent-b")], loadedAt: Date.now() },
        },
      });
    });
    expect(current.value?.models.map((item) => item.key)).toEqual(["agent-b"]);
    await act(async () => root.unmount());
  });
});
