import { describe, expect, test } from "bun:test";

import {
  agentGenerateWait,
  agentToolsForMode,
  localAgentTools,
} from "@/utils/local-content/agent-tools";

describe("本地 Agent 用户创作工具目录", () => {
  test("完整保留下发用户创作能力，不包含后台管理工具", () => {
    const names = new Set(localAgentTools.map((tool) => tool.name));
    for (const name of [
      "canvas_delete",
      "skill_search",
      "skill_read",
      "web_search",
      "web_fetch",
      "canvas_inspect_video",
      "canvas_capture_frame",
      "drama_read",
      "drama_update_outline",
      "drama_update_episode",
      "drama_update_segment",
      "drama_run_job",
    ]) {
      expect(names.has(name)).toBe(true);
    }
    expect([...names].some((name) => name.startsWith("admin_"))).toBe(false);
  });

  test("按任务模式过滤写入和短剧专用工具", () => {
    const prompt = new Set(agentToolsForMode("prompt").map((tool) => tool.name));
    expect(prompt.has("canvas_delete")).toBe(false);
    expect(prompt.has("canvas_capture_frame")).toBe(false);
    expect(prompt.has("drama_read")).toBe(false);
    expect(prompt.has("skill_read")).toBe(true);
    expect(prompt.has("web_search")).toBe(true);

    const drama = new Set(agentToolsForMode("drama").map((tool) => tool.name));
    expect(drama.has("canvas_delete")).toBe(true);
    expect(drama.has("canvas_capture_frame")).toBe(true);
    expect(drama.has("drama_run_job")).toBe(true);
  });

  test("generate_media 未传 wait 时默认等待任务", () => {
    expect(agentGenerateWait({})).toBe(true);
    expect(agentGenerateWait({ wait: true })).toBe(true);
    expect(agentGenerateWait({ wait: false })).toBe(false);
  });
});
