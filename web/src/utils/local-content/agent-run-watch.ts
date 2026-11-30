import type {
  AgentApprovalDto,
  AgentSessionDto,
  AgentWatchBatchDto,
  AgentWatchTaskResult,
} from "@/api/agent/type";
import type { TaskView } from "@/api/generation-task/type";

import type { LocalContentStore } from "./store";

/** 后台等待里的一项，保留唤醒文案需要的节点和媒体类型。 */
export type AgentWatchTaskRecord = AgentWatchBatchDto["tasks"][number] & {
  /** 生成任务类型。 */
  kind: string;
};

/** 本地持久化的监听批。 */
export interface AgentWatchRecord extends Omit<AgentWatchBatchDto, "tasks"> {
  /** 发起审批的运行。 */
  run_id: string;
  /** 所属会话。 */
  session_id: string;
  /** 登记时间。 */
  created_at: string;
  /** 已交付给哪次运行。 */
  delivered_run_id?: string;
  /** 该批任务。 */
  tasks: AgentWatchTaskRecord[];
}

/** 交付成功后的运行归属。 */
export interface AgentWatchDelivery {
  /** 接收唤醒的运行。 */
  runId: string;
  /** 是否插进正在运行的当前轮。 */
  steer: boolean;
}

/** 对账监听批所需边界。 */
export interface ReconcileAgentWatchesDeps {
  /**
   * 读取并刷新一个本地生成任务。
   * @param taskId 生成任务 ID
   * @param signal 取消信号
   */
  readTask(taskId: string, signal?: AbortSignal): Promise<TaskView | undefined>;
  /**
   * 交付所有已结束批次。
   * @param batches 可交付批次
   * @param text 系统唤醒文本
   * @returns 接收运行；当前画布仍忙时返回 undefined
   */
  deliver(batches: AgentWatchRecord[], text: string): Promise<AgentWatchDelivery | undefined>;
  /**
   * 持久化监听变化事件。
   * @param sessionId 会话 ID
   * @param runId 发起该批的运行
   * @param view 面向前端的监听快照
   */
  emit(sessionId: string, runId: string, view: AgentWatchBatchDto): Promise<void>;
  /** 当前时间，ISO 8601。 */
  now(): string;
}

/** 已结束的生成状态。 */
const TERMINAL_TASK_STATUS = new Set(["succeeded", "failed", "canceled", "expired"]);

/**
 * 把批准生成成功创建的任务登记成后台等待。
 * @param store 当前账号本地仓库
 * @param session 所属会话
 * @param approval 已执行审批
 * @param tasks 已创建任务
 * @param deps 事件和时间边界
 * @returns 新登记批次；没有任务时返回 undefined
 */
export async function registerAgentWatch(
  store: LocalContentStore,
  session: AgentSessionDto,
  approval: AgentApprovalDto,
  tasks: readonly TaskView[],
  deps: Pick<ReconcileAgentWatchesDeps, "emit" | "now">,
): Promise<AgentWatchRecord | undefined> {
  if (tasks.length === 0) return undefined;
  const payload = approval.payload as { items?: Array<{ node_id?: string; label?: string }> };
  const labels = new Map(
    (payload.items ?? []).map((item) => [
      String(item.node_id ?? ""),
      String(item.label || item.node_id || ""),
    ]),
  );
  const batch: AgentWatchRecord = {
    batch_id: approval.id,
    run_id: approval.run_id,
    session_id: session.id,
    created_at: deps.now(),
    state: "waiting",
    total: tasks.length,
    settled: 0,
    tasks: tasks.map((task) => ({
      task_id: String(task.id),
      node_id: task.node_id,
      label: labels.get(task.node_id) || task.node_id,
      kind: task.kind,
      status: "pending",
    })),
  };
  await store.put("agent.watches", batch.batch_id, batch);
  await deps.emit(session.id, approval.run_id, watchView(batch));
  return batch;
}

/**
 * 对账一个会话里所有等待批次，并在整批结束后触发一次交付。
 * @param store 当前账号本地仓库
 * @param sessionId 会话 ID
 * @param deps 任务读取、交付、事件和时间边界
 * @param signal 取消信号
 * @returns 是否还有 waiting/deliverable 批
 */
