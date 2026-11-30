import type { LocalContentStore } from "./store";

/** 运行循环持久检查点；只保存在本机，用于刷新、断线和中断后的幂等续跑。 */
export interface AgentRunCheckpoint {
  /** 检查点格式版本。 */
  version: 1;
  /** 所属运行。 */
  run_id: string;
  /** 所属会话。 */
  session_id: string;
  /** 下一轮要执行的序号。 */
  iteration: number;
  /** 已提交给模型的完整消息序列。 */
  messages: Array<Record<string, unknown>>;
  /** 下一轮仍要附带的图片 data URL。 */
  images: string[];
  /** 可从本机恢复缩略图的附件素材 ID；不保存 base64 历史。 */
  attachment_ids: string[];
  /** 本轮使用的 Agent 模型。 */
  model_key: string;
  /** 本次运行创建时冻结的文字 Key 引用。 */
  credential_ref: string;
  /** 固定的系统提示词和画布快照。 */
  system: string;
  /** 已累计花费积分。 */
  credits: number;
  /** 最近上下文 Token。 */
  context_tokens: number;
  /** 等待审批时关联的审批。 */
  approval_id?: string;
  /** 检查点状态。 */
  state: "running" | "waiting_approval" | "interrupted";
  /** 最近保存时间。 */
  updated_at: string;
}

/** 现有运行任务集合；检查点使用独立键，不增加新 collection。 */
const COLLECTION = "agent.runtimeTasks";
/** 检查点键前缀。 */
const KEY_PREFIX = "run-checkpoint:";

/**
 * 保存或替换运行检查点。
 * @param store 当前账号本地仓库
 * @param checkpoint 最新检查点
 */
export async function saveAgentRunCheckpoint(
  store: LocalContentStore,
  checkpoint: AgentRunCheckpoint,
): Promise<void> {
  await store.put(COLLECTION, `${KEY_PREFIX}${checkpoint.run_id}`, checkpoint);
}

/**
 * 读取运行检查点。
 * @param store 当前账号本地仓库
 * @param runId 运行 ID
 * @returns 检查点或 undefined
 */
export async function loadAgentRunCheckpoint(
  store: LocalContentStore,
  runId: string,
): Promise<AgentRunCheckpoint | undefined> {
  return store.get<AgentRunCheckpoint>(COLLECTION, `${KEY_PREFIX}${runId}`);
}

/**
 * 删除已经终结的运行检查点。
 * @param store 当前账号本地仓库
 * @param runId 运行 ID
 */
export async function clearAgentRunCheckpoint(
  store: LocalContentStore,
  runId: string,
): Promise<void> {
  await store.remove(COLLECTION, `${KEY_PREFIX}${runId}`);
}
