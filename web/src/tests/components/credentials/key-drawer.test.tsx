import type { MemoryRouter as MemoryRouterType } from "react-router";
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

import type { HualongCredential, HualongCredentialsView } from "@/api/credentials/type";
import type { KeyChip as KeyChipType } from "@/components/credentials/key-chip";
import type { KeyDrawer as KeyDrawerType } from "@/components/credentials/key-drawer";
import { useBillingStore } from "@/store/billing";
import { useComposerStore } from "@/store/composer";
import { useHualongCredentialsStore } from "@/store/credentials";
import { useKeyDrawerStore } from "@/store/key-drawer";
import { useModelsStore } from "@/store/models";
import { installDom, type DomEnv } from "@/tests/helpers/dom";
import { COMPOSER_AUTH_DRAFT_STORAGE_KEY } from "@/utils/auth/composer-draft";
import { HUALONG_RETURN_PATH_STORAGE_KEY } from "@/utils/auth/hualong-return-path";
import { currentSessionScope } from "@/utils/storage/user-id";
import service from "@/utils/requests/service";

let dom: DomEnv;
let KeyDrawer: typeof KeyDrawerType;
let KeyChip: typeof KeyChipType;
let MemoryRouter: typeof MemoryRouterType;

beforeAll(async () => {
  dom = await installDom();
  ({ KeyDrawer } = await import("@/components/credentials/key-drawer"));
  ({ KeyChip } = await import("@/components/credentials/key-chip"));
  ({ MemoryRouter } = await import("react-router"));
});

afterAll(() => dom.restore());

const credential = (
  id: string,
  name: string,
  maskedKey: string,
  group: string,
): HualongCredential => ({
  id,
  name,
  maskedKey,
  groupIds: ["129"],
  groupNames: [group],
  usages: ["video"],
  defaultFor: [],
});

const videoKeys = [
  credential("video-1", "视频画布", "sk-••••8F2K", "视频专用"),
  credential("video-2", "视频画布 备用", "sk-••••9J7D", "视频专用"),
  credential("video-3", "营销素材 通用", "sk-••••3K9M", "综合分组"),
  credential("video-4", "深夜备用", "sk-••••6Q1P", "视频专用"),
];

const videoView = (keys = videoKeys): HualongCredentialsView => ({
  credentials: keys.map((item) => ({
    ...item,
    defaultFor: item.id === "video-1" ? ["video"] : [],
  })),
  defaults: { image: null, video: "video-1", text: null },
});

const buttonWithText = (root: ParentNode, text: string) =>
  [...root.querySelectorAll("button")].find((button) => (button.textContent ?? "").trim() === text);

let fetchCredentials: ReturnType<typeof spyOn>;
let checkCredentialValidity: ReturnType<typeof spyOn>;
let setDefault: ReturnType<typeof spyOn>;
let reloadUsage: ReturnType<typeof spyOn>;
const originalFetchCredentials = useHualongCredentialsStore.getState().fetch;
const originalCheckCredentialValidity = useModelsStore.getState().checkCredentialValidity;
const originalSetDefault = useHualongCredentialsStore.getState().setDefault;
const originalReloadUsage = useModelsStore.getState().reloadUsage;

beforeEach(() => {
  dom.win.sessionStorage.clear();
  dom.win.history.pushState({}, "", "/");
  useBillingStore.setState({
    hualongBillingEnabled: true,
    configStatus: "ready",
    hualongSiteUrl: "https://hualong.example",
  });
  useComposerStore.setState({ mode: "video", text: "", refs: [], paramsByModel: {} });
  useKeyDrawerStore.setState({ open: true, usage: "video" });
  useHualongCredentialsStore.setState({
    status: "ready",
    sessionKey: currentSessionScope(),
    view: videoView(),
  });
  useModelsStore.setState({
    byKind: { video: { status: "ready", models: [], loadedAt: Date.now() } },
    invalidCredentials: {},
  });
  fetchCredentials = spyOn(useHualongCredentialsStore.getState(), "fetch").mockResolvedValue(true);
  checkCredentialValidity = spyOn(
    useModelsStore.getState(),
    "checkCredentialValidity",
  ).mockResolvedValue(true);
  setDefault = spyOn(useHualongCredentialsStore.getState(), "setDefault").mockResolvedValue(true);
  reloadUsage = spyOn(useModelsStore.getState(), "reloadUsage").mockResolvedValue(true);
});

afterEach(() => {
  fetchCredentials?.mockRestore();
  checkCredentialValidity?.mockRestore();
  setDefault?.mockRestore();
  reloadUsage?.mockRestore();
  useHualongCredentialsStore.setState({
    fetch: originalFetchCredentials,
    setDefault: originalSetDefault,
  });
  useModelsStore.setState({
    checkCredentialValidity: originalCheckCredentialValidity,
    reloadUsage: originalReloadUsage,
  });
  useKeyDrawerStore.setState({ open: false, usage: null });
  useHualongCredentialsStore.getState().clear();
  useModelsStore.getState().clear();
  useComposerStore.setState({ mode: "image", text: "", refs: [], paramsByModel: {} });
  useBillingStore.setState({ hualongBillingEnabled: false });
});

const mountDrawer = async () => {
  const mounted = await dom.mount(
    <MemoryRouter initialEntries={["/"]}>
      <KeyDrawer />
    </MemoryRouter>,
  );
  await dom.flush();
  return mounted;
};

