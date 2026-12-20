import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";

import type { HualongCredential } from "@/api/credentials/type";
import { Composer } from "@/components/home/composer";
import { GenerationCredentialBadgeView } from "@/components/credentials/generation-credential-badge";
import { composerPlaceholder } from "@/constants/creation";
import { useBillingStore } from "@/store/billing";
import { useComposerStore } from "@/store/composer";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

/**
 * 模式切换与未配置 Key 的去配置入口。
 * @param element 要渲染的节点
 * @returns 静态 HTML
 */
const render = (element: ReactElement) =>
  renderToStaticMarkup(<MemoryRouter>{element}</MemoryRouter>);

const credential: HualongCredential = {
  id: "cred-1",
  name: "主力图片",
  maskedKey: "sk-hualong••••1234",
  groupIds: ["25"],
  groupNames: ["专业生图"],
  usages: ["image"],
  defaultFor: ["image"],
};

let dom: DomEnv;

beforeAll(async () => {
  dom = await installDom();
});

afterAll(() => dom.restore());

describe("首页输入卡片的模式切换", () => {
  test("占位文案随模式给出不同引导", () => {
    expect(composerPlaceholder("image")).toBe("描述你想生成的画面，也可以上传、粘贴参考图");
    expect(composerPlaceholder("video")).toBe(
      "描述你想生成的镜头、动作和氛围，也可以上传参考图或首帧",
    );
    expect(composerPlaceholder("audio")).toBe("描述你想要的声音、配音或配乐");
  });

  test("模式只保留图片和视频两段，说明放进提示", () => {
    const html = render(<Composer />);

    expect(html).toContain('aria-label="创作模式"');
    expect(html).toContain("图片");
    expect(html).toContain("视频");
    // 音频不再是主模式（参考音频作为槽位出现在视频下），任何环境都不再渲染音频模式按钮
    expect(html).not.toContain("音频生成");
    expect(html).toContain('title="直接出图，适合角色设定、场景、海报"');
    expect(html).toContain("描述你想生成的画面，也可以上传、粘贴参考图");
  });

  test("华龙计费下不展示音频模式", async () => {
    const previous = useBillingStore.getState().hualongBillingEnabled;
    useBillingStore.setState({ hualongBillingEnabled: true });
    const mounted = await dom.mount(
      <MemoryRouter>
        <Composer />
      </MemoryRouter>,
    );
    try {
      expect(mounted.container.textContent).toContain("图片");
      expect(mounted.container.textContent).toContain("视频");
      // 音频不再是独立模式；参考槽位里仍可能出现「参考音频」字样，所以按模式按钮断言
      expect(mounted.container.querySelector('button[aria-label="音频生成"]')).toBeNull();
      expect(mounted.container.querySelector('button[aria-label="图片生成"]')).not.toBeNull();
    } finally {
      await mounted.unmount();
      useBillingStore.setState({ hualongBillingEnabled: previous });
    }
  });

  test("华龙计费下记住的音频模式回到图片", async () => {
    const previousBilling = useBillingStore.getState().hualongBillingEnabled;
    const previousMode = useComposerStore.getState().mode;
    useBillingStore.setState({ hualongBillingEnabled: true });
    useComposerStore.setState({ mode: "audio" });
    const mounted = await dom.mount(
      <MemoryRouter>
        <Composer />
      </MemoryRouter>,
    );
    try {
      expect(mounted.container.querySelector('button[aria-label="音频生成"]')).toBeNull();
      expect(
        mounted.container
          .querySelector('button[aria-label="图片生成"]')
          ?.getAttribute("aria-selected"),
      ).toBe("true");
      expect(mounted.container.textContent).toContain("描述你想生成的画面，也可以上传、粘贴参考图");
    } finally {
      await mounted.unmount();
      useBillingStore.setState({ hualongBillingEnabled: previousBilling });
      useComposerStore.setState({ mode: previousMode });
    }
  });

  test("点击视频后占位文案跟着变", async () => {
    const previous = useComposerStore.getState().mode;
    const mounted = await dom.mount(
      <MemoryRouter>
        <Composer />
      </MemoryRouter>,
    );
    try {
      await dom.click(mounted.container.querySelector('button[aria-label="视频生成"]'));
      expect(mounted.container.textContent).toContain(
        "描述你想生成的镜头、动作和氛围，也可以上传参考图或首帧",
      );
    } finally {
      await mounted.unmount();
      useComposerStore.setState({ mode: previous });
    }
  });
});

describe("未配置 Key 的去配置入口", () => {
  test("有 onConfigure 时渲染按钮并触发回调", async () => {
    const onConfigure = mock(() => {});
    const mounted = await dom.mount(
      <GenerationCredentialBadgeView usage="video" credential={null} onConfigure={onConfigure} />,
    );
    const button = mounted.container.querySelector("button");

    expect(button).not.toBeNull();
    expect(button?.textContent).toContain("未设置视频 Key · 去设置");
    await dom.click(button);
    expect(onConfigure).toHaveBeenCalledTimes(1);
    await mounted.unmount();
  });

  test("有凭据时保持原展示，不变成按钮", () => {
    const html = renderToStaticMarkup(
      <GenerationCredentialBadgeView
        usage="image"
        credential={credential}
        onConfigure={() => {}}
      />,
    );

    expect(html).toContain("图片 Key");
    expect(html).toContain("主力图片");
    expect(html).not.toContain("<button");
  });

  test("正在读取凭据时不显示去配置", () => {
    const html = renderToStaticMarkup(
      <GenerationCredentialBadgeView
        usage="image"
        credential={null}
        loading
        onConfigure={() => {}}
      />,
    );

    expect(html).toContain("读取图片 Key…");
    expect(html).not.toContain("<button");
  });
});
