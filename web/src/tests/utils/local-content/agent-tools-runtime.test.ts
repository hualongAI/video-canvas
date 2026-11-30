import { describe, expect, test } from "bun:test";

import { runAgentToolRuntimeWith } from "@/utils/local-content/agent-tools-runtime";
import type { LocalContentStore } from "@/utils/local-content/store";
import { MemoryLocalContentStore } from "./memory-store";

const context = () => ({
  store: new MemoryLocalContentStore() as unknown as LocalContentStore,
  runId: "run-runtime",
  canvasId: "c1",
  mode: "all",
  readNodes: new Set<string>(),
});

describe("Agent 只读工具 runtime 协议", () => {
  test("以 agent.tool 动作发送名称和参数，不写本地存储", async () => {
    const calls: unknown[] = [];
    const run = runAgentToolRuntimeWith(async (request) => {
      calls.push(request);
      return {
        id: "task-1",
        status: "succeeded",
        result: { text: "搜索结果", data: { items: [1] } },
      };
    });
    const result = await run(context(), "web_search", { query: "华龙" });
    expect(result).toEqual({ content: "搜索结果", data: { items: [1] } });
    expect(calls[0]).toMatchObject({
      action: "agent.tool",
      payload: {
        name: "web_search",
        args: { query: "华龙" },
        session_id: "run-runtime",
        canvas_id: "c1",
      },
    });
  });

  test("后端未支持 agent.tool 时返回明确失败，不静默回退", async () => {
    const run = runAgentToolRuntimeWith(async () => ({
      id: "task-2",
      status: "failed",
      result: { text: "不支持的本地计算动作：agent.tool" },
    }));
    await expect(run(context(), "skill_read", { name: "demo" })).rejects.toMatchObject({
      status: 502,
      code: 59008,
      message: "不支持的本地计算动作：agent.tool",
    });
  });
});
