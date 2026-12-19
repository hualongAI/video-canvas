import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import type { ComposerState, useComposerStore as UseComposerStoreType } from "@/store/composer";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

let dom: DomEnv;
let useComposerStore: typeof UseComposerStoreType;

beforeAll(async () => {
  dom = await installDom();
  useComposerStore = (await import("@/store/composer")).useComposerStore;
});

afterAll(() => dom.restore());

const setState = (next: Partial<ComposerState>) => useComposerStore.setState(next);

beforeEach(() => {
  setState({ text: "", refs: [], paramsByModel: {} });
});

describe("输入台 store 的 clearDraft", () => {
  test("清空草稿和参考图，模式、模型和普通参数保留", () => {
    setState({
      mode: "video",
      modelByMode: { video: "seedance" },
      text: "海面日出",
      refs: [],
      paramsByModel: { seedance: { duration: 5, aspect_ratio: "16:9" } },
    });

    useComposerStore.getState().clearDraft();

    const state = useComposerStore.getState();
    expect(state.text).toBe("");
    expect(state.refs).toEqual([]);
    expect(state.mode).toBe("video");
    expect(state.modelByMode.video).toBe("seedance");
    expect(state.paramsByModel.seedance).toEqual({ duration: 5, aspect_ratio: "16:9" });
  });

  test("跟着参考素材切过去的生成方式一并回到自动，下一条没有素材也不会被拦住", () => {
    setState({
      paramsByModel: {
        seedance: { op: "omni", duration: 5 },
        "gpt-image": { op: "i2i", quality: "low" },
      },
    });

    useComposerStore.getState().clearDraft();

    expect(useComposerStore.getState().paramsByModel).toEqual({
      seedance: { duration: 5 },
      "gpt-image": { quality: "low" },
    });
  });
});
