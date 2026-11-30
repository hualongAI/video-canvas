import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";

import type { HualongCredentialsPanel as HualongCredentialsPanelType } from "@/components/setting/hualong-credentials-panel";
import { installDom, type DomEnv } from "@/tests/helpers/dom";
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

  afterEach(() => {
    post?.mockRestore();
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
    await mounted.unmount();
  });

  test("空状态允许稍后配置，三个用途仍各自保留入口", async () => {
    const mounted = await dom.mount(
      <HualongCredentialsPanel
        view={{ credentials: [], defaults: { image: null, video: null, text: null } }}
      />,
    );

    expect(mounted.container.textContent).toContain("稍后配置");
    expect(mounted.container.textContent).toContain("添加图片 Key");
    expect(mounted.container.textContent).toContain("添加视频 Key");
    expect(mounted.container.textContent).toContain("添加文字 Key");
    await mounted.unmount();
  });
});
