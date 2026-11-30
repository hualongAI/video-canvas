import { afterEach, describe, expect, spyOn, test } from "bun:test";
import instance from "@/utils/requests/request";
import * as token from "@/utils/storage/token";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

describe("长计算心跳后的最终响应", () => {
  test("已发出HTTP200心跳时仍保留服务错误状态，用于同键重试判断", async () => {
    spies.push(spyOn(token, "getToken").mockReturnValue(null));
    spies.push(spyOn(console, "error").mockImplementation(() => undefined));
    await expect(
      instance.request({
        url: "/local-runtime/tasks",
        silent: true,
        adapter: async (config) => ({
          data: { code: 30006, msg: "计算服务暂不可用", http_status: 503 },
          status: 200,
          statusText: "OK",
          headers: {},
          config,
        }),
      }),
    ).rejects.toMatchObject({ code: 30006, status: 503 });
  });

  test("普通业务响应和非法扩展状态不改变真实HTTP状态", async () => {
    spies.push(spyOn(token, "getToken").mockReturnValue(null));
    spies.push(spyOn(console, "error").mockImplementation(() => undefined));
    for (const [url, hint] of [
      ["/models", 503],
      ["/local-runtime/tasks", 399],
      ["/local-runtime/tasks", 600],
    ] as const) {
      await expect(
        instance.request({
          url,
          silent: true,
          adapter: async (config) => ({
            data: { code: 10001, msg: "参数错误", http_status: hint },
            status: 200,
            statusText: "OK",
            headers: {},
            config,
          }),
        }),
      ).rejects.toMatchObject({ code: 10001, status: 200 });
    }
  });

  test("合法空白心跳加JSON成功响应由Axios解析，调用方只收到业务数据", async () => {
    spies.push(spyOn(token, "getToken").mockReturnValue(null));
    const result = await instance.request({
      url: "/local-runtime/agent/execute",
      adapter: async (config) => ({
        data: " \n \n" + JSON.stringify({ code: 0, msg: "success", data: { result: "完成" } }),
        status: 200,
        statusText: "OK",
        headers: { "content-type": "application/json" },
        config,
      }),
    });
    expect(result).toEqual({ result: "完成" });
  });
});
