import { describe, expect, test } from "bun:test";

import {
  clearRequestLog,
  getRequestLog,
  recordRequest,
  redactRequestBody,
  redactResponseBody,
  shouldLogRequest,
} from "@/utils/requests/request-log";

describe("shouldLogRequest", () => {
  test("只记录后台接口", () => {
    expect(shouldLogRequest("/admin/ai/models")).toBe(true);
    expect(shouldLogRequest("/canvases/1")).toBe(false);
    expect(shouldLogRequest(undefined)).toBe(false);
  });
});

describe("redactRequestBody：支付渠道配置里的密钥", () => {
  const body = {
    version: 3,
    config: { pid: "1001", gateway: "https://pay.example.com" },
    secrets: { key: "MERCHANT-KEY-123", api_v3_key: "APIV3-KEY-456" },
    order_timeout_minutes: 15,
  };

  test("secrets 整段隐藏，非敏感字段照常记录，方便排查是哪个渠道改了什么", () => {
    for (const input of [body, JSON.stringify(body)]) {
      const logged = redactRequestBody("/admin/payment/channels/epay", input) as Record<
        string,
        unknown
      >;
      expect(logged.secrets).toBe("（已隐藏）");
      expect(logged).toMatchObject({
        version: 3,
        config: { pid: "1001" },
        order_timeout_minutes: 15,
      });
      expect(JSON.stringify(logged)).not.toContain("MERCHANT-KEY-123");
      expect(JSON.stringify(logged)).not.toContain("APIV3-KEY-456");
    }
  });

  test("没有 secrets 字段的请求（只改超时时间）不受影响", () => {
    const logged = redactRequestBody("/admin/payment/channels/epay", { version: 1, config: {} });
    expect(logged).toEqual({ version: 1, config: {} });
  });
});

describe("redactRequestBody", () => {
  test("设置 Key 的请求体不落日志", () => {
    expect(redactRequestBody("/admin/ai/channels/a/secret", '{"value":"sk-123"}')).toBe(
      "（Key 已隐藏）",
    );
  });

  test("存储配置的请求体里 secret_key 被隐藏，其他字段照常记录", () => {
    const body = JSON.stringify({
      name: "OSS",
      bucket: "vc",
      access_key_id: "ak",
      secret_key: "sk-123",
    });
    for (const input of [body, JSON.parse(body)]) {
      const logged = redactRequestBody("/admin/storages", input) as Record<string, unknown>;
      expect(logged.secret_key).toBe("（已隐藏）");
      expect(logged).toMatchObject({ name: "OSS", bucket: "vc", access_key_id: "ak" });
    }
    expect(JSON.stringify(redactRequestBody("/admin/storages/test", body))).not.toContain("sk-123");
  });

  test("文件上传只记文件名", () => {
    const form = new FormData();
    form.append("file", new File(["x"], "kling.js"));
    expect(redactRequestBody("/admin/ai/plugins", form)).toBe("（文件上传：kling.js）");
  });

  test("JSON 字符串解析回对象，空体返回 undefined", () => {
    expect(redactRequestBody("/admin/ai/models/a", '{"key":"a"}')).toEqual({ key: "a" });
    expect(redactRequestBody("/admin/ai/models/a", undefined)).toBeUndefined();
  });

  test("目录同步请求里的确认 token 被隐藏，其余字段保留", () => {
    const logged = redactRequestBody("/admin/ai/models/catalog-sync/apply", {
      token: "confirm-token-123",
      confirm: true,
    }) as Record<string, unknown>;
    expect(logged).toEqual({ token: "（已隐藏）", confirm: true });
    expect(JSON.stringify(logged)).not.toContain("confirm-token-123");
  });
});

describe("redactResponseBody：目录同步响应里的 token", () => {
  test("递归隐藏 token，摘要和模型列表照常保留", () => {
    const raw = {
      token: "preview-token-456",
      channel: "main",
      summary: { create: 1, update: 0, unchanged: 2, skipped: 0 },
      models: [{ key: "m1", action: "create" }],
    };
    const logged = redactResponseBody(raw) as Record<string, unknown>;
    expect(logged.token).toBe("（已隐藏）");
    expect(logged.channel).toBe("main");
    expect(logged.summary).toEqual(raw.summary);
    expect(logged.models).toEqual(raw.models);
    expect(JSON.stringify(logged)).not.toContain("preview-token-456");
  });
});

describe("recordRequest", () => {
  test("新的在前，可以清空", () => {
    clearRequestLog();
    const base = { time: 0, duration: 1, method: "GET", status: 200, ok: true };
    recordRequest({ ...base, url: "/admin/ai/a" });
    recordRequest({ ...base, url: "/admin/ai/b" });
    expect(getRequestLog().map((entry) => entry.url)).toEqual(["/admin/ai/b", "/admin/ai/a"]);
    clearRequestLog();
    expect(getRequestLog()).toEqual([]);
  });

  test("写入日志前也会隐藏响应里的 token", () => {
    clearRequestLog();
    recordRequest({
      time: 0,
      duration: 1,
      method: "POST",
      url: "/admin/ai/models/catalog-sync/preview",
      status: 200,
      ok: true,
      response: { code: 0, data: { token: "preview-token-789", channel: "main" } },
    });
    expect(JSON.stringify(getRequestLog())).not.toContain("preview-token-789");
    expect(JSON.stringify(getRequestLog())).toContain('"channel":"main"');
    clearRequestLog();
  });
});
