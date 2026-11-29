import { describe, expect, test } from "bun:test";

import { exchangeHualongCallback } from "@/pages/login/hualong-callback";

describe("华龙回调", () => {
  test("已登录账号完成绑定时保留当前 token，并重拉 /me", async () => {
    let saved = 0;
    let refreshed = 0;
    const result = await exchangeHualongCallback(
      { code: "one-time", state: "state-1" },
      {
        hasSession: () => true,
        exchange: async () => ({
          token: "unexpected-new-token",
          expire_at: 1,
          role: "user",
        }),
        saveSession: () => {
          saved += 1;
        },
        refreshMe: async () => {
          refreshed += 1;
        },
      },
    );

    expect(result.linkMode).toBe(true);
    expect(saved).toBe(0);
    expect(refreshed).toBe(1);
  });

  test("没有现成会话时写入登录响应", async () => {
    let savedToken = "";
    const result = await exchangeHualongCallback(
      { code: "one-time", state: "state-1" },
      {
        hasSession: () => false,
        exchange: async () => ({
          token: "fresh-token",
          expire_at: 2,
          role: "admin",
        }),
        saveSession: (response) => {
          savedToken = response.token;
        },
        refreshMe: async () => {},
      },
    );

    expect(result.linkMode).toBe(false);
    expect(savedToken).toBe("fresh-token");
  });
});
