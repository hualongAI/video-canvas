import { describe, expect, test } from "bun:test";

import type { AgentSkillDto } from "@/api/agent/type";
import { executeSkillTool, searchSkills } from "@/utils/local-content/agent-tools-skills";
import type { LocalContentStore } from "@/utils/local-content/store";
import { MemoryLocalContentStore } from "./memory-store";

const context = () => ({
  store: new MemoryLocalContentStore() as unknown as LocalContentStore,
  runId: "run-1",
  canvasId: "c1",
  mode: "all",
  readNodes: new Set<string>(),
});

const skills: AgentSkillDto[] = [
  {
    name: "script-breakdown",
    title: "拆镜",
    description: "把剧本拆成分镜",
    source: "imported",
  },
  {
    name: "keyframe-prompt",
    title: "关键帧",
    description: "关键帧与光线",
    source: "builtin",
  },
];

describe("Agent 技能工具", () => {
  test("搜索按命中词排序，空查询列出前面的技能", () => {
    expect(searchSkills(skills, "光线").map((item) => item.name)).toEqual(["keyframe-prompt"]);
    expect(searchSkills(skills, "").map((item) => item.name)).toEqual([
      "script-breakdown",
      "keyframe-prompt",
    ]);
  });

  test("skill_read 走无落盘 runtime 并透传资源文件", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const result = await executeSkillTool(
      context(),
      "skill_read",
      { name: "script-breakdown", file: "references/shots.md" },
      {
        runTool: async (_context, name, args) => {
          calls.push({ name, args });
          return { content: "技能正文" };
        },
      },
    );
    expect(result).toEqual({ content: "技能正文" });
    expect(calls).toEqual([
      {
        name: "skill_read",
        args: { name: "script-breakdown", file: "references/shots.md" },
      },
    ]);
  });

  test("skill_search 使用已启用技能目录", async () => {
    const result = await executeSkillTool(
      context(),
      "skill_search",
      { query: "剧本" },
      {
        listSkills: async () => skills,
      },
    );
    expect(JSON.parse(result!.content)).toEqual([skills[0]]);
  });
});
