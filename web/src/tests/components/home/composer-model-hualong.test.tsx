import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import type { ModelMenu as ModelMenuType } from "@/components/home/composer-model";
import type { useBillingStore as UseBillingStoreType } from "@/store/billing";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

let dom: DomEnv;
let ModelMenu: typeof ModelMenuType;
let useBillingStore: typeof UseBillingStoreType;

beforeAll(async () => {
  dom = await installDom();
  ({ ModelMenu } = await import("@/components/home/composer-model"));
  ({ useBillingStore } = await import("@/store/billing"));
});

afterAll(() => dom.restore());

afterEach(() => {
  useBillingStore.setState({ hualongBillingEnabled: false });
  dom.win.document.body.replaceChildren();
});

describe("Hualong 模式输入卡片模型菜单", () => {
  test("外部计费图片模型不显示虚构的 0 积分", async () => {
    useBillingStore.setState({ hualongBillingEnabled: true });
    const model = {
      key: "gpt-image-external",
      kind: "image",
      label: "外部计费图片",
      pricing: { billing: "per_call", unit: 0, external_billing: true },
      capabilities: {
        refs: {
          image: { on: false, max: 0, max_mb: 0 },
          video: { on: false, max: 0, max_mb: 0 },
          audio: { on: false, max: 0, max_mb: 0 },
        },
        prompt: { max_length: 4000 },
      },
    } as const;
    const mounted = await dom.mount(
      <ModelMenu models={[model]} status="ready" value={model} onChange={() => {}} />,
    );

    const trigger = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="选择模型，当前 外部计费图片"]',
    );
    await dom.click(trigger);
    await dom.flush();

    expect(dom.win.document.body.textContent).toContain("外部计费图片");
    expect(dom.win.document.body.textContent).not.toContain("0 积分");
    await mounted.unmount();
  });
});
