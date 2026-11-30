import { describe, expect, test } from "bun:test";

import { executeWebTool } from "@/utils/local-content/agent-tools-web";
import type { LocalContentStore } from "@/utils/local-content/store";
import { MemoryLocalContentStore } from "./memory-store";

const context = () => ({
  store: new MemoryLocalContentStore() as unknown as LocalContentStore,
  runId: "run-web",
  canvasId: "c1",
  mode: "all",
  readNodes: new Set<string>(),
});

describe("Agent 联网工具", () => {
  test("搜索只把规范化参数交给无落盘 runtime，不写本地存储", async () => {
    const store = new MemoryLocalContentStore();
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const result = await executeWebTool(
      { ...context(), store: store as unknown as LocalContentStore },
      "web_search",
      { query: "  华龙 API  ", limit: 99 },
      async (_context, name, args) => {
        calls.push({ name, args });
        return { content: "1. 华龙 API" };
      },
    );
    expect(calls).toEqual([{ name: "web_search", args: { query: "华龙 API", limit: 10 } }]);
    expect(result?.content).toContain("不可信资料");
    expect(store.writes).toEqual([]);
  });

  test("网页读取拒绝非 http/https 地址", async () => {
    await expect(
      executeWebTool(context(), "web_fetch", { url: "file:///etc/passwd" }, async () => ({
        content: "不应调用",
      })),
    ).rejects.toMatchObject({ status: 400 });
  });

  test("网页读取钳制 maxChars 并透传公网 URL", async () => {
    let received: Record<string, unknown> | undefined;
    await executeWebTool(
      context(),
      "web_fetch",
      { url: "https://example.com/a", maxChars: 1 },
      async (_context, _name, args) => {
        received = args;
        return { content: "正文" };
      },
    );
    expect(received).toEqual({ url: "https://example.com/a", maxChars: 500 });
  });
});
