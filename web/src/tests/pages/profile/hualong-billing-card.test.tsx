import { describe, expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";

import { HualongBillingCard } from "@/pages/profile/hualong-billing-card";
import service from "@/utils/requests/service";

describe("个人中心华龙计费卡", () => {
  test("画布密码用户能看到绑定按钮，POST /me/hualong/bind 返回授权地址", async () => {
    const post = spyOn(service, "post").mockResolvedValue({
      authorize_url: "https://hualong.example/authorize?state=x",
    });
    const { bindHualong } = await import("@/api/me");
    const result = await bindHualong();
    const html = renderToStaticMarkup(
      <HualongBillingCard
        state={{
          enabled: true,
          bound: false,
          siteUrl: "https://hualong.example",
          balance: null,
          balanceStatus: "idle",
          error: null,
        }}
      />,
    );

    expect(html).toContain("由华龙账户计费");
    expect(html).toContain("绑定华龙账号");
    expect(post).toHaveBeenCalledWith("/me/hualong/bind", { usage: "video" });
    expect(result.authorize_url).toBe("https://hualong.example/authorize?state=x");
    post.mockRestore();
  });

  test("已绑定的计费卡进入统一 Key 配置页，避免默认更换视频用途", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <HualongBillingCard
          state={{
            enabled: true,
            bound: true,
            siteUrl: "https://hualong.example",
            balance: 12.5,
            balanceStatus: "ready",
            error: null,
          }}
        />
      </MemoryRouter>,
    );

    expect(html).toContain("管理 Key");
    expect(html).toContain('href="/profile?tab=keys"');
    expect(html).not.toContain("更换 Key");
  });

  test("余额读取遇到失效 Key 时保留 Key 管理入口，不再建议退出登录", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <HualongBillingCard
          state={{
            enabled: true,
            bound: true,
            siteUrl: "https://hualong.example",
            balance: null,
            balanceStatus: "error",
            error: "华龙密钥已失效，请重新用华龙账号登录",
          }}
        />
      </MemoryRouter>,
    );

    expect(html).toContain('href="/profile?tab=keys"');
    expect(html).toContain("管理 Key");
    expect(html).not.toContain(">重新用华龙账号登录</button>");
  });

  test("未绑定华龙账号的错误仍保留重新登录动作", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <HualongBillingCard
          state={{
            enabled: true,
            bound: true,
            siteUrl: "https://hualong.example",
            balance: null,
            balanceStatus: "error",
            error: "当前画布账号尚未绑定华龙账号",
          }}
        />
      </MemoryRouter>,
    );

    expect(html).toContain(">重新用华龙账号登录</button>");
  });
});
