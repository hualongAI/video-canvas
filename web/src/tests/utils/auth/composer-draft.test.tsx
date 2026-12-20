import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import { useComposerStore } from "@/store/composer";
import { installDom, type DomEnv } from "@/tests/helpers/dom";
import {
  COMPOSER_AUTH_DRAFT_STORAGE_KEY,
  restoreComposerAuthDraft,
  saveComposerAuthDraft,
} from "@/utils/auth/composer-draft";
import service from "@/utils/requests/service";

let dom: DomEnv;

beforeAll(async () => {
  dom = await installDom();
});

afterAll(() => dom.restore());

beforeEach(() => {
  dom.win.sessionStorage.clear();
  useComposerStore.setState({
    mode: "image",
    modelByMode: {},
    paramsByModel: {},
    text: "",
    refs: [],
    fillSeq: 0,
    sending: false,
  });
});

afterEach(() => {
  useComposerStore.setState({ text: "", refs: [], sending: false });
});

describe("华龙授权期间的输入卡片草稿", () => {
  test("保存并恢复提示词、模式、参数、参考图顺序", () => {
    useComposerStore.setState({
      mode: "video",
      modelByMode: { video: "model-video" },
      paramsByModel: { "model-video": { op: "i2v", duration: 5 } },
      text: "黄昏的海面，镜头缓慢推进",
      refs: [
        {
          kind: "image",
          id: "ref-first",
          assetId: "101",
          url: "/files/first.jpg",
          name: "首帧.png",
          status: "done",
        },
        {
          kind: "image",
          id: "ref-last",
          assetId: "102",
          url: "/files/last.jpg",
          name: "尾帧.png",
          status: "done",
        },
      ],
    });

    expect(saveComposerAuthDraft()).toBe(true);
    useComposerStore.setState({ mode: "image", text: "", refs: [], paramsByModel: {} });
    expect(restoreComposerAuthDraft()).toBe(true);

    const state = useComposerStore.getState();
    expect(state.mode).toBe("video");
    expect(state.text).toBe("黄昏的海面，镜头缓慢推进");
    expect(state.refs.map((ref) => ref.assetId)).toEqual(["101", "102"]);
    expect(state.paramsByModel["model-video"]).toEqual({ op: "i2v", duration: 5 });
    expect(dom.win.sessionStorage.getItem(COMPOSER_AUTH_DRAFT_STORAGE_KEY)).toBeNull();
    expect(restoreComposerAuthDraft()).toBe(false);
  });

  test("blob 预览地址不写入存储，恢复后按素材 ID 补回缩略图", async () => {
    const get = spyOn(service, "get").mockResolvedValue({
      id: 101,
      url: "/files/restored.jpg",
      kind: "image",
      mime_type: "image/png",
      byte_size: 10,
    } as never);
    useComposerStore.setState({
      text: "保留参考图",
      refs: [
        {
          kind: "image",
          id: "ref-blob",
          assetId: "101",
          url: "blob:http://localhost/preview",
          name: "参考图.png",
          status: "done",
        },
      ],
    });

    expect(saveComposerAuthDraft()).toBe(true);
    const raw = dom.win.sessionStorage.getItem(COMPOSER_AUTH_DRAFT_STORAGE_KEY);
    expect(raw).not.toContain("blob:http://localhost/preview");
    useComposerStore.setState({ text: "", refs: [] });
    expect(restoreComposerAuthDraft()).toBe(true);
    await dom.flush();

    expect(useComposerStore.getState().refs[0]?.url).toBe("/files/restored.jpg");
    expect(get).toHaveBeenCalledWith("/assets/101", undefined, { silent: true });
    get.mockRestore();
  });

  test("上传中或上传失败的素材会阻止授权跳转，避免静默丢失", () => {
    useComposerStore.setState({
      text: "等待上传",
      refs: [
        {
          kind: "image",
          id: "ref-uploading",
          name: "上传中.png",
          status: "uploading",
        },
      ],
    });

    expect(saveComposerAuthDraft()).toBe(false);
    expect(dom.win.sessionStorage.getItem(COMPOSER_AUTH_DRAFT_STORAGE_KEY)).toBeNull();
  });

  test("过期或损坏的草稿不会恢复", () => {
    useComposerStore.setState({ text: "旧草稿" });
    expect(saveComposerAuthDraft()).toBe(true);
    const raw = dom.win.sessionStorage.getItem(COMPOSER_AUTH_DRAFT_STORAGE_KEY);
    expect(raw).toBeTruthy();
    dom.win.sessionStorage.setItem(
      COMPOSER_AUTH_DRAFT_STORAGE_KEY,
      JSON.stringify({ ...JSON.parse(raw!), savedAt: Date.now() - 31 * 60 * 1000 }),
    );
    useComposerStore.setState({ text: "" });
    expect(restoreComposerAuthDraft()).toBe(false);
    expect(useComposerStore.getState().text).toBe("");
  });

  test("换账号后不恢复上一个账号的草稿", () => {
    useComposerStore.setState({ text: "上一个账号的提示词" });
    expect(saveComposerAuthDraft()).toBe(true);
    const raw = dom.win.sessionStorage.getItem(COMPOSER_AUTH_DRAFT_STORAGE_KEY);
    dom.win.sessionStorage.setItem(
      COMPOSER_AUTH_DRAFT_STORAGE_KEY,
      JSON.stringify({ ...JSON.parse(raw!), scope: "user:999" }),
    );
    useComposerStore.setState({ text: "" });
    expect(restoreComposerAuthDraft()).toBe(false);
    expect(useComposerStore.getState().text).toBe("");
  });
});
