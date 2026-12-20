import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";

import type { HualongCredentialsPanel as HualongCredentialsPanelType } from "@/components/setting/hualong-credentials-panel";
import { installDom, type DomEnv } from "@/tests/helpers/dom";
import { HUALONG_RETURN_PATH_STORAGE_KEY } from "@/utils/auth/hualong-return-path";
import { useModelsStore } from "@/store/models";
import service from "@/utils/requests/service";

let dom: DomEnv;
let HualongCredentialsPanel: typeof HualongCredentialsPanelType;

beforeAll(async () => {
  dom = await installDom();
  ({ HualongCredentialsPanel } = await import("@/components/setting/hualong-credentials-panel"));
});

afterAll(() => dom.restore());

describe("Key 与模型设置", () => {
  let post: ReturnType<typeof spyOn>;
  let checkCredentialValidity: ReturnType<typeof spyOn>;

  afterEach(() => {
    post?.mockRestore();
    checkCredentialValidity?.mockRestore();
    useModelsStore.setState({ invalidCredentials: {} });
    dom.win.sessionStorage.clear();
  });

  test("清楚显示默认 Key 的脱敏值、分组和用途", async () => {
    const mounted = await dom.mount(
      <HualongCredentialsPanel
        view={{
          credentials: [
            {
              id: "image-key",
              name: "主力图片",
              maskedKey: "sk-hualong••••1234",
              groupIds: ["25"],
              groupNames: ["专业生图"],
              usages: ["image", "video"],
              defaultFor: ["image"],
            },
          ],
          defaults: { image: "image-key", video: null, text: null },
        }}
      />,
    );

    expect(mounted.container.textContent).toContain("图片");
    expect(mounted.container.textContent).toContain("主力图片");
    expect(mounted.container.textContent).toContain("sk-hualong••••1234");
    expect(mounted.container.textContent).toContain("专业生图");
    expect(mounted.container.textContent).toContain("图片、视频");
    expect(mounted.container.textContent).toContain("文生视频与图生视频");
    expect(mounted.container.textContent).not.toContain("续接");
    expect(
      mounted.container.querySelector('[aria-label="选择图片默认 Key"] [data-slot="select-value"]')
        ?.textContent,
    ).toBe("主力图片 · sk-hualong••••1234");
    await mounted.unmount();
  });

  test("每种用途都能单独发起授权，link 请求带 usage", async () => {
    post = spyOn(service, "post").mockResolvedValue({
      authorize_url: "https://hualong.example/satellite/authorize?usage=text",
    } as never);
    const authorized: string[] = [];
    const mounted = await dom.mount(
      <HualongCredentialsPanel
        view={{ credentials: [], defaults: { image: null, video: null, text: null } }}
        onAuthorize={(url) => authorized.push(url)}
      />,
    );

    const addText = [...mounted.container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("添加文字 Key"),
    );
    await dom.click(addText);
    await dom.flush();

    expect(post).toHaveBeenCalledWith("/me/hualong/bind", { usage: "text" });
    expect(authorized).toEqual(["https://hualong.example/satellite/authorize?usage=text"]);
    expect(dom.win.sessionStorage.getItem(HUALONG_RETURN_PATH_STORAGE_KEY)).toBe("/");
    await mounted.unmount();
  });

  test("空状态允许稍后设置，三个用途仍各自保留入口", async () => {
    const mounted = await dom.mount(
      <HualongCredentialsPanel
        view={{ credentials: [], defaults: { image: null, video: null, text: null } }}
      />,
    );

    expect(mounted.container.textContent).toContain("稍后设置");
    expect(mounted.container.textContent).toContain("添加图片 Key");
    expect(mounted.container.textContent).toContain("添加视频 Key");
    expect(mounted.container.textContent).toContain("添加文字 Key");
    await mounted.unmount();
  });

  test("挂载后只静默校验当前用途默认 Key，不探测其他已保存 Key", async () => {
    checkCredentialValidity = spyOn(
      useModelsStore.getState(),
      "checkCredentialValidity",
    ).mockResolvedValue(true);
    const mounted = await dom.mount(
      <HualongCredentialsPanel
        view={{
          credentials: [
            {
              id: "multi-key",
              name: "多用途",
              maskedKey: "sk-hualong••••1111",
              groupIds: ["25"],
              groupNames: ["默认分组"],
              usages: ["video", "image"],
              defaultFor: [],
            },
            {
              id: "unused-key",
              name: "无用途",
              maskedKey: "sk-hualong••••2222",
              groupIds: [],
              groupNames: [],
              usages: [],
              defaultFor: [],
            },
            {
              id: "saved-only-key",
              name: "只保存未设默认",
              maskedKey: "sk-hualong••••3333",
              groupIds: [],
              groupNames: [],
              usages: ["image"],
              defaultFor: [],
            },
          ],
          defaults: { image: null, video: "multi-key", text: null },
        }}
      />,
    );
    await dom.flush();

    expect(checkCredentialValidity.mock.calls).toEqual([["video", "multi-key"]]);
    await mounted.unmount();
  });

  test("失效 Key 在选项中禁用并标记，当前默认值也明确提示失效", async () => {
    checkCredentialValidity = spyOn(
      useModelsStore.getState(),
      "checkCredentialValidity",
    ).mockResolvedValue(true);
    useModelsStore.setState({ invalidCredentials: { "deleted-key": true } });
    const mounted = await dom.mount(
      <HualongCredentialsPanel
        view={{
          credentials: [
            {
              id: "deleted-key",
              name: "已删视频",
              maskedKey: "sk-hualong••••1512",
              groupIds: [],
              groupNames: [],
              usages: ["video"],
              defaultFor: ["video"],
            },
            {
              id: "live-key",
              name: "新视频",
              maskedKey: "sk-hualong••••2710",
              groupIds: [],
              groupNames: [],
              usages: ["video"],
              defaultFor: [],
            },
          ],
          defaults: { image: null, video: "deleted-key", text: null },
        }}
      />,
    );
    await dom.flush();

    expect(mounted.container.textContent).toContain("当前默认 Key 已失效");
    await dom.click(mounted.container.querySelector('[aria-label="选择视频默认 Key"]'));
    await dom.flush();

    const deletedItem = [
      ...mounted.container.ownerDocument.body.querySelectorAll('[data-slot="select-item"]'),
    ].find((item) => item.textContent?.includes("已删视频"));
    expect(deletedItem).toBeDefined();
    expect(deletedItem?.textContent).toContain("已失效");
    expect(
      deletedItem?.hasAttribute("data-disabled") ||
        deletedItem?.getAttribute("aria-disabled") === "true",
    ).toBe(true);
    expect(
      mounted.container.querySelector('[data-slot="saved-credential-invalid"]')?.textContent,
    ).toBe("已失效");
    expect(mounted.container.querySelector('[aria-label="从画布移除 已删视频"]')).toBeDefined();
    await mounted.unmount();
  });

  test("保存默认 Key 前强制非静默校验，失败时不持久化", async () => {
    checkCredentialValidity = spyOn(
      useModelsStore.getState(),
      "checkCredentialValidity",
    ).mockImplementation(async (_usage, _credentialId, options) => options?.force !== true);
    let persisted = 0;
    const mounted = await dom.mount(
      <HualongCredentialsPanel
        view={{
          credentials: [
            {
              id: "current-key",
              name: "当前图片",
              maskedKey: "sk-hualong••••1512",
              groupIds: [],
              groupNames: [],
              usages: ["image"],
              defaultFor: ["image"],
            },
            {
              id: "deleted-key",
              name: "待切换图片",
              maskedKey: "sk-hualong••••1264",
              groupIds: [],
              groupNames: [],
              usages: ["image"],
              defaultFor: [],
            },
          ],
          defaults: { image: "current-key", video: null, text: null },
        }}
        onSetDefault={async () => {
          persisted += 1;
          return true;
        }}
      />,
    );
    await dom.flush();

    try {
      await dom.click(mounted.container.querySelector('[aria-label="选择图片默认 Key"]'));
      await dom.flush();
      const deletedItem = [
        ...mounted.container.ownerDocument.body.querySelectorAll('[data-slot="select-item"]'),
      ].find((item) => item.textContent?.includes("待切换图片"));
      expect(deletedItem).toBeDefined();

      await dom.act(async () => {
        deletedItem?.dispatchEvent(
          new dom.win.PointerEvent("pointerdown", { bubbles: true, buttons: 1 }),
        );
      });
      await dom.click(deletedItem);
      await dom.flush();

      expect(checkCredentialValidity).toHaveBeenCalledWith("image", "deleted-key", {
        silent: false,
        force: true,
      });
      expect(persisted).toBe(0);
    } finally {
      await mounted.unmount();
    }
  });
});
