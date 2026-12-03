import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { MemoryRouter } from "react-router";

import { HualongErrorAction } from "@/components/billing/hualong-error-action";
import { useBillingStore } from "@/store/billing";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

let dom: DomEnv;

beforeAll(async () => {
  dom = await installDom();
});

afterAll(() => {
  dom.restore();
});

const renderAction = async (message: string) => {
  await dom.act(async () => useBillingStore.setState({ hualongBillingEnabled: true }));
  const mounted = await dom.mount(
    <MemoryRouter>
      <HualongErrorAction message={message} />
    </MemoryRouter>,
  );
  const html = mounted.container.innerHTML;
  await mounted.unmount();
  return html;
};

afterEach(() => {
  useBillingStore.setState({ hualongBillingEnabled: false });
});

describe("华龙计费错误动作", () => {
  test("业务 Key 失效时进入 Key 管理，不退出当前画布会话", async () => {
    const html = await renderAction("华龙密钥已失效，请重新用华龙账号登录");

    expect(html).toContain('href="/profile?tab=keys"');
    expect(html).toContain("管理 Key");
    expect(html).not.toContain("重新用华龙账号登录");
  });

  test("尚未绑定华龙账号时仍保留重新登录动作", async () => {
    const html = await renderAction("尚未绑定华龙账号");

    expect(html).toContain("重新用华龙账号登录");
    expect(html).not.toContain('href="/profile?tab=keys"');
  });
});