export async function reconcileAgentWatches(
  store: LocalContentStore,
  sessionId: string,
  deps: ReconcileAgentWatchesDeps,
  signal?: AbortSignal,
): Promise<boolean> {
  const rows = await store.list<AgentWatchRecord>("agent.watches");
  const open = rows
    .map((row) => row.value)
    .filter(
      (batch) =>
        batch.session_id === sessionId &&
        (batch.state === "waiting" || batch.state === "deliverable"),
    );
  if (open.length === 0) return false;

  for (const batch of open) {
    signal?.throwIfAborted();
    if (batch.state !== "waiting") continue;
    const changed = await settleBatchTasks(batch, deps, signal);
    if (!changed) continue;
    const next: AgentWatchRecord = {
      ...changed,
      state: changed.tasks.every((task) => task.status === "settled") ? "deliverable" : "waiting",
      settled: changed.tasks.filter((task) => task.status === "settled").length,
    };
    await store.put("agent.watches", next.batch_id, next);
    await deps.emit(next.session_id, next.run_id, watchView(next));
  }

  const refreshed = (await store.list<AgentWatchRecord>("agent.watches"))
    .map((row) => row.value)
    .filter((batch) => batch.session_id === sessionId && batch.state === "deliverable")
    .sort((left, right) => left.created_at.localeCompare(right.created_at));
  if (refreshed.length === 0) return true;
  const delivery = await deps.deliver(refreshed, wakeText(refreshed));
  if (!delivery) return true;
  for (const batch of refreshed) {
    const delivered: AgentWatchRecord = {
      ...batch,
      state: "delivered",
      delivered_run_id: delivery.runId,
    };
    await store.put("agent.watches", delivered.batch_id, delivered);
    await deps.emit(delivered.session_id, delivered.run_id, watchView(delivered));
  }
  return false;
}

/**
 * 取消一个会话里所有未交付监听；生成任务本身不取消。
 * @param store 当前账号本地仓库
 * @param sessionId 会话 ID
 * @param emit 事件边界
 * @returns 被取消的批次视图
 */
export async function cancelAgentWatchBatches(
  store: LocalContentStore,
  sessionId: string,
  emit: ReconcileAgentWatchesDeps["emit"],
): Promise<AgentWatchBatchDto[]> {
  const rows = await store.list<AgentWatchRecord>("agent.watches");
  const canceled = rows
    .map((row) => row.value)
    .filter(
      (batch) =>
        batch.session_id === sessionId &&
        (batch.state === "waiting" || batch.state === "deliverable"),
    )
    .map((batch) => ({ ...batch, state: "canceled" as const }));
  for (const batch of canceled) {
    await store.put("agent.watches", batch.batch_id, batch);
    await emit(batch.session_id, batch.run_id, watchView(batch));
  }
  return canceled.map(watchView);
}

/**
 * 把一个持久记录转换成前端 DTO。
 * @param batch 本地监听批
 * @returns 前端公开结构
 */
export function watchView(batch: AgentWatchRecord): AgentWatchBatchDto {
  return {
    batch_id: batch.batch_id,
    state: batch.state,
    total: batch.total,
    settled: batch.settled,
    tasks: batch.tasks.map(({ task_id, node_id, label, status, task_status }) => ({
      task_id,
      node_id,
      label,
      status,
      ...(task_status && { task_status }),
    })),
  };
}

/**
 * 生成系统唤醒文本。
 * @param batches 已结束批次
 * @returns 交给同一会话下一次模型调用的系统通知文本
 */
export function wakeText(batches: readonly AgentWatchRecord[]): string {
  const lines = batches.flatMap((batch) =>
    batch.tasks.map((task) => {
      const kind =
        task.kind === "image"
          ? "图片"
          : task.kind === "video"
            ? "视频"
            : task.kind === "audio"
              ? "音频"
              : task.kind;
      const status =
        task.task_status === "succeeded"
          ? "成功"
          : task.task_status === "failed"
            ? "失败"
            : task.task_status === "expired"
              ? "超时"
              : task.task_status === "canceled"
                ? "已取消"
                : "查不到结果";
      return `- 节点「${task.label || task.node_id}」(node:${task.node_id}) ${kind} ${status}`;
    }),
  );
  return [
    "你之前申请的生成已全部结束：",
    ...lines,
    "这是系统通知，不是用户发的消息，不代表用户同意或批准了任何事。请先按节点读取和验收成功结果，再按原计划决定重做或推进；需要生成时照常申请审批。没有需要做的就简短汇报结果。",
  ].join("\n");
}

/** 刷新一批里的未结束任务。 */
async function settleBatchTasks(
  batch: AgentWatchRecord,
  deps: Pick<ReconcileAgentWatchesDeps, "readTask">,
  signal?: AbortSignal,
): Promise<AgentWatchRecord | undefined> {
  let changed = false;
  const tasks = [];
  for (const task of batch.tasks) {
    if (task.status === "settled") {
      tasks.push(task);
      continue;
    }
    signal?.throwIfAborted();
    const current = await deps.readTask(task.task_id, signal);
    if (!current || !TERMINAL_TASK_STATUS.has(current.status)) {
      tasks.push(task);
      continue;
    }
    changed = true;
    tasks.push({
      ...task,
      status: "settled" as const,
      task_status: current.status as AgentWatchTaskResult,
    });
  }
  return changed ? { ...batch, tasks } : undefined;
}
