import { describe, expect, test } from "bun:test";

import type { AuthConfig } from "@/api/auth";
import { createBillingStore, useBillingStore } from "@/store/billing";
import { getErrorAction } from "@/utils/requests/error-actions";

const CONFIG: AuthConfig = {
  register_enabled: true,
  hualong_auth_enabled: true,
  email_verify_required: true,
  hualong_billing_enabled: true,
  hualong_site_url: "https://hualong.example",
};

describe("华龙计费 store", () => {
  test("配置与 /me 绑定状态共同决定计费模式，已绑定时刷新华龙余额", async () => {
    let balanceCalls = 0;
    const store = createBillingStore({
      getAuthConfig: async () => CONFIG,
      getHualongBalance: async () => {
        balanceCalls += 1;
        return { balance: 12.34 };
      },
    });

    await store.getState().refreshConfig();
    expect(store.getState()).toMatchObject({
      configStatus: "ready",
      hualongBillingEnabled: true,
      hualongAuthEnabled: true,
      hualongSiteUrl: "https://hualong.example",
      hualongBound: false,
      balance: null,
    });

    store.getState().setHualongBound(true);
    await store.getState().refreshBalance();
    expect(store.getState()).toMatchObject({
      hualongBound: true,
      balance: 12.34,
      balanceStatus: "ready",
    });
    expect(balanceCalls).toBe(1);
  });

  test("未绑定或未开启华龙计费时不请求画布账号之外的华龙余额", async () => {
    let calls = 0;
    const store = createBillingStore({
      getAuthConfig: async () => ({ ...CONFIG, hualong_billing_enabled: false }),
      getHualongBalance: async () => {
        calls += 1;
        return { balance: 1 };
      },
    });

    store.getState().setHualongBound(true);
    await store.getState().refreshConfig();
    await store.getState().refreshBalance();
    expect(calls).toBe(0);
    expect(store.getState().balance).toBeNull();
  });

  test("余额接口的错误保留为页面内状态，密钥失效与未绑定可分开展示", async () => {
    const store = createBillingStore({
      getAuthConfig: async () => CONFIG,
      getHualongBalance: async () => {
        throw new Error("华龙密钥已失效，请重新用华龙账号登录");
      },
    });

    await store.getState().refreshConfig();
    store.getState().setHualongBound(true);
    await store.getState().refreshBalance();
    expect(store.getState()).toMatchObject({
      balanceStatus: "error",
      balanceErrorKind: "revoked",
      balanceError: "华龙密钥已失效，请重新用华龙账号登录",
    });
  });

  test("华龙密钥失效时引导管理 Key，并兼容没有稳定业务码的旧响应", () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const assignments: string[] = [];
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: {
          assign: (url: string) => assignments.push(url),
        },
      },
    });
    useBillingStore.setState({ hualongBillingEnabled: true });

    try {
      const action = getErrorAction(53011, "华龙密钥已失效，请重新用华龙账号登录");
      const legacyAction = getErrorAction("HTTP_401", "华龙密钥已失效，请重新用华龙账号登录");

      expect(action?.label).toBe("管理 Key");
      expect(legacyAction?.label).toBe("管理 Key");
      action?.onClick();
      expect(assignments).toEqual(["/profile?tab=keys"]);
    } finally {
      useBillingStore.setState({ hualongBillingEnabled: false });
      if (originalWindow) {
        Object.defineProperty(globalThis, "window", originalWindow);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
    }
  });

  test("未绑定华龙账号时仍引导重新登录", () => {
    useBillingStore.setState({ hualongBillingEnabled: true });
    expect(getErrorAction("HTTP_401", "尚未绑定华龙账号")?.label).toBe("重新用华龙账号登录");
    useBillingStore.setState({ hualongBillingEnabled: false });
  });
});
