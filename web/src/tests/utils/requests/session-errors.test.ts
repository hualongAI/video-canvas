import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { AxiosError } from "axios";
import type { AxiosAdapter, AxiosResponse } from "axios";
import { toast } from "sonner";

import instance from "@/utils/requests/request";
import { getRole, getToken, setToken } from "@/utils/storage/token";

const sessionToken = "canvas-session-fixture";
const transports = ["http-error", "business-response", "heartbeat"] as const;
type Transport = (typeof transports)[number];
const values = new Map<string, string>();
const storage = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => void values.set(key, value),
  removeItem: (key: string) => void values.delete(key),
};
const spies: Array<{ mockRestore: () => void }> = [];
let originalStorage: PropertyDescriptor | undefined;
let originalWindow: PropertyDescriptor | undefined;
const redirects: string[] = [];

beforeEach(() => {
  originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { pathname: "/", assign: (url: string) => redirects.push(url) } },
  });
  values.clear();
  redirects.length = 0;
  setToken(sessionToken, Math.floor(Date.now() / 1000) + 3600, "admin");
  spies.push(spyOn(console, "error").mockImplementation(() => undefined));
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

const errorAdapter =
  (transport: Transport, code: number, msg: string, status = 401): AxiosAdapter =>
  async (config) => {
    const response: AxiosResponse = {
      data: { code, msg, ...(transport === "heartbeat" ? { http_status: status } : {}) },
      status: transport === "heartbeat" ? 200 : status,
      statusText: transport === "heartbeat" ? "OK" : "Unauthorized",
      headers: {},
      config,
    };
    if (transport === "http-error") {
      throw new AxiosError(
        "Request failed",
        AxiosError.ERR_BAD_REQUEST,
        config,
        undefined,
        response,
      );
    }
    return response;
  };

const requestUrl = (transport: Transport) =>
  transport === "heartbeat" ? "/local-runtime/tasks" : "/models";

