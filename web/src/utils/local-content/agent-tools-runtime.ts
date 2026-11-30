import { LocalContentError } from "./errors";
import { recordOf } from "./request-helpers";
import { readLocalRuntimeTask, runtimeText, submitLocalRuntimeTask } from "./runtime";
import type { SubmitLocalRuntimeTask } from "./runtime";
import type { AgentToolContext } from "./agent-tools-schema";

/** 无落盘 Agent 工具的 runtime 返回。 */
export interface AgentToolRuntimeResult {
  /** 回给模型的正文。 */
  content: string;
  /** 可选结构化资料，只保留在当前 Agent 消息里。 */
  data?: Record<string, unknown>;
}

/** 调用无落盘工具 runtime。 */
export type RunAgentToolRuntime = (
  context: AgentToolContext,
  name: string,
  args: Record<string, unknown>,
) => Promise<AgentToolRuntimeResult>;

/**
 * 通过现有本地 Agent 计算入口执行只读工具；服务器只处理本次请求，不持久化输入或结果。
 * @param submit runtime 提交函数
 * @param context 本地工具上下文
 * @param name 工具名
 * @param args 工具参数
 * @returns 工具正文和结构化数据
 */
export const runAgentToolRuntimeWith =
  (submit: SubmitLocalRuntimeTask): RunAgentToolRuntime =>
  async (context, name, args) => {
    context.signal?.throwIfAborted();
    const raw = await submit(
      {
        action: "agent.tool",
        idempotency_key: `${context.runId}:tool:${crypto.randomUUID()}`,
        payload: {
          name,
          args,
          session_id: context.runId,
          canvas_id: context.canvasId,
          mode: context.mode,
        },
      },
      context.signal,
    );
    const task = readLocalRuntimeTask(raw);
    if (task.status === "failed" || task.status === "canceled") {
      throw new LocalContentError(
        runtimeText(task.result) || "只读工具执行失败",
        task.status === "canceled" ? 409 : 502,
        59008,
      );
    }
    const result = task.result ?? recordOf(raw) ?? {};
    const content =
      runtimeText(result) ||
      (typeof result.content === "string" ? result.content : "") ||
      JSON.stringify(result.data ?? result);
    return {
      content,
      ...(recordOf(result.data) && { data: recordOf(result.data) }),
    };
  };

/** 浏览器默认的只读工具 runtime。 */
export const runAgentToolRuntime = runAgentToolRuntimeWith(submitLocalRuntimeTask);
