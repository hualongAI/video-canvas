import { getAgentSkills } from "@/api/agent/skill";
import type { AgentSkillDto } from "@/api/agent/type";

import { LocalContentError } from "./errors";
import { stringField } from "./request-helpers";
import { runAgentToolRuntime } from "./agent-tools-runtime";
import type { RunAgentToolRuntime } from "./agent-tools-runtime";
import { agentTool } from "./agent-tools-schema";
import type { AgentToolContext, AgentToolResult } from "./agent-tools-schema";

/** 技能工具声明。 */
export const skillAgentTools = [
  agentTool(
    "skill_search",
    "在管理员启用的技能库里按关键词查找方法说明。不传关键词时列出前面的技能。",
    { query: { type: "string", description: "关键词，空格分隔" } },
  ),
  agentTool(
    "skill_read",
    "读取一个技能的完整方法说明；需要资源文件时再传 file。",
    {
      name: { type: "string", description: "技能名" },
      file: { type: "string", description: "技能包内相对路径；不传读正文" },
    },
    ["name"],
  ),
];

/** 技能目录读取边界。 */
export type ListAgentSkills = () => Promise<AgentSkillDto[]>;

/**
 * 按原 Agent 语义搜索技能。
 * @param skills 已启用技能目录
 * @param query 查询词
 * @returns 最多五条结果。
 */
export const searchSkills = (skills: readonly AgentSkillDto[], query: string): AgentSkillDto[] => {
  const words = query.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  return skills
    .map((skill, index) => {
      const haystack = `${skill.name} ${skill.title} ${skill.description}`.toLocaleLowerCase();
      const score = words.reduce((total, word) => total + (haystack.includes(word) ? 1 : 0), 0);
      return { skill, score, index };
    })
    .filter((item) => words.length === 0 || item.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, 5)
    .map((item) => item.skill);
};

/**
 * 执行技能搜索或正文读取。
 * @param context 工具上下文
 * @param name 工具名
 * @param args 工具参数
 * @param options 目录和 runtime 注入，供测试使用
 * @returns 工具结果
 */
export const executeSkillTool = async (
  context: AgentToolContext,
  name: string,
  args: Record<string, unknown>,
  options: {
    /** 技能目录读取。 */
    listSkills?: ListAgentSkills;
    /** 无落盘 runtime。 */
    runTool?: RunAgentToolRuntime;
  } = {},
): Promise<AgentToolResult | undefined> => {
  if (name !== "skill_search" && name !== "skill_read") return undefined;
  if (name === "skill_search") {
    const skills = await (options.listSkills ?? getAgentSkills)();
    return {
      content: JSON.stringify(searchSkills(skills, stringField(args, "query"))),
    };
  }
  const skillName = stringField(args, "name").trim();
  if (!skillName) throw new LocalContentError("技能名不能为空", 400, 59010);
  const file = stringField(args, "file").trim();
  const result = await (options.runTool ?? runAgentToolRuntime)(context, name, {
    name: skillName,
    ...(file ? { file } : {}),
  });
  return { content: result.content };
};