describe("外部 Key 鉴权与画布登录态隔离", () => {
  for (const code of [53011, 10003]) {
    test(`旧会话的晚到错误 ${code} 不会给新登录弹窗或清理新令牌`, async () => {
      const errors = spyOn(toast, "error").mockReturnValue("session-error-fixture");
      spies.push(errors);
      await expect(
        instance.get("/models", {
          adapter: async (config) => {
            setToken("new-canvas-session-fixture", Math.floor(Date.now() / 1000) + 3600, "admin");
            return errorAdapter("http-error", code, "旧会话请求失败")(config);
          },
        }),
      ).rejects.toMatchObject({ code });
      expect(getToken()).toBe("new-canvas-session-fixture");
      expect(errors).not.toHaveBeenCalled();
    });
  }

  for (const transport of transports) {
    test(`${transport}：视频 Key 失效后保留登录态，后续积分请求仍已登录`, async () => {
      const errors = spyOn(toast, "error").mockReturnValue("session-error-fixture");
      spies.push(errors);
      const failedKey = errorAdapter(transport, 53011, "华龙密钥已失效，请重新用华龙账号登录");
      await Promise.allSettled(
        ["image", "video", "text"].map((kind) =>
          instance.get(requestUrl(transport), {
            params: { kind },
            adapter: async (config) => {
              if (kind === "video") return failedKey(config);
              return {
                data: { code: 0, msg: "ok", data: [] },
                status: 200,
                statusText: "OK",
                headers: {},
                config,
              };
            },
          }),
        ),
      );

      expect(getToken()).toBe(sessionToken);
      expect(getRole()).toBe("admin");
      const credits = await instance.get("/credits", {
        adapter: async (config) => {
          expect(config.headers.get("Authorization")).toBe(`Bearer ${sessionToken}`);
          return {
            data: { code: 0, msg: "ok", data: { balance: 42 } },
            status: 200,
            statusText: "OK",
            headers: {},
            config,
          };
        },
      });
      expect(credits).toEqual({ balance: 42 });
      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls[0]?.[1]).toMatchObject({ id: "api:53011" });
    });

    test(`${transport}：静默余额请求的失效 Key 也不能清除登录态`, async () => {
      const errors = spyOn(toast, "error").mockReturnValue("session-error-fixture");
      spies.push(errors);
      await expect(
        instance.get(transport === "heartbeat" ? "/local-runtime/tasks" : "/me/hualong/balance", {
          silent: true,
          adapter: errorAdapter(transport, 53011, "华龙密钥已失效"),
        }),
      ).rejects.toMatchObject({ code: 53011, status: 401 });
      expect(getToken()).toBe(sessionToken);
      expect(errors).not.toHaveBeenCalled();
    });

    for (const code of [10003, 10006]) {
      test(`${transport}：真正的会话错误 ${code} 仍清除登录态与角色`, async () => {
        await expect(
          instance.get(requestUrl(transport), {
            silent: true,
            adapter: errorAdapter(transport, code, "登录已过期"),
          }),
        ).rejects.toMatchObject({ code, status: 401 });
        expect(getToken()).toBeNull();
        expect(getRole()).toBeNull();
        expect(values.has("video_design_token_expire_at")).toBe(false);
        expect(redirects).toEqual(["/login"]);
      });
    }

    test(`${transport}：画布账号停用仍清理会话并回到登录页`, async () => {
      await expect(
        instance.get(requestUrl(transport), {
          silent: true,
          adapter: errorAdapter(transport, 53004, "账号已被停用", 403),
        }),
      ).rejects.toMatchObject({ code: 53004, status: 403 });
      expect(getToken()).toBeNull();
      expect(redirects).toEqual(["/login"]);
    });
  }

  for (const [code, url] of [
    [20003, "/auth/login"],
    [40014, "/ws/ticket"],
  ] as const) {
    test(`业务错误 ${code} 不会撤销现有画布会话`, async () => {
      await expect(
        instance.get(url, {
          silent: true,
          adapter: errorAdapter("http-error", code, "业务鉴权失败"),
        }),
      ).rejects.toMatchObject({ code, status: 401 });
      expect(getToken()).toBe(sessionToken);
      expect(redirects).toEqual([]);
    });
  }

  test("Key 失效后收到真正的会话失效响应才清理会话", async () => {
    await expect(
      instance.get("/models", {
        silent: true,
        adapter: errorAdapter("http-error", 53011, "华龙密钥已失效"),
      }),
    ).rejects.toMatchObject({ code: 53011 });
    expect(getToken()).toBe(sessionToken);
    await expect(
      instance.get("/me", {
        silent: true,
        adapter: async (config) => {
          expect(config.headers.get("Authorization")).toBe(`Bearer ${sessionToken}`);
          return errorAdapter("http-error", 10003, "未登录或登录已过期")(config);
        },
      }),
    ).rejects.toMatchObject({ code: 10003 });
    expect(getToken()).toBeNull();
  });

  test("连续收到会话失效响应只跳转一次，并静默后续未登录请求", async () => {
    const errors = spyOn(toast, "error").mockReturnValue("session-error-fixture");
    spies.push(errors);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        instance.get("/me", {
          adapter: errorAdapter("http-error", 10003, "未登录或登录已过期"),
        }),
      ).rejects.toMatchObject({ code: 10003 });
    }

    expect(redirects).toEqual(["/login"]);
    expect(errors).not.toHaveBeenCalled();
  });

  test("登录接口自身的账号停用错误不会触发页面跳转", async () => {
    await expect(
      instance.post(
        "/auth/login",
        {},
        {
          silent: true,
          adapter: errorAdapter("http-error", 53004, "账号已被停用", 403),
        },
      ),
    ).rejects.toMatchObject({ code: 53004 });
    expect(redirects).toEqual([]);
  });

  test("无法识别业务码的原生 HTTP 401 保留原有会话清理行为", async () => {
    await expect(
      instance.get("/me", {
        silent: true,
        adapter: async (config) => {
          const response: AxiosResponse = {
            data: "Unauthorized",
            status: 401,
            statusText: "Unauthorized",
            headers: {},
            config,
          };
          throw new AxiosError(
            "Request failed",
            AxiosError.ERR_BAD_REQUEST,
            config,
            undefined,
            response,
          );
        },
      }),
    ).rejects.toMatchObject({ code: "HTTP_401", status: 401 });
    expect(getToken()).toBeNull();
  });
});
