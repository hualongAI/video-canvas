import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import { canvasSharing, dramaSharing } from "@/api/drama/share";
import { PendingDeliveries } from "@/pages/home/canvas-list/pending-deliveries";
import service from "@/utils/requests/service";
import type { DialogHost as DialogHostType } from "@/components/dialog-host";
import type { DramaShareDialog as DramaShareDialogType } from "@/pages/drama/share-dialog";
import type { openDialog as OpenDialogType } from "@/store/dialog";
import type { MemoryRouter as MemoryRouterType } from "react-router";

import { holdExitAnimations, installDom, type DomEnv } from "@/tests/helpers/dom";

/** 短剧共享弹窗：从 openDialog 打开，关闭时播完退出动画再移除，外观是清透弹层 */

let dom: DomEnv;
let DramaShareDialog: typeof DramaShareDialogType;
let DialogHost: typeof DialogHostType;
let openDialog: typeof OpenDialogType;
let MemoryRouter: typeof MemoryRouterType;
beforeAll(async () => {
  dom = await installDom();
  DramaShareDialog = (await import("@/pages/drama/share-dialog")).DramaShareDialog;
  DialogHost = (await import("@/components/dialog-host")).DialogHost;
  openDialog = (await import("@/store/dialog")).openDialog;
  MemoryRouter = (await import("react-router")).MemoryRouter;
}, 60_000);
afterAll(() => dom?.restore());

describe("本地模式共享与交付", () => {
  test("交付收据入口不再展示，也不读取或核对旧收据", async () => {
    const tokenFor = (user_id: number) => `test.${btoa(JSON.stringify({ user_id }))}.test`;
    const storageKey = JSON.stringify([
      "canvas-delivery",
      "42",
      "c1",
      2,
      "transfer",
      "viewer@example.test",
    ]);
    const get = spyOn(service, "get").mockResolvedValue({ status: "complete" });
    const post = spyOn(service, "post").mockResolvedValue(undefined);
    try {
      sessionStorage.setItem(storageKey, "request-key");
      localStorage.setItem("video_design_token", tokenFor(1));
      const other = await dom.mount(<PendingDeliveries onComplete={() => {}} />);
      expect(other.container.textContent).toBe("");
      await other.unmount();
      expect(get).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(storageKey)).toBe("request-key");
    } finally {
      get.mockRestore();
      post.mockRestore();
      localStorage.removeItem("video_design_token");
      sessionStorage.removeItem(storageKey);
    }
  });

  test("共享弹窗明确说明本地模式不支持，且不加载成员", async () => {
    const members = spyOn(dramaSharing, "members").mockResolvedValue([]);
    const release = holdExitAnimations(dom);
    try {
      const m = await dom.mount(
        <MemoryRouter>
          <DialogHost />
        </MemoryRouter>,
      );
      await dom.act(async () => {
        openDialog(DramaShareDialog, { id: "d1", title: "剧", transferred: () => {} });
      });
      await dom.flush();
      const body = dom.win.document.body;
      const popup = () => body.querySelector('[data-slot="dialog-content"]');
      expect(popup()?.className).toContain("backdrop-blur-2xl");
      expect(popup()?.textContent).toContain("本地存储模式不支持共享或交付");
      expect(popup()?.textContent).toContain("不会上传");
      expect(members).not.toHaveBeenCalled();
      expect(body.querySelector("input[type=email]")).toBeNull();
      await m.unmount();
    } finally {
      release();
      members.mockRestore();
    }
  });
});

test("画布共享入口同样不发送任何共享或交付请求", async () => {
  const members = spyOn(canvasSharing, "members").mockResolvedValue([]);
  const submit = spyOn(canvasSharing, "submit").mockResolvedValue(undefined);
  let transferred = false;
  const mounted = await dom.mount(
    <MemoryRouter>
      <DialogHost />
    </MemoryRouter>,
  );
  try {
    await dom.act(async () => {
      openDialog(DramaShareDialog, {
        id: "c1",
        title: "画布",
        revision: 7,
        transferred: () => {
          transferred = true;
        },
      });
    });
    await dom.flush();
    const body = dom.win.document.body;
    expect(submit).not.toHaveBeenCalled();
    expect(body.textContent).toContain("本地存储模式不支持共享或交付");
    expect(body.querySelector("input[type=email]")).toBeNull();
    expect(transferred).toBe(false);
  } finally {
    await mounted.unmount();
    members.mockRestore();
    submit.mockRestore();
  }
});
