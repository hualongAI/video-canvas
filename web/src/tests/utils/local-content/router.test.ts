import { describe, expect, test } from "bun:test";
import { createLocalContentRouter, isLocalContentPath } from "@/utils/local-content/router-core";
import { LocalContentError } from "@/utils/local-content/errors";

describe("创作请求只保存在本机", () => {
  test("识别嵌套创作路径并放行共享模型配置和账户接口", () => {
    for (const path of [
      "/canvas",
      "/canvas/123/agent/sessions",
      "/canvas/123/storyboard/split",
      "/virtual-humans",
      "/virtual-human-images/9/retry",
      "/assets/upload-intents",
      "/generation-tasks",
      "/dramas/12/planning/resume",
      "/marketing/quote",
      "/marketing-scripts/12/prompt?format=json",
      "/agent/sessions/12/history",
      "/admin/assistant/sessions",
      "/conversations",
    ]) {
      expect(isLocalContentPath(path), path).toBe(true);
    }
    expect(isLocalContentPath("/assets/official", "get")).toBe(false);
    expect(isLocalContentPath("/assets/official/voices/1/audio", "get")).toBe(false);
    expect(isLocalContentPath("/assets/official", "post")).toBe(true);
    for (const path of [
      "/auth/config",
      "/me",
      "/models",
      "/agent/models",
      "/drama-styles",
      "/drama-prompt-templates",
      "/marketing/options",
      "/local-runtime/tasks",
    ]) {
      expect(isLocalContentPath(path), path).toBe(false);
    }
  });

  test("处理器返回 undefined 时创作请求明确失败，不交给远程保存", async () => {
    const route = createLocalContentRouter([async () => undefined]);
    await expect(route({ method: "post", url: "/dramas", data: {} })).rejects.toMatchObject({
      status: 501,
      code: 59002,
    });
    await expect(
      route({ method: "post", url: "/virtual-humans", data: { name: "角色" } }),
    ).rejects.toMatchObject({ status: 501, code: 59002 });
    expect(await route({ method: "get", url: "/me" })).toBeUndefined();
  });

  test("共享、交付和 reader 路径明确拒绝，不能当成画布或短剧 ID", async () => {
    const visited: string[] = [];
    const route = createLocalContentRouter([
      async (request) => {
        visited.push(request.url);
        return { data: {} };
      },
    ]);
    for (const url of [
      "/canvas/shared",
      "/dramas/shared",
      "/canvas/c1/shares",
      "/dramas/d1/deliveries/key",
      "/dramas/d1/reader/workspace",
    ]) {
      await expect(route({ method: "post", url })).rejects.toMatchObject({
        status: 501,
        code: 59028,
        message: expect.stringContaining("内容不会上传"),
      });
    }
    expect(visited).toEqual([]);
  });

  test("后台助手会话创建精确进入本地 Agent 路由，其余 admin 路径仍走服务器", async () => {
    const visited: string[] = [];
    const route = createLocalContentRouter([
      async (request) => {
        visited.push(request.url);
        return { data: { id: "local-session" } };
      },
    ]);
    await expect(
      route({ method: "post", url: "/admin/assistant/sessions", data: {} }),
    ).resolves.toEqual({ data: { id: "local-session" } });
    expect(visited).toEqual(["/admin/assistant/sessions"]);
    expect(
      await route({ method: "post", url: "/admin/settings/register", data: {} }),
    ).toBeUndefined();
  });

  test("优先让特定的嵌套处理器处理，保留 null 和 void 响应", async () => {
    const visited: string[] = [];
    const route = createLocalContentRouter([
      async (request) => {
        visited.push("agent");
        return request.url.includes("/agent/") ? { data: null } : undefined;
      },
      async () => {
        visited.push("canvas");
        return { data: undefined };
      },
    ]);
    expect(await route({ method: "get", url: "/canvas/123/agent/sessions" })).toEqual({
      data: null,
    });
    expect(visited).toEqual(["agent"]);
    expect(await route({ method: "delete", url: "/canvas/123" })).toEqual({
      data: undefined,
    });
  });

  test("存储失败或请求已取消时不会继续尝试其他处理器", async () => {
    let fallback = 0;
    const quota = new LocalContentError("本机存储空间不足", 507);
    const route = createLocalContentRouter([
      async () => {
        throw quota;
      },
      async () => {
        fallback += 1;
        return { data: {} };
      },
    ]);
    await expect(route({ method: "post", url: "/canvas" })).rejects.toBe(quota);
    const signal = AbortSignal.abort();
    await expect(route({ method: "get", url: "/canvas", signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fallback).toBe(0);
  });
});