describe("右侧 Key 抽屉", () => {
  test("只显示一个推荐摘要和前三个候选，其余通过搜索查看", async () => {
    const mounted = await mountDrawer();
    const body = dom.win.document.body;
    try {
      const candidateNames = [...body.querySelectorAll('[data-slot="key-candidate"]')].map(
        (item) => item.textContent ?? "",
      );

      expect(body.textContent).toContain("视频 Key");
      expect(body.textContent).toContain("当前推荐");
      expect(body.textContent).toContain("当前绑定");
      expect(candidateNames).toHaveLength(3);
      expect(body.textContent).toContain("还有 1 个 Key 未展示");
      expect(candidateNames.join(" ")).not.toContain("深夜备用");
    } finally {
      await mounted.unmount();
    }
  });

  test("搜索能找到未展示的 Key，点击候选只暂存，继续后才保存并关闭", async () => {
    const mounted = await mountDrawer();
    const body = dom.win.document.body;
    try {
      const search = body.querySelector<HTMLInputElement>('input[placeholder="搜索名称或分组"]');
      expect(search).toBeTruthy();
      await dom.type(search, "深夜");
      await dom.flush();

      expect(body.querySelectorAll('[data-slot="key-candidate"]')).toHaveLength(1);
      expect(body.textContent).toContain("深夜备用");
      await dom.click(body.querySelector('[data-slot="key-candidate"]'));
      expect(body.textContent).toContain("当前推荐");
      expect(body.textContent).toContain("深夜备用");
      expect(setDefault).not.toHaveBeenCalled();

      checkCredentialValidity.mockClear();
      await dom.click(buttonWithText(body, "使用此 Key 并继续"));
      await dom.flush();

      expect(checkCredentialValidity).toHaveBeenCalledWith("video", "video-4", {
        silent: false,
        force: true,
      });
      expect(setDefault).toHaveBeenCalledWith("video", "video-4");
      expect(reloadUsage).toHaveBeenCalledWith("video");
      expect(useKeyDrawerStore.getState().open).toBe(false);
    } finally {
      await mounted.unmount();
    }
  });

  test("自动创建先确认，确认后保存返回路径和输入草稿再发起授权", async () => {
    useComposerStore.setState({
      mode: "video",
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
      ],
    });
    dom.win.history.pushState({}, "", "/?mode=video#composer");
    const post = spyOn(service, "post").mockResolvedValue({
      authorize_url: "https://hualong.example/authorize",
    } as never);
    const assign = spyOn(dom.win.location, "assign").mockImplementation(() => undefined);
    const mounted = await mountDrawer();
    const body = dom.win.document.body;
    try {
      await dom.click(buttonWithText(body, "自动创建视频专用 Key"));
      expect(body.querySelector('[role="alertdialog"]')?.textContent).toContain(
        "自动创建视频专用 Key？",
      );
      expect(post).not.toHaveBeenCalled();

      await dom.click(buttonWithText(body, "取消"));
      await dom.flush();
      expect(post).not.toHaveBeenCalled();

      await dom.click(buttonWithText(body, "自动创建视频专用 Key"));
      await dom.click(buttonWithText(body, "确认创建"));
      await dom.flush();

      expect(post).toHaveBeenCalledWith("/me/hualong/bind", { usage: "video" });
      expect(assign).toHaveBeenCalledWith("https://hualong.example/authorize");
      expect(dom.win.sessionStorage.getItem(HUALONG_RETURN_PATH_STORAGE_KEY)).toBe(
        "/?mode=video#composer",
      );
      expect(dom.win.sessionStorage.getItem(COMPOSER_AUTH_DRAFT_STORAGE_KEY)).toContain(
        "黄昏的海面",
      );
    } finally {
      assign.mockRestore();
      post.mockRestore();
      await mounted.unmount();
    }
  });

  test("没有候选时明确显示未设置，继续按钮禁用但保留创建入口", async () => {
    useHualongCredentialsStore.setState({
      status: "ready",
      sessionKey: currentSessionScope(),
      view: { credentials: [], defaults: { image: null, video: null, text: null } },
    });
    const mounted = await mountDrawer();
    const body = dom.win.document.body;
    try {
      expect(body.textContent).toContain("未设置视频 Key");
      expect(buttonWithText(body, "使用此 Key 并继续")?.hasAttribute("disabled")).toBe(true);
      expect(buttonWithText(body, "自动创建视频专用 Key")?.hasAttribute("disabled")).toBe(false);
    } finally {
      await mounted.unmount();
    }
  });
});

describe("顶栏 Key 状态", () => {
  test("未设置和已连接使用用户确认的文案", async () => {
    useHualongCredentialsStore.setState({
      status: "ready",
      sessionKey: currentSessionScope(),
      view: { credentials: [], defaults: { image: null, video: null, text: null } },
    });
    const mounted = await dom.mount(
      <MemoryRouter initialEntries={["/drama"]}>
        <KeyChip />
      </MemoryRouter>,
    );
    try {
      expect(mounted.container.textContent).toContain("视频");
      expect(mounted.container.textContent).toContain("未设置");
      expect(mounted.container.textContent).not.toContain("待确认");

      await dom.act(async () => {
        useHualongCredentialsStore.setState({
          status: "ready",
          sessionKey: currentSessionScope(),
          view: videoView(),
        });
      });

      expect(mounted.container.textContent).toContain("已连接");
    } finally {
      await mounted.unmount();
    }
  });
});
