import type { LocalContentStore } from "./store";

/** 浏览器 Agent 本轮可调用的本地工具。 */
export interface LocalAgentTool {
  /** 工具名，与现有 Agent 契约一致。 */
  name: string;
  /** 给模型看的能力说明。 */
  description: string;
  /** 参数 JSON Schema。 */
  parameters: Record<string, unknown>;
}

/** 一次本地工具执行所需的上下文。 */
export interface AgentToolContext {
  /** 当前账号存储。 */
  store: LocalContentStore;
  /** 本轮运行 ID。 */
  runId: string;
  /** 所属画布。 */
  canvasId: string;
  /** 当前任务模式。 */
  mode: string;
  /** 本轮已读过的现有节点，修改前必须先读。 */
  readNodes: Set<string>;
  /** 本轮取消信号；旧调用方可省略。 */
  signal?: AbortSignal;
}

/** 工具执行结果。 */
export interface AgentToolResult {
  /** 回给模型的文本结果。 */
  content: string;
  /** 需要附给下一轮模型的本地图片 data URL。 */
  images?: string[];
  /** 需要用户审批的生成、删除或编辑内容。 */
  approval?: {
    /** 审批种类。 */
    kind: "generate" | "delete" | "edit";
    /** 审批展示与执行所需内容。 */
    payload: Record<string, unknown>;
    /** 生成审批使用的本地任务参数。 */
    local_generation?: Record<string, unknown>;
    /** 短剧审批使用的本地写操作。 */
    local_drama?: Record<string, unknown>;
  };
  /** 本轮进入等待审批，不再继续调用模型。 */
  pause?: boolean;
}

/**
 * 构造一个工具声明。
 * @param name 工具名
 * @param description 给模型看的能力说明
 * @param properties 参数属性
 * @param required 必填字段
 * @returns 工具声明
 */
export const agentTool = (
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
): LocalAgentTool => ({
  name,
  description,
  parameters: { type: "object", properties, ...(required.length && { required }) },
});
