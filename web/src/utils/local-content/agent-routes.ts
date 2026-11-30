import type {
  AgentApprovalDto,
  AgentAttachmentDto,
  AgentEventDto,
  AgentFeedbackDto,
  AgentFeedbackReason,
  AgentMode,
  AgentRunDto,
  AgentRunStatus,
  AgentSessionDto,
  AgentWatchBatchDto,
  DecideAgentApprovalReq,
  SetAgentFeedbackReq,
  StartAgentRunReq,
} from "@/api/agent/type";
import type { TaskView } from "@/api/generation-task/type";
import { getCurrentUserId } from "@/utils/storage/user-id";

import { LocalContentError } from "./errors";
import {
  clearAgentRunCheckpoint,
  loadAgentRunCheckpoint,
  saveAgentRunCheckpoint,
  type AgentRunCheckpoint,
} from "./agent-run-checkpoint";
import {
  cancelAgentWatchBatches,
  reconcileAgentWatches,
  registerAgentWatch,
  watchView,
  type AgentWatchRecord,
  type ReconcileAgentWatchesDeps,
} from "./agent-run-watch";
import {
  assertAgentRequestBudget,
  localAttachmentContext,
  normalizeToolImageDataUrls,
  restoreAttachmentImages,
  stripInlineImageData,
} from "./agent-run-media";
import {
  agentToolsForMode,
  executeApprovedCanvasDelete,
  executeApprovedDrama,
  executeAgentTool,
  executeApprovedGeneration,
  type AgentToolContext,
} from "./agent-tools";
import {
  arrayField,
  errorMessage,
  fail,
  localResponse,
  newestUpdatedFirst,
  numberField,
  pathParts,
  queryNumber,
  recordOf,
  stringField,
} from "./request-helpers";
import type { LocalContentHandler, LocalContentRequest } from "./routes-types";
import {
  readLocalRuntimeTask,
  resolveRuntimeCredentialRef,
  runtimeText,
  submitLocalRuntimeTask,
  type SubmitLocalRuntimeTask,
} from "./runtime";
import { getLocalContentStore, newLocalId, type LocalContentStore } from "./store";
import { createTaskHandler } from "./task-routes";
import { downloadRuntimeFile, requestLocalRuntime } from "./remote";

const COLLECTION = {
  sessions: "agent.sessions",
  events: "agent.events",
  runs: "agent.runs",
  approvals: "agent.approvals",
  watches: "agent.watches",
  feedback: "agent.feedback",
  runtimeTasks: "agent.runtimeTasks",
  steers: "agent.steers",
} as const;

const DEFAULT_TITLE = "新对话";
const HISTORY_PAGE_SIZE = 100;
const EVENT_PAGE_SIZE = 200;
const ACTIVE_RUN_STATUSES: readonly AgentRunStatus[] = [
  "queued",
  "running",
  "waiting_approval",
  "waiting_input",
  "recovering",
];
const RESUMABLE_RUN_STATUSES: readonly AgentRunStatus[] = [
  "interrupted",
  "budget_exhausted",
  "step_limit",
];

const activeRunControllers = new Map<string, { controller: AbortController }>();
const scheduledWatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
const finishingRunIds = new Set<string>();

/** Agent 处理器可替换的边界依赖，单测用内存实现避免触达浏览器数据库。 */
export interface AgentRouteDependencies {
  /** 读取当前账号的本地内容仓库。 */
  getStore: () => LocalContentStore;
  /** 生成仅用于本地业务记录的正十进制 ID。 */
  newId: () => string;
  /** 当前时间。 */
  now: () => string;
  /** 提交一次无历史落库的模型任务。 */
  submitRuntimeTask: SubmitLocalRuntimeTask;
  /** 执行浏览器本地工具；单测可替换。 */
  executeTool: typeof executeAgentTool;
  /** 读取本轮画布快照；单测可替换。 */
  loadCanvasContext: (canvasId: string, signal?: AbortSignal) => Promise<string>;
  /** 用户批准生成后通过任务适配器提交。 */
  executeApprovedGeneration: typeof executeApprovedGeneration;
  /** 用户批准画布删除后执行真实删除。 */
  executeApprovedCanvasDelete: typeof executeApprovedCanvasDelete;
  /** 用户批准短剧修改或任务后执行本地写入。 */
  executeApprovedDrama: typeof executeApprovedDrama;
  /** 当前登录用户；每次模型和付费工具调用前复核。 */
  currentUserId: () => string | null;
  /** 读取并刷新一个本地生成任务；测试可替换。 */
  readTask?: (store: LocalContentStore, taskId: string, signal?: AbortSignal) => Promise<unknown>;
  /** 后台监听轮询间隔，毫秒。 */
  watchPollMs?: number;
  /** 无心跳运行判定为中断的租约，毫秒。 */
  runLeaseMs?: number;
}

const defaultDependencies: AgentRouteDependencies = {
  getStore: getLocalContentStore,
  newId: newLocalId,
  now: () => new Date().toISOString(),
  submitRuntimeTask: submitLocalRuntimeTask,
  executeTool: executeAgentTool,
  loadCanvasContext: (canvasId, signal) => localCanvasSystem(canvasId, signal),
  executeApprovedGeneration,
  executeApprovedCanvasDelete,
  executeApprovedDrama,
  currentUserId: getCurrentUserId,
};

const agentMode = (value: unknown, fallback: AgentMode = "all"): AgentMode =>
  value === "all" ||
  value === "script" ||
  value === "storyboard" ||
  value === "prompt" ||
  value === "drama" ||
  value === "admin"
    ? value
    : fallback;

/** 本地 run 额外保存的文字凭据冻结引用。 */
type FrozenAgentRun = AgentRunDto & {
  /** 运行创建时冻结的文字 Key。 */
  credential_ref?: string;
};

/**
 * 读取已持久化的运行凭据；缺失时拒绝续跑，绝不回退当前默认。
 * @param run 本地运行
 * @param checkpoint 可选检查点
 * @returns 非空凭据引用
 */
const frozenRunCredential = (run: AgentRunDto, checkpoint?: AgentRunCheckpoint): string => {
  const credential =
    checkpoint?.credential_ref?.trim() || (run as FrozenAgentRun).credential_ref?.trim() || "";
  if (!credential) {
    throw new LocalContentError("当前运行没有冻结文字 Key，不能安全续跑；请新建运行", 409, 59008);
  }
  return credential;
};

/**
 * 每个新收费步骤开始前，用独立验证键确认冻结 Key 仍在当前用户名下并支持文字用途。
 * @param store 当前账号本地仓库
 * @param dependencies 路由依赖
 * @param run 本次运行
 * @param credentialRef 已冻结引用
 * @param modelKey 本次模型
 * @param purpose 验证用途标识
 * @returns 校验通过的同一冻结引用
 */
const validateRunCredentialForNewStep = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  run: AgentRunDto,
  credentialRef: string,
  modelKey: string,
  purpose: string,
): Promise<string> => {
  const validated = await resolveRuntimeCredentialRef(
    {
      action: "agent.chat",
      idempotency_key: `credential-check:${run.id}:${purpose}:${dependencies.newId()}`,
      payload: { model_key: modelKey },
      credential_ref: credentialRef,
    },
    dependencies.currentUserId() ?? "",
    store,
  );
  if (validated !== credentialRef) {
    throw new LocalContentError("当前用途解析出了不同的文字 Key，已停止本次运行", 409, 59008);
  }
  return validated;
};

const isActiveRun = (run: AgentRunDto): boolean => ACTIVE_RUN_STATUSES.includes(run.status);

const eventId = (sessionId: string, seq: number): string => `${sessionId}:${seq}`;

const runStatus = (status: string): AgentRunStatus => {
  const normalized = status.toLowerCase();
  if (normalized === "queued" || normalized === "pending") return "queued";
  if (normalized === "succeeded" || normalized === "completed" || normalized === "done")
    return "succeeded";
  if (normalized === "failed" || normalized === "error") return "failed";
  if (normalized === "canceled" || normalized === "cancelled") return "canceled";
  if (normalized === "timeout") return "timeout";
  if (normalized === "waiting_approval") return "waiting_approval";
  if (normalized === "waiting_input") return "waiting_input";
  if (normalized === "interrupted") return "interrupted";
  if (normalized === "budget_exhausted") return "budget_exhausted";
  if (normalized === "step_limit") return "step_limit";
  if (normalized === "expired") return "expired";
  return "running";
};

const attachmentViews = (value: unknown): AgentAttachmentDto[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const attachments = value.flatMap((item): AgentAttachmentDto[] => {
    const record = recordOf(item);
    const assetId =
      typeof record?.asset_id === "string"
        ? record.asset_id
        : typeof record?.asset_id === "number"
          ? String(record.asset_id)
          : "";
    if (!assetId) return [];
    const metadata = record ?? {};
    return [
      {
        asset_id: assetId,
        name: typeof metadata.name === "string" ? metadata.name : "附件",
        mime_type:
          typeof metadata.mime_type === "string" ? metadata.mime_type : "application/octet-stream",
        kind: metadata.kind === "document" ? "document" : "image",
        byte_size: typeof metadata.byte_size === "number" ? metadata.byte_size : undefined,
        width: typeof metadata.width === "number" ? metadata.width : undefined,
        height: typeof metadata.height === "number" ? metadata.height : undefined,
        url:
          typeof metadata.url === "string" && metadata.url
            ? metadata.url
            : `local-asset:${assetId}`,
      },
    ];
  });
  return attachments.length > 0 ? attachments : undefined;
};

const requireSession = async (
  store: LocalContentStore,
  sessionId: string,
): Promise<AgentSessionDto> => {
  const session = await store.get<AgentSessionDto>(COLLECTION.sessions, sessionId);
  if (!session) return fail("会话不存在，可能已被删除", 404, 60010);
  return session;
};

const requireRun = async (store: LocalContentStore, runId: string): Promise<AgentRunDto> => {
  const run = await store.get<AgentRunDto>(COLLECTION.runs, runId);
  if (!run) return fail("运行不存在，可能已被删除", 404, 60012);
  return run;
};

const requireApproval = async (
  store: LocalContentStore,
  approvalId: string,
): Promise<AgentApprovalDto> => {
  const approval = await store.get<AgentApprovalDto>(COLLECTION.approvals, approvalId);
  if (!approval) return fail("审批不存在，可能已被删除", 404, 60016);
  return approval;
};

const appendEvent = async (
  store: LocalContentStore,
  session: AgentSessionDto,
  type: string,
  data: Record<string, unknown>,
  runId: string | null,
  createdAt: string,
): Promise<AgentEventDto> => {
  const updated = await store.update<AgentSessionDto>(COLLECTION.sessions, session.id, (current) =>
    current
      ? {
          ...current,
          last_seq: current.last_seq + 1,
          updated_at: createdAt,
        }
      : undefined,
  );
  if (!updated) return fail("会话不存在，可能已被删除", 404, 60010);
  const event: AgentEventDto = {
    session_id: session.id,
    canvas_id: session.canvas_id,
    run_id: runId,
    seq: updated.last_seq,
    type,
    data,
    created_at: createdAt,
  };
  await store.put(COLLECTION.events, eventId(session.id, event.seq), event);
  await publishLocalAgentEvent(event);
  return event;
};

const publishLocalAgentEvent = async (event: AgentEventDto): Promise<void> => {
  if (typeof window === "undefined") return;
  try {
    const { useAgentStore } = await import("@/store/agent");
    useAgentStore.getState().handleEvent(event, { live: true });
  } catch {
    // 事件已持久化；页面没有挂载 Agent store 时，重新打开会话仍能回放。
  }
};

/** 发一条监听批次变化事件。 */
const appendWatchEvent = async (
  store: LocalContentStore,
  session: AgentSessionDto,
  runId: string,
  batch: AgentWatchBatchDto,
  dependencies: AgentRouteDependencies,
): Promise<void> => {
  await appendEvent(
    store,
    session,
    "watch.updated",
    batch as unknown as Record<string, unknown>,
    runId,
    dependencies.now(),
  );
};

/** 读取并刷新本地生成任务。 */
const readGenerationTask = async (
  store: LocalContentStore,
  taskId: string,
  signal?: AbortSignal,
): Promise<TaskView | undefined> => {
  const response = await createTaskHandler({
    getStore: () => store,
    request: requestLocalRuntime,
    download: downloadRuntimeFile,
  })({
    url: `/generation-tasks/${encodeURIComponent(taskId)}`,
    method: "get",
    signal,
  });
  return recordOf(response?.data) as TaskView | undefined;
};

/** 把已经完成的生成批次插进当前轮，或新开一轮唤醒。 */
const deliverWatchBatch = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  session: AgentSessionDto,
  batches: AgentWatchRecord[],
  text: string,
  ownerUserId: string,
): Promise<{ runId: string; steer: boolean } | undefined> => {
  if (dependencies.currentUserId() !== ownerUserId) return undefined;
  const activeRuns = (await store.list<AgentRunDto>(COLLECTION.runs))
    .map((row) => row.value)
    .filter((run) => run.canvas_id === session.canvas_id && isActiveRun(run));
  const active = activeRuns.find((run) => run.session_id === session.id);
  const taskSummary = batches.flatMap((batch) =>
    batch.tasks.map((task) => ({
      task_id: task.task_id,
      node_id: task.node_id,
      label: task.label,
      task_status: task.task_status ?? "missing",
    })),
  );
  if (active) {
    if (active.status !== "running" || finishingRunIds.has(active.id)) return undefined;
    const wakeId = `wake:${session.id}:${batches.map((batch) => batch.batch_id).join("+")}`;
    await appendEvent(
      store,
      session,
      "tasks.settled",
      {
        batch_ids: batches.map((batch) => batch.batch_id),
        steer: true,
        tasks: taskSummary,
      },
      active.id,
      dependencies.now(),
    );
    await store.put(COLLECTION.steers, wakeId, {
      id: wakeId,
      run_id: active.id,
      text,
      attachments: [],
      created_at: dependencies.now(),
    });
    return { runId: active.id, steer: true };
  }
  if (activeRuns.length > 0) return undefined;

  const sourceCredentials = new Set<string>();
  let sourceRunForValidation: AgentRunDto | undefined;
  for (const sourceRunId of new Set(batches.map((batch) => batch.run_id))) {
    const sourceRun = await store.get<AgentRunDto>(COLLECTION.runs, sourceRunId);
    if (!sourceRun) {
      throw new LocalContentError("生成批次缺少原运行，无法安全唤醒 Agent", 409, 59008);
    }
    sourceRunForValidation ??= sourceRun;
    const checkpoint = await loadAgentRunCheckpoint(store, sourceRunId);
    sourceCredentials.add(frozenRunCredential(sourceRun, checkpoint));
  }
  if (sourceCredentials.size !== 1) {
    throw new LocalContentError(
      "同一批生成结果来自不同冻结文字 Key，不能混合唤醒 Agent",
      409,
      59008,
    );
  }
  const sourceCredential = [...sourceCredentials][0]!;
  await validateRunCredentialForNewStep(
    store,
    dependencies,
    sourceRunForValidation!,
    sourceCredential,
    session.model_key,
    "watch-wake",
  );
  const wakeRunId = `wake:${session.id}:${batches.map((batch) => batch.batch_id).join("+")}`;
  const candidate: FrozenAgentRun = {
    id: wakeRunId,
    session_id: session.id,
    canvas_id: session.canvas_id,
    status: "queued",
    mode: session.mode,
    spent_credits: 0,
    context_tokens: 0,
    steps: 0,
    max_steps: 40,
    error_code: "",
    error_message: "",
    created_at: dependencies.now(),
    ended_at: null,
    credential_ref: sourceCredential,
  };
  let created = false;
  const run = await store.update<AgentRunDto>(COLLECTION.runs, wakeRunId, (current) => {
    if (current) return current;
    created = true;
    return candidate;
  });
  if (!run) return undefined;
  if (created) {
    await appendEvent(
      store,
      session,
      "tasks.settled",
      {
        batch_ids: batches.map((batch) => batch.batch_id),
        steer: false,
        tasks: taskSummary,
      },
      run.id,
      dependencies.now(),
    );
    await appendEvent(
      store,
      session,
      "run.status",
      { status: "queued", error: "" },
      run.id,
      dependencies.now(),
    );
    const running = await updateRun(store, run, { status: "running" });
    await appendEvent(
      store,
      session,
      "run.status",
      { status: "running", error: "" },
      run.id,
      dependencies.now(),
    );
    const controller = new AbortController();
    activeRunControllers.set(run.id, { controller });
    void launchAgentRun(
      store,
      dependencies,
      running,
      session,
      [{ role: "user", content: text }],
      [],
      session.model_key,
      sourceCredential,
      controller.signal,
      undefined,
      false,
    ).finally(() => activeRunControllers.delete(run.id));
  }
  return { runId: run.id, steer: false };
};

/** 对账并返回会话里是否还有打开中的生成批次。 */
const reconcileSessionWatches = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  session: AgentSessionDto,
  ownerUserId: string,
  signal?: AbortSignal,
): Promise<boolean> => {
  const watchDeps: ReconcileAgentWatchesDeps = {
    readTask: async (taskId, taskSignal) => {
      if (dependencies.currentUserId() !== ownerUserId) return undefined;
      if (dependencies.readTask) {
        return (await dependencies.readTask(store, taskId, taskSignal)) as TaskView | undefined;
      }
      return readGenerationTask(store, taskId, taskSignal);
    },
    deliver: (batches, text) =>
      deliverWatchBatch(store, dependencies, session, batches, text, ownerUserId),
    emit: (sessionId, runId, batch) =>
      sessionId === session.id
        ? appendWatchEvent(store, session, runId, batch, dependencies)
        : Promise.resolve(),
    now: dependencies.now,
  };
  return reconcileAgentWatches(store, session.id, watchDeps, signal);
};

/** 监听批次未结束时继续安排浏览器侧轮询。 */
const scheduleWatchReconcile = (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  session: AgentSessionDto,
  ownerUserId: string,
  signal?: AbortSignal,
): void => {
  const key = `${ownerUserId}:${session.id}`;
  if (scheduledWatchTimers.has(key)) return;
  const timer = setTimeout(async () => {
    scheduledWatchTimers.delete(key);
    if (dependencies.currentUserId() !== ownerUserId) return;
    try {
      const active = await reconcileSessionWatches(
        store,
        dependencies,
        session,
        ownerUserId,
        signal,
      );
      if (active) scheduleWatchReconcile(store, dependencies, session, ownerUserId, signal);
    } catch {
      if (dependencies.currentUserId() === ownerUserId && !signal?.aborted) {
        scheduleWatchReconcile(store, dependencies, session, ownerUserId, signal);
      }
    }
  }, dependencies.watchPollMs ?? 1_000);
  (
    timer as ReturnType<typeof setTimeout> & {
      unref?: () => void;
    }
  ).unref?.();
  scheduledWatchTimers.set(key, timer);
};

/**
 * 把没有活跃请求、且检查点超过租约的 queued/running 运行标为可继续的中断态。
 * GET 只做状态对账，不自动发起付费模型请求。
 */
const recoverOrphanedRuns = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  session: AgentSessionDto,
): Promise<void> => {
  const now = Date.parse(dependencies.now());
  const leaseMs = dependencies.runLeaseMs ?? 5 * 60 * 1000;
  const runs = (await listSessionRuns(store, session.id)).filter(
    (run) =>
      (run.status === "queued" || run.status === "running" || run.status === "recovering") &&
      !activeRunControllers.has(run.id),
  );
  for (const run of runs) {
    const checkpoint = await loadAgentRunCheckpoint(store, run.id);
    const lastSeen = Date.parse(checkpoint?.updated_at ?? run.created_at);
    if (Number.isFinite(lastSeen) && now - lastSeen < leaseMs) continue;
    const interrupted = await updateRun(store, run, {
      status: "interrupted",
      error_code: "LOCAL_RUN_INTERRUPTED",
      error_message: "本地运行在页面关闭或网络中断后停止，可从检查点继续",
      ended_at: dependencies.now(),
    });
    if (checkpoint) {
      await saveAgentRunCheckpoint(store, {
        ...checkpoint,
        state: "interrupted",
        updated_at: dependencies.now(),
      });
    }
    await appendEvent(
      store,
      session,
      "run.status",
      { status: interrupted.status, error: interrupted.error_message },
      run.id,
      dependencies.now(),
    );
  }
};

const listSessionEvents = async (
  store: LocalContentStore,
  sessionId: string,
): Promise<AgentEventDto[]> => {
  const rows = await store.list<AgentEventDto>(COLLECTION.events);
  return rows
    .map((row) => row.value)
    .filter((event) => event.session_id === sessionId)
    .sort((left, right) => left.seq - right.seq);
};

const listSessionRuns = async (
  store: LocalContentStore,
  sessionId: string,
): Promise<AgentRunDto[]> => {
  const rows = await store.list<AgentRunDto>(COLLECTION.runs);
  return rows
    .map((row) => row.value)
    .filter((run) => run.session_id === sessionId)
    .sort((left, right) => left.created_at.localeCompare(right.created_at));
};

const localConversationMessages = (events: AgentEventDto[]) =>
  events
    .flatMap((event) => {
      const text = stringField(event.data, "text").trim();
      if (!text) return [];
      if (event.type === "message.user" && recordOf(event.data)?.steer !== true)
        return [{ role: "user", content: text }];
      if (event.type === "message.done") return [{ role: "assistant", content: text }];
      return [];
    })
    .slice(-40);

const localCanvasSystem = async (canvasId: string, signal?: AbortSignal): Promise<string> => {
  if (!canvasId || canvasId === "0") return "";
  const { handleCanvasRequest } = await import("./canvas-routes");
  const response = await handleCanvasRequest({
    url: `/canvas/${encodeURIComponent(canvasId)}`,
    method: "get",
    signal,
  });
  const canvas = recordOf(response?.data);
  if (!canvas) return "";
  const context = JSON.stringify({
    id: stringField(canvas, "id"),
    title: stringField(canvas, "title"),
    revision: numberField(canvas, "revision"),
    payload_json: canvas.payload_json,
  });
  return context.length > 256_000
    ? `${context.slice(0, 256_000)}\n[画布上下文已截断，需要细节请调用 canvas_get_state]`
    : context;
};

const toolMeta: Record<string, { label: string; verb: string }> = {
  canvas_get_state: { label: "读取画布", verb: "读取" },
  canvas_apply_ops: { label: "修改画布", verb: "修改" },
  canvas_arrange: { label: "整理布局", verb: "整理" },
  model_list: { label: "查看可用模型", verb: "查模型" },
  generate_media: { label: "申请生成", verb: "生成" },
  task_get: { label: "查询任务", verb: "查任务" },
  canvas_inspect_image: { label: "查看图片", verb: "看图" },
};

const runtimeToolCalls = (result: Record<string, unknown> | undefined) =>
  arrayField(result, "tool_calls").flatMap((raw) => {
    const call = recordOf(raw);
    const id = stringField(call, "id");
    const name = stringField(call, "name");
    if (!id || !name) return [];
    const argumentsText = stringField(call, "arguments");
    let args: Record<string, unknown> = {};
    if (argumentsText) {
      try {
        args = recordOf(JSON.parse(argumentsText)) ?? {};
      } catch {
        args = {};
      }
    } else {
      args = recordOf(call?.arguments) ?? {};
    }
    return [{ id, name, arguments: argumentsText || JSON.stringify(args), args }];
  });

const mergedSignal = (left?: AbortSignal, right?: AbortSignal): AbortSignal | undefined => {
  if (!left) return right;
  if (!right) return left;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([left, right]);
  const controller = new AbortController();
  const abort = () => controller.abort();
  left.addEventListener("abort", abort, { once: true });
  right.addEventListener("abort", abort, { once: true });
  return controller.signal;
};

const listApprovals = async (
  store: LocalContentStore,
  runId: string,
): Promise<AgentApprovalDto[]> => {
  const rows = await store.list<AgentApprovalDto>(COLLECTION.approvals);
  return rows
    .map((row) => row.value)
    .filter((approval) => approval.run_id === runId)
    .sort((left, right) => left.expires_at.localeCompare(right.expires_at));
};

const listWatches = async (
  store: LocalContentStore,
  sessionId: string,
  activeOnly: boolean,
): Promise<AgentWatchBatchDto[]> => {
  const rows = await store.list<AgentWatchRecord>(COLLECTION.watches);
  return rows
    .map((row) => row.value)
    .filter((batch) => batch.session_id === sessionId)
    .filter((batch) => !activeOnly || batch.state === "waiting" || batch.state === "deliverable")
    .map(watchView);
};

const historyPage = (
  events: AgentEventDto[],
  before: number,
): { events: AgentEventDto[]; has_more: boolean } => {
  const eligible = before > 0 ? events.filter((event) => event.seq < before) : events;
  const page = eligible.slice(Math.max(0, eligible.length - HISTORY_PAGE_SIZE));
  const firstTurn = page.findIndex(
    (event) => event.type === "message.user" && recordOf(event.data)?.steer !== true,
  );
  return {
    events: firstTurn === 0 ? page : page.slice(Math.max(0, firstTurn)),
    has_more: page.length < eligible.length,
  };
};

const createSession = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  canvasId: string,
  request: LocalContentRequest,
  admin = false,
): Promise<AgentSessionDto> => {
  const data = recordOf(request.data) ?? {};
  const at = dependencies.now();
  const session: AgentSessionDto = {
    id: dependencies.newId(),
    canvas_id: admin ? "0" : canvasId,
    title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : DEFAULT_TITLE,
    mode: admin ? "admin" : agentMode(data.mode),
    model_key: typeof data.model_key === "string" ? data.model_key : "",
    last_seq: 0,
    created_at: at,
    updated_at: at,
  };
  await store.put(COLLECTION.sessions, session.id, session);
  return session;
};

const updateRun = async (
  store: LocalContentStore,
  run: AgentRunDto,
  patch: Partial<AgentRunDto>,
): Promise<AgentRunDto> => {
  const next = { ...run, ...patch };
  await store.put(COLLECTION.runs, run.id, next);
  return next;
};

const completeAgentRun = async (
  store: LocalContentStore,
  run: AgentRunDto,
  session: AgentSessionDto,
  runtimeResult: ReturnType<typeof readLocalRuntimeTask>,
  dependencies: AgentRouteDependencies,
): Promise<AgentRunDto> => {
  const text = runtimeText(runtimeResult.result);
  const status =
    !runtimeResult.status && text ? "succeeded" : runStatus(runtimeResult.status || "running");
  const credits = numberOrZero(runtimeResult.result?.credits);
  const contextTokens = numberOrZero(runtimeResult.result?.context_tokens);
  const error =
    status === "failed" ? stringField(runtimeResult.result, "error") || "模型任务失败" : "";
  const finishedAt = ACTIVE_RUN_STATUSES.includes(status) ? null : dependencies.now();
  let next = await updateRun(store, run, {
    status,
    spent_credits: credits || run.spent_credits,
    context_tokens: contextTokens || run.context_tokens,
    error_code: status === "failed" ? "LOCAL_RUNTIME_FAILED" : "",
    error_message: error,
    ended_at: finishedAt,
  });

  if (!ACTIVE_RUN_STATUSES.includes(status)) {
    if (credits || contextTokens) {
      await appendEvent(
        store,
        session,
        "run.usage",
        { spent_credits: next.spent_credits, context_tokens: next.context_tokens },
        run.id,
        finishedAt ?? dependencies.now(),
      );
    }
    if (text) {
      await appendEvent(
        store,
        session,
        "message.done",
        {
          text,
          tool_calls: [],
          partial: false,
          credits: next.spent_credits,
          estimated: false,
        },
        run.id,
        finishedAt ?? dependencies.now(),
      );
    }
    if (status === "succeeded" && session.title === DEFAULT_TITLE) {
      const title = text.split("\n")[0]?.trim().slice(0, 30) || session.title;
      if (title !== session.title) {
        const titled = await store.update<AgentSessionDto>(
          COLLECTION.sessions,
          session.id,
          (current) =>
            current
              ? {
                  ...current,
                  title,
                  updated_at: dependencies.now(),
                }
              : undefined,
        );
        if (titled) {
          await appendEvent(store, titled, "session.titled", { title }, null, dependencies.now());
        }
      }
    }
    if (
      status === "succeeded" ||
      status === "failed" ||
      status === "canceled" ||
      status === "timeout" ||
      status === "expired"
    ) {
      await clearAgentRunCheckpoint(store, run.id);
    }
  }

  await appendEvent(store, session, "run.status", { status, error }, run.id, dependencies.now());
  next = { ...next, status };
  return next;
};

/** 标记运行进入收尾窗口，阻止同一时刻把已结束生成插进即将结束的 run。 */
const finishAgentRun = async (
  store: LocalContentStore,
  run: AgentRunDto,
  session: AgentSessionDto,
  runtimeResult: ReturnType<typeof readLocalRuntimeTask>,
  dependencies: AgentRouteDependencies,
): Promise<AgentRunDto> => {
  finishingRunIds.add(run.id);
  try {
    return await completeAgentRun(store, run, session, runtimeResult, dependencies);
  } finally {
    finishingRunIds.delete(run.id);
  }
};

const numberOrZero = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

const saveLocalApproval = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  run: AgentRunDto,
  session: AgentSessionDto,
  approval: NonNullable<Awaited<ReturnType<typeof executeAgentTool>>["approval"]>,
  toolCallId: string,
): Promise<AgentApprovalDto> => {
  const quoteCredits = numberField(approval.payload, "quote_credits") ?? 0;
  const value = {
    id: dependencies.newId(),
    run_id: run.id,
    kind: approval.kind,
    status: "pending",
    payload: approval.payload,
    quote_credits: quoteCredits,
    decision: null,
    result: null,
    expires_at: new Date(Date.parse(dependencies.now()) + 24 * 60 * 60 * 1000).toISOString(),
    local_tool_call_id: toolCallId,
    ...(approval.local_generation && {
      local_generation: approval.local_generation,
    }),
  } as AgentApprovalDto;
  await store.put(COLLECTION.approvals, value.id, value);
  await appendEvent(
    store,
    session,
    "approval.created",
    value as unknown as Record<string, unknown>,
    run.id,
    dependencies.now(),
  );
  return value;
};

const runAgentLoop = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  run: AgentRunDto,
  session: AgentSessionDto,
  initialMessages: Array<Record<string, unknown>>,
  initialImages: string[],
  modelKey: string,
  credentialRef: string,
  signal: AbortSignal,
  checkpoint?: AgentRunCheckpoint,
  initialAttachmentIds: string[] = [],
): Promise<AgentRunDto> => {
  const frozenCredentialRef = credentialRef.trim();
  if (!frozenCredentialRef) {
    throw new LocalContentError("运行缺少冻结文字 Key，无法提交模型请求", 409, 59008);
  }
  const messages =
    checkpoint?.messages.map(
      (message) => stripInlineImageData(message) as Record<string, unknown>,
    ) ?? initialMessages.slice();
  let images = [...(checkpoint?.images ?? initialImages)];
  const attachmentIds = checkpoint?.attachment_ids ?? initialAttachmentIds;
  if (checkpoint && images.length === 0 && attachmentIds.length > 0) {
    images = await restoreAttachmentImages(store, attachmentIds);
  }
  let progress = run;
  let credits = checkpoint?.credits ?? 0;
  let contextTokens = checkpoint?.context_tokens ?? 0;
  const toolContext: AgentToolContext = {
    store,
    runId: run.id,
    canvasId: session.canvas_id,
    mode: run.mode,
    readNodes: new Set(),
  };
  const canvasContext = checkpoint
    ? ""
    : await dependencies.loadCanvasContext(session.canvas_id, signal);
  const system =
    checkpoint?.system ??
    [
      "你是华龙视频画布的本机 Agent。画布、会话、素材和任务历史都在浏览器。",
      "需要读取细节时用 canvas_get_state；修改已有节点前必须先读取。",
      "generate_media 只创建审批，用户批准后才通过本地任务适配器提交。",
      canvasContext && `以下是当前画布本地快照：\n${canvasContext}`,
    ]
      .filter(Boolean)
      .join("\n\n");

  const iterationLimit = Math.max(8, run.max_steps);
  let iteration = checkpoint?.iteration ?? 0;
  for (; iteration < iterationLimit; iteration += 1) {
    signal.throwIfAborted();
    await validateRunCredentialForNewStep(
      store,
      dependencies,
      run,
      frozenCredentialRef,
      modelKey,
      `step-${iteration}`,
    );
    const queued = (
      await store.list<{
        id?: string;
        run_id: string;
        text: string;
        attachments?: unknown;
      }>(COLLECTION.steers)
    ).filter((row) => row.value.run_id === run.id);
    const readSteerIds: string[] = [];
    for (const row of queued) {
      messages.push({ role: "user", content: row.value.text });
      const interjection = await localAttachmentContext(store, row.value.attachments);
      for (const document of interjection.documents) {
        messages.push({ role: "user", content: document });
      }
      images.push(...interjection.images);
      if (row.value.id) readSteerIds.push(row.value.id);
      await store.remove(COLLECTION.steers, row.id);
    }
    if (readSteerIds.length > 0) {
      await appendEvent(
        store,
        session,
        "steer.read",
        { ids: readSteerIds },
        run.id,
        dependencies.now(),
      );
    }
    await saveAgentRunCheckpoint(store, {
      version: 1,
      run_id: run.id,
      session_id: session.id,
      iteration,
      messages,
      images: [],
      attachment_ids: attachmentIds,
      model_key: modelKey,
      credential_ref: frozenCredentialRef,
      system,
      credits,
      context_tokens: contextTokens,
      state: "running",
      updated_at: dependencies.now(),
    });
    assertAgentRequestBudget({ system, messages, images });
    const raw = await dependencies.submitRuntimeTask(
      {
        action: "agent.chat",
        idempotency_key: `${run.id}:step:${iteration}`,
        credential_ref: frozenCredentialRef,
        payload: {
          run_id: run.id,
          session_id: session.id,
          canvas_id: session.canvas_id,
          mode: run.mode,
          model_key: modelKey,
          messages,
          system,
          images,
          tools: agentToolsForMode(run.mode),
        },
      },
      signal,
    );
    const task = readLocalRuntimeTask(raw);
    credits += numberOrZero(task.result?.credits);
    contextTokens = Math.max(contextTokens, numberOrZero(task.result?.context_tokens));
    if (task.status === "failed" || task.status === "canceled")
      return finishAgentRun(store, progress, session, task, dependencies);
    const text = runtimeText(task.result);
    const calls = runtimeToolCalls(task.result);
    if (calls.length === 0) {
      const lateSteers = (
        await store.list<{ id?: string; run_id: string }>(COLLECTION.steers)
      ).filter((row) => row.value.run_id === run.id);
      if (lateSteers.length > 0 && iteration + 1 < iterationLimit) continue;
      return finishAgentRun(
        store,
        progress,
        session,
        {
          ...task,
          result: {
            ...(task.result ?? {}),
            credits,
            context_tokens: contextTokens,
          },
        },
        dependencies,
      );
    }
    if (text) {
      await appendEvent(
        store,
        session,
        "message.done",
        {
          text,
          tool_calls: calls.map((call) => ({
            id: call.id,
            name: call.name,
            arguments: call.arguments,
          })),
          partial: false,
          credits: 0,
          estimated: false,
        },
        run.id,
        dependencies.now(),
      );
    }
    messages.push({
      role: "assistant",
      content: text,
      tool_calls: calls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      })),
    });
    images = [];
    for (const call of calls) {
      const meta = toolMeta[call.name] ?? { label: call.name, verb: "调用" };
      await appendEvent(
        store,
        session,
        "tool.start",
        {
          id: call.id,
          name: call.name,
          label: meta.label,
          verb: meta.verb,
        },
        run.id,
        dependencies.now(),
      );
      let toolResult;
      try {
        toolResult = await dependencies.executeTool(toolContext, call.name, call.args);
      } catch (error) {
        await appendEvent(
          store,
          session,
          "tool.end",
          {
            id: call.id,
            name: call.name,
            label: meta.label,
            verb: meta.verb,
            is_error: true,
            summary: errorMessage(error, "工具执行失败"),
          },
          run.id,
          dependencies.now(),
        );
        throw error;
      }
      let waitingApprovalId = "";
      if (toolResult.approval) {
        const savedApproval = await saveLocalApproval(
          store,
          dependencies,
          progress,
          session,
          toolResult.approval,
          call.id,
        );
        waitingApprovalId = savedApproval.id;
      }
      await appendEvent(
        store,
        session,
        "tool.end",
        {
          id: call.id,
          name: call.name,
          label: meta.label,
          verb: meta.verb,
          is_error: false,
          summary: toolResult.approval ? "等待用户确认" : toolResult.content.slice(0, 200),
        },
        run.id,
        dependencies.now(),
      );
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: toolResult.content,
      });
      if (toolResult.images) {
        images.push(...(await normalizeToolImageDataUrls(toolResult.images)));
      }
      progress = await updateRun(store, progress, {
        steps: progress.steps + 1,
        spent_credits: progress.spent_credits + credits,
        context_tokens: contextTokens,
      });
      credits = 0;
      if (toolResult.pause) {
        progress = await updateRun(store, progress, { status: "waiting_approval" });
        await saveAgentRunCheckpoint(store, {
          version: 1,
          run_id: run.id,
          session_id: session.id,
          iteration: iteration + 1,
          messages,
          images: [],
          attachment_ids: attachmentIds,
          model_key: modelKey,
          credential_ref: frozenCredentialRef,
          system,
          credits,
          context_tokens: contextTokens,
          approval_id: waitingApprovalId,
          state: "waiting_approval",
          updated_at: dependencies.now(),
        });
        await appendEvent(
          store,
          session,
          "run.status",
          { status: "waiting_approval", error: "" },
          run.id,
          dependencies.now(),
        );
        return progress;
      }
    }
  }
  const reason = `Agent 工具循环超过 ${iterationLimit} 轮，已暂停`;
  progress = await updateRun(store, progress, {
    status: "step_limit",
    error_message: reason,
    ended_at: dependencies.now(),
  });
  await saveAgentRunCheckpoint(store, {
    version: 1,
    run_id: run.id,
    session_id: session.id,
    iteration: iterationLimit,
    messages,
    images: [],
    attachment_ids: attachmentIds,
    model_key: modelKey,
    credential_ref: frozenCredentialRef,
    system,
    credits,
    context_tokens: contextTokens,
    state: "interrupted",
    updated_at: dependencies.now(),
  });
  await appendEvent(
    store,
    session,
    "run.status",
    { status: "step_limit", error: reason },
    run.id,
    dependencies.now(),
  );
  return progress;
};

/** 启动或续跑一轮运行，并把断线、崩溃和模型错误落成可恢复状态。 */
const launchAgentRun = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  run: AgentRunDto,
  session: AgentSessionDto,
  initialMessages: Array<Record<string, unknown>>,
  initialImages: string[],
  modelKey: string,
  credentialRef: string,
  signal?: AbortSignal,
  checkpoint?: AgentRunCheckpoint,
  throwOnError = true,
  initialAttachmentIds: string[] = [],
): Promise<AgentRunDto> => {
  try {
    const effectiveSignal = signal ?? new AbortController().signal;
    return await runAgentLoop(
      store,
      dependencies,
      run,
      session,
      initialMessages,
      initialImages,
      modelKey,
      credentialRef,
      effectiveSignal,
      checkpoint,
      initialAttachmentIds,
    );
  } catch (error) {
    const latest = await store.get<AgentRunDto>(COLLECTION.runs, run.id);
    if (activeRunControllers.get(run.id)?.controller.signal.aborted) {
      return latest ?? run;
    }
    if (latest && !isActiveRun(latest)) return latest;
    const interrupted = Boolean(signal?.aborted);
    const reason = interrupted
      ? "本地 Agent 请求已中断，可从持久检查点继续"
      : errorMessage(error, "本地 Agent 运行时不可用");
    const failed = await updateRun(store, latest ?? run, {
      status: interrupted ? "interrupted" : "failed",
      error_code: interrupted ? "LOCAL_RUN_INTERRUPTED" : "LOCAL_RUNTIME_UNAVAILABLE",
      error_message: reason,
      ended_at: dependencies.now(),
    });
    const savedCheckpoint = await loadAgentRunCheckpoint(store, run.id);
    if (savedCheckpoint) {
      await saveAgentRunCheckpoint(store, {
        ...savedCheckpoint,
        state: "interrupted",
        updated_at: dependencies.now(),
      });
    }
    await dropUnreadSteers(
      store,
      dependencies,
      session,
      run.id,
      interrupted ? "interrupted" : "failed",
    );
    await appendEvent(
      store,
      session,
      "run.status",
      { status: failed.status, error: reason },
      run.id,
      dependencies.now(),
    );
    if (throwOnError) throw error;
    return failed;
  }
};

const startRun = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  sessionId: string,
  request: LocalContentRequest,
): Promise<AgentRunDto> => {
  const session = await requireSession(store, sessionId);
  const data = recordOf(request.data) as Partial<StartAgentRunReq> | undefined;
  const message = typeof data?.message === "string" ? data.message.trim() : "";
  if (!message) fail("消息不能为空", 400, 60001);
  const active = (await store.list<AgentRunDto>(COLLECTION.runs))
    .map((row) => row.value)
    .find((run) => run.canvas_id === session.canvas_id && isActiveRun(run));
  if (active) fail("画布上已有运行中的 Agent", 409, 60002);

  const at = dependencies.now();
  const runId = dependencies.newId();
  const modelKey = data?.agent_model_key || session.model_key;
  const credentialRef = await resolveRuntimeCredentialRef(
    {
      action: "agent.chat",
      idempotency_key: `run-credential:${runId}`,
      payload: { model_key: modelKey },
      ...(data?.credential_ref ? { credential_ref: data.credential_ref } : {}),
    },
    dependencies.currentUserId() ?? "",
    store,
  );
  if (!credentialRef) {
    throw new LocalContentError("当前文字用途没有可冻结的 Key", 409, 59008);
  }
  const run: FrozenAgentRun = {
    id: runId,
    session_id: session.id,
    canvas_id: session.canvas_id,
    status: "queued",
    mode: agentMode(data?.mode, session.mode),
    spent_credits: 0,
    context_tokens: 0,
    steps: 0,
    max_steps: 40,
    error_code: "",
    error_message: "",
    created_at: at,
    ended_at: null,
    credential_ref: credentialRef,
  };
  await store.put(COLLECTION.runs, run.id, run);

  const attachments = attachmentViews(data?.attachments);
  await appendEvent(
    store,
    session,
    "message.user",
    {
      text: message,
      mode: run.mode,
      selection: data?.selection ?? [],
      ...(attachments && { attachments }),
      ...(data?.page_context && { page_context: data.page_context }),
    },
    run.id,
    at,
  );
  await appendEvent(store, session, "run.status", { status: "queued", error: "" }, run.id, at);
  const running = await updateRun(store, run, { status: "running" });
  await appendEvent(store, session, "run.status", { status: "running", error: "" }, run.id, at);
  const history = localConversationMessages(await listSessionEvents(store, session.id));
  const attachmentContext = await localAttachmentContext(store, data?.attachments);
  for (const document of attachmentContext.documents)
    history.push({ role: "user", content: document });
  const controller = new AbortController();
  activeRunControllers.set(run.id, { controller });
  const signal = mergedSignal(request.signal, controller.signal) as AbortSignal;
  try {
    return await launchAgentRun(
      store,
      dependencies,
      running,
      session,
      history,
      attachmentContext.images,
      modelKey,
      credentialRef,
      signal,
      undefined,
      true,
      attachmentContext.attachmentIds,
    );
  } finally {
    activeRunControllers.delete(run.id);
  }
};

const interjectRun = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  runId: string,
  request: LocalContentRequest,
): Promise<void> => {
  const run = await requireRun(store, runId);
  if (!isActiveRun(run)) fail("运行已经结束，不能插话", 409, 60013);
  const session = await requireSession(store, run.session_id);
  const data = recordOf(request.data) ?? {};
  const message = typeof data.message === "string" ? data.message.trim() : "";
  if (!message) fail("插话不能为空", 400, 60014);
  const id = dependencies.newId();
  await appendEvent(
    store,
    session,
    "message.user",
    {
      id,
      text: message,
      steer: true,
      ...(attachmentViews(data.attachments) && {
        attachments: attachmentViews(data.attachments),
      }),
    },
    run.id,
    dependencies.now(),
  );
  await store.put(COLLECTION.steers, id, {
    id,
    run_id: run.id,
    text: message,
    attachments: data.attachments ?? [],
    created_at: dependencies.now(),
  });
};

/** 运行终止时把未读插话明确标成 dropped。 */
const dropUnreadSteers = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  session: AgentSessionDto,
  runId: string,
  reason: string,
): Promise<void> => {
  const rows = (await store.list<{ id?: string; run_id: string }>(COLLECTION.steers)).filter(
    (row) => row.value.run_id === runId,
  );
  const ids = rows.flatMap((row) => (row.value.id ? [row.value.id] : []));
  await Promise.all(rows.map((row) => store.remove(COLLECTION.steers, row.id)));
  if (ids.length > 0) {
    await appendEvent(store, session, "steer.dropped", { ids, reason }, runId, dependencies.now());
  }
};

const cancelRun = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  runId: string,
): Promise<AgentRunDto> => {
  const run = await requireRun(store, runId);
  if (!isActiveRun(run)) return run;
  const session = await requireSession(store, run.session_id);
  activeRunControllers.get(run.id)?.controller.abort();
  await dropUnreadSteers(store, dependencies, session, run.id, "canceled");
  const canceled = await updateRun(store, run, {
    status: "canceled",
    ended_at: dependencies.now(),
  });
  await appendEvent(
    store,
    session,
    "run.status",
    { status: "canceled", error: "" },
    run.id,
    dependencies.now(),
  );
  return canceled;
};

const resumeRun = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  runId: string,
  request: LocalContentRequest,
): Promise<AgentRunDto> => {
  const run = await requireRun(store, runId);
  if (isActiveRun(run)) fail("运行仍在进行中", 409, 60017);
  if (!RESUMABLE_RUN_STATUSES.includes(run.status)) fail("当前运行状态不能继续", 409, 60017);
  const session = await requireSession(store, run.session_id);
  const checkpoint = await loadAgentRunCheckpoint(store, run.id);
  const credentialRef = frozenRunCredential(run, checkpoint);
  await validateRunCredentialForNewStep(
    store,
    dependencies,
    run,
    credentialRef,
    checkpoint?.model_key || session.model_key,
    "resume",
  );
  const queued = await updateRun(store, run, {
    status: "queued",
    error_code: "",
    error_message: "",
    ended_at: null,
    ...(run.status === "step_limit" && { max_steps: run.max_steps + 40 }),
  });
  await appendEvent(
    store,
    session,
    "run.status",
    { status: "queued", error: "", resumed: true },
    run.id,
    dependencies.now(),
  );
  const running = await updateRun(store, queued, { status: "running" });
  await appendEvent(
    store,
    session,
    "run.status",
    { status: "running", error: "" },
    run.id,
    dependencies.now(),
  );
  const history =
    checkpoint?.messages ?? localConversationMessages(await listSessionEvents(store, session.id));
  const continuation = stringField(request.data, "message").trim();
  if (continuation) history.push({ role: "user", content: continuation });
  const controller = new AbortController();
  activeRunControllers.set(run.id, { controller });
  const signal = mergedSignal(request.signal, controller.signal) as AbortSignal;
  try {
    return await launchAgentRun(
      store,
      dependencies,
      running,
      session,
      history,
      [],
      session.model_key,
      credentialRef,
      signal,
      checkpoint
        ? {
            ...checkpoint,
            messages: history,
            state: "running",
            updated_at: dependencies.now(),
          }
        : undefined,
    );
  } finally {
    activeRunControllers.delete(run.id);
  }
};

/** 审批决定后从持久检查点继续同一轮运行。 */
const continueAfterApproval = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  run: AgentRunDto,
  session: AgentSessionDto,
  message: string,
  signal?: AbortSignal,
): Promise<AgentRunDto> => {
  const checkpoint = await loadAgentRunCheckpoint(store, run.id);
  const credentialRef = frozenRunCredential(run, checkpoint);
  const modelKey = checkpoint?.model_key || session.model_key;
  await validateRunCredentialForNewStep(
    store,
    dependencies,
    run,
    credentialRef,
    modelKey,
    "approval-continue",
  );
  const messages =
    checkpoint?.messages.map((item) => ({ ...item })) ??
    localConversationMessages(await listSessionEvents(store, session.id));
  messages.push({ role: "user", content: message });
  const running = await updateRun(store, run, {
    status: "running",
    error_code: "",
    error_message: "",
    ended_at: null,
  });
  await appendEvent(
    store,
    session,
    "run.status",
    { status: "running", error: "" },
    run.id,
    dependencies.now(),
  );
  const controller = new AbortController();
  activeRunControllers.set(run.id, { controller });
  try {
    return await launchAgentRun(
      store,
      dependencies,
      running,
      session,
      messages,
      checkpoint?.images ?? [],
      modelKey,
      credentialRef,
      mergedSignal(signal, controller.signal) as AbortSignal,
      checkpoint
        ? {
            ...checkpoint,
            messages,
            state: "running",
            approval_id: undefined,
            updated_at: dependencies.now(),
          }
        : undefined,
    );
  } finally {
    activeRunControllers.delete(run.id);
  }
};

const decideApproval = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  approvalId: string,
  request: LocalContentRequest,
): Promise<AgentApprovalDto> => {
  const approval = await requireApproval(store, approvalId);
  if (approval.status !== "pending") fail("审批已经处理过", 409, 60018);
  const decision = recordOf(request.data) as Partial<DecideAgentApprovalReq> | undefined;
  if (!decision || (decision.decision !== "approve" && decision.decision !== "reject"))
    return fail("审批决定只能是 approve 或 reject", 400, 60019);
  const run = await requireRun(store, approval.run_id);
  if (
    (run.status !== "waiting_approval" && run.status !== "waiting_input") ||
    Date.parse(approval.expires_at) <= Date.parse(dependencies.now())
  ) {
    fail("审批已经处理或过期", 409, 60018);
  }
  const session = await requireSession(store, run.session_id);
  const ownerUserId = dependencies.currentUserId() ?? fail("请先登录后处理审批", 401, 59003);
  if (decision.decision === "approve") {
    const checkpoint = await loadAgentRunCheckpoint(store, run.id);
    const credentialRef = frozenRunCredential(run, checkpoint);
    await validateRunCredentialForNewStep(
      store,
      dependencies,
      run,
      credentialRef,
      checkpoint?.model_key || session.model_key,
      `approval-${approval.id}`,
    );
  }

  let nextStatus: AgentApprovalDto["status"];
  let approvalResult: Record<string, unknown> | null = null;
  let summary = "";
  let decisionMessage = "";
  if (decision.decision === "reject") {
    nextStatus = "rejected";
    summary = "已拒绝本轮操作。";
    decisionMessage = `用户拒绝了这次操作。${decision.answer ? `用户的说明：${decision.answer}` : ""}`;
  } else if (approval.kind === "generate") {
    const tasks = await dependencies.executeApprovedGeneration(
      store,
      run.id,
      approval,
      request.signal,
    );
    approvalResult = { tasks };
    summary = `已提交 ${tasks.length} 个生成任务。`;
    decisionMessage = `用户批准了生成，任务已提交：${tasks
      .map((task) => `${task.node_id}(${String(task.id)})`)
      .join("、")}`;
    nextStatus = "executed";
  } else if (approval.kind === "delete") {
    const result = await dependencies.executeApprovedCanvasDelete(
      {
        store,
        runId: run.id,
        canvasId: run.canvas_id,
        mode: run.mode,
        readNodes: new Set(),
        signal: request.signal,
      },
      run.id,
      approval,
    );
    approvalResult = result as unknown as Record<string, unknown>;
    summary = `已删除 ${result.node_ids.length} 个节点、${result.edge_ids.length} 条连线。`;
    decisionMessage = `画布删除已执行：${result.node_ids.length} 个节点，${result.edge_ids.length} 条连线。`;
    nextStatus = "executed";
  } else if (
    approval.kind === "edit" &&
    (Boolean(recordOf((approval as unknown as Record<string, unknown>).local_drama)) ||
      Boolean(recordOf(recordOf(approval.payload)?.local_drama)))
  ) {
    const result = await dependencies.executeApprovedDrama(
      {
        store,
        runId: run.id,
        canvasId: run.canvas_id,
        mode: run.mode,
        readNodes: new Set(),
        signal: request.signal,
      },
      run.id,
      approval,
    );
    approvalResult = recordOf(result) ?? { result };
    summary = "短剧修改已执行。";
    decisionMessage = "用户批准后，短剧修改已写入本地。";
    nextStatus = "executed";
  } else if (approval.kind === "ask") {
    nextStatus = "executed";
    summary = "已回答 Agent 的提问。";
    decisionMessage = `用户的回答：${decision.answer ?? ""}`;
  } else {
    nextStatus = "approved";
    summary = "已批准该操作。";
    decisionMessage = "用户批准了这次操作。";
  }

  const decided: AgentApprovalDto = {
    ...approval,
    status: nextStatus,
    decision: {
      ...(decision as unknown as Record<string, unknown>),
      decided_at: dependencies.now(),
    },
    result: approvalResult,
  };
  await store.put(COLLECTION.approvals, decided.id, decided);
  await appendEvent(
    store,
    session,
    "approval.decided",
    decided as unknown as Record<string, unknown>,
    run.id,
    dependencies.now(),
  );
  if (summary)
    await appendEvent(
      store,
      session,
      "message.done",
      {
        text: summary,
        tool_calls: [],
        partial: false,
        credits: 0,
        estimated: false,
      },
      run.id,
      dependencies.now(),
    );
  if (approval.kind === "generate") {
    const local = recordOf((approval as unknown as Record<string, unknown>).local_generation);
    const tasks = arrayField(approvalResult, "tasks") as TaskView[];
    if (local?.wait === true && tasks.length > 0) {
      await registerAgentWatch(store, session, approval, tasks, {
        emit: async (sessionId, runId, batch) => {
          if (sessionId === session.id) {
            await appendWatchEvent(store, session, runId, batch, dependencies);
          }
        },
        now: dependencies.now,
      });
      scheduleWatchReconcile(store, dependencies, session, ownerUserId);
    }
  }
  await continueAfterApproval(store, dependencies, run, session, decisionMessage, request.signal);
  return decided;
};

const writeFeedback = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  runId: string,
  request: LocalContentRequest,
): Promise<AgentFeedbackDto> => {
  const run = await requireRun(store, runId);
  if (isActiveRun(run)) fail("运行结束后才能评价", 409, 60020);
  const data = recordOf(request.data) as Partial<SetAgentFeedbackReq> | undefined;
  if (!data || (data.rating !== 1 && data.rating !== -1))
    return fail("评价只能是 1 或 -1", 400, 60021);
  const reasons = arrayField(request.data, "reasons").filter(
    (reason): reason is AgentFeedbackReason =>
      reason === "misread" ||
      reason === "wrong_edit" ||
      reason === "slow" ||
      reason === "bad_output" ||
      reason === "other",
  );
  const feedback: AgentFeedbackDto = {
    rating: data.rating,
    reasons,
    comment: typeof data.comment === "string" ? data.comment.slice(0, 500) : "",
  };
  await store.put(COLLECTION.feedback, runId, feedback);
  const session = await requireSession(store, run.session_id);
  await appendEvent(
    store,
    session,
    "feedback.set",
    { ...feedback, run_id: runId },
    runId,
    dependencies.now(),
  );
  return feedback;
};

const removeFeedback = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  runId: string,
): Promise<void> => {
  const run = await requireRun(store, runId);
  await store.remove(COLLECTION.feedback, runId);
  const session = await requireSession(store, run.session_id);
  await appendEvent(
    store,
    session,
    "feedback.cleared",
    { run_id: runId },
    runId,
    dependencies.now(),
  );
};

const cancelWatches = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  sessionId: string,
): Promise<AgentWatchBatchDto[]> => {
  const session = await requireSession(store, sessionId);
  const ownerUserId = dependencies.currentUserId() ?? "";
  const canceled = await cancelAgentWatchBatches(store, sessionId, async (id, runId, batch) => {
    if (id === session.id) {
      await appendWatchEvent(store, session, runId, batch, dependencies);
    }
  });
  const timerKey = `${ownerUserId}:${sessionId}`;
  const timer = scheduledWatchTimers.get(timerKey);
  if (timer) clearTimeout(timer);
  scheduledWatchTimers.delete(timerKey);
  return canceled;
};

const routeSessions = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
): Promise<ReturnType<typeof localResponse> | undefined> => {
  if (parts[0] === "canvas" && parts[2] === "agent" && parts[3] === "sessions") {
    if (parts.length !== 4) return undefined;
    const canvasId = parts[1] ?? "";
    if (request.method === "get") {
      const rows = await store.list<AgentSessionDto>(COLLECTION.sessions);
      return localResponse(
        rows
          .filter((row) => row.value.canvas_id === canvasId)
          .sort(newestUpdatedFirst)
          .map((row) => row.value),
      );
    }
    if (request.method === "post")
      return localResponse(await createSession(store, dependencies, canvasId, request));
  }
  if (parts[0] === "admin" && parts[1] === "assistant" && parts[2] === "sessions") {
    if (request.method === "get") {
      const rows = await store.list<AgentSessionDto>(COLLECTION.sessions);
      return localResponse(
        rows
          .filter((row) => row.value.mode === "admin")
          .sort(newestUpdatedFirst)
          .map((row) => row.value),
      );
    }
    if (request.method === "post")
      return localResponse(await createSession(store, dependencies, "0", request, true));
  }
  return undefined;
};

const routeSessionActions = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
): Promise<ReturnType<typeof localResponse> | undefined> => {
  if (parts[0] !== "agent" || parts[1] !== "sessions") return undefined;
  const sessionId = parts[2] ?? "";
  if (parts.length === 3) {
    if (request.method === "patch") {
      const session = await requireSession(store, sessionId);
      const title = stringField(request.data, "title").trim();
      if (!title) fail("会话标题不能为空", 400, 60022);
      const next = { ...session, title, updated_at: dependencies.now() };
      await store.put(COLLECTION.sessions, sessionId, next);
      return localResponse(undefined);
    }
    if (request.method === "delete") {
      await requireSession(store, sessionId);
      const [events, runs, approvals, watches, feedback, steers, runtimeTasks] = await Promise.all([
        store.list<AgentEventDto>(COLLECTION.events),
        store.list<AgentRunDto>(COLLECTION.runs),
        store.list<AgentApprovalDto>(COLLECTION.approvals),
        store.list<AgentWatchRecord>(COLLECTION.watches),
        store.list<AgentFeedbackDto>(COLLECTION.feedback),
        store.list<{ run_id: string }>(COLLECTION.steers),
        store.list<AgentRunCheckpoint>(COLLECTION.runtimeTasks),
      ]);
      const runIds = new Set(
        runs.filter((row) => row.value.session_id === sessionId).map((row) => row.value.id),
      );
      await Promise.all([
        ...events
          .filter((row) => row.value.session_id === sessionId)
          .map((row) => store.remove(COLLECTION.events, row.id)),
        ...runs
          .filter((row) => row.value.session_id === sessionId)
          .map((row) => store.remove(COLLECTION.runs, row.id)),
        ...approvals
          .filter((row) => runIds.has(row.value.run_id))
          .map((row) => store.remove(COLLECTION.approvals, row.id)),
        ...watches
          .filter((row) => row.value.session_id === sessionId)
          .map((row) => store.remove(COLLECTION.watches, row.id)),
        ...feedback
          .filter((row) => runIds.has(row.id))
          .map((row) => store.remove(COLLECTION.feedback, row.id)),
        ...steers
          .filter((row) => runIds.has(row.value.run_id))
          .map((row) => store.remove(COLLECTION.steers, row.id)),
        ...runtimeTasks
          .filter((row) => runIds.has(row.value.run_id))
          .map((row) => store.remove(COLLECTION.runtimeTasks, row.id)),
        store.remove(COLLECTION.sessions, sessionId),
      ]);
      const ownerUserId = dependencies.currentUserId() ?? "";
      const timer = scheduledWatchTimers.get(`${ownerUserId}:${sessionId}`);
      if (timer) clearTimeout(timer);
      scheduledWatchTimers.delete(`${ownerUserId}:${sessionId}`);
      return localResponse(undefined);
    }
  }
  if (parts.length === 4 && parts[3] === "events" && request.method === "get") {
    await requireSession(store, sessionId);
    const after = queryNumber(request, "after");
    const events = await listSessionEvents(store, sessionId);
    return localResponse(events.filter((event) => event.seq > after).slice(0, EVENT_PAGE_SIZE));
  }
  if (parts.length === 4 && parts[3] === "history" && request.method === "get") {
    const session = await requireSession(store, sessionId);
    await recoverOrphanedRuns(store, dependencies, session);
    return localResponse(
      historyPage(await listSessionEvents(store, sessionId), queryNumber(request, "before")),
    );
  }
  if (parts.length === 4 && parts[3] === "runs" && request.method === "post")
    return localResponse(await startRun(store, dependencies, sessionId, request));
  if (parts.length === 4 && parts[3] === "watches" && request.method === "get") {
    const session = await requireSession(store, sessionId);
    const ownerUserId = dependencies.currentUserId() ?? "";
    const active = await reconcileSessionWatches(
      store,
      dependencies,
      session,
      ownerUserId,
      request.signal,
    );
    if (active) {
      scheduleWatchReconcile(store, dependencies, session, ownerUserId);
    }
    return localResponse({ items: await listWatches(store, sessionId, true) });
  }
  if (
    parts.length === 5 &&
    parts[3] === "watches" &&
    parts[4] === "cancel" &&
    request.method === "post"
  ) {
    return localResponse({ items: await cancelWatches(store, dependencies, sessionId) });
  }
  return undefined;
};

const routeRunActions = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
): Promise<ReturnType<typeof localResponse> | undefined> => {
  if (parts[0] !== "agent" || parts[1] !== "runs") return undefined;
  const runId = parts[2] ?? "";
  if (parts.length === 4 && parts[3] === "interject" && request.method === "post") {
    await interjectRun(store, dependencies, runId, request);
    return localResponse(undefined);
  }
  if (parts.length === 4 && parts[3] === "cancel" && request.method === "post")
    return localResponse(await cancelRun(store, dependencies, runId));
  if (parts.length === 4 && parts[3] === "resume" && request.method === "post")
    return localResponse(await resumeRun(store, dependencies, runId, request));
  if (parts.length === 4 && parts[3] === "undo" && request.method === "post") {
    const run = await requireRun(store, runId);
    const approvals = await listApprovals(store, run.id);
    const editable = approvals.filter((approval) => approval.status === "approved");
    if (editable.length > 0) {
      throw new LocalContentError(
        "本地画布撤销需由本地画布处理器执行，当前请求未携带画布操作",
        501,
        59002,
      );
    }
    return localResponse({ reverted: 0, skipped: [], revision: 0 });
  }
  if (parts.length === 4 && parts[3] === "feedback") {
    if (request.method === "put")
      return localResponse(await writeFeedback(store, dependencies, runId, request));
    if (request.method === "delete") {
      await removeFeedback(store, dependencies, runId);
      return localResponse(undefined);
    }
  }
  return undefined;
};

const routeApprovalActions = async (
  store: LocalContentStore,
  dependencies: AgentRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
): Promise<ReturnType<typeof localResponse> | undefined> => {
  if (
    parts[0] === "agent" &&
    parts[1] === "approvals" &&
    parts[3] === "decision" &&
    request.method === "post"
  ) {
    return localResponse(await decideApproval(store, dependencies, parts[2] ?? "", request));
  }
  return undefined;
};

/**
 * 创建可注入的 Agent 本地请求处理器。
 * @param dependencies 存储、ID、时钟和无历史模型任务边界
 * @returns 与总分流兼容的本地处理器
 */
export const createAgentRequestHandler = (
  dependencies: AgentRouteDependencies = defaultDependencies,
): LocalContentHandler => {
  return async (request) => {
    const userId = dependencies.currentUserId();
    if (!userId) throw new LocalContentError("请先登录后使用 Agent", 401, 59003);
    const assertSameUser = () => {
      if (dependencies.currentUserId() !== userId) {
        throw new LocalContentError(
          "登录账号已变化，已停止本次 Agent 请求，请重新提交",
          401,
          59003,
        );
      }
    };
    const scopedDependencies: AgentRouteDependencies = {
      ...dependencies,
      submitRuntimeTask: (task, signal) => {
        assertSameUser();
        return dependencies.submitRuntimeTask(task, signal, userId);
      },
      executeTool: (context, name, args) => {
        assertSameUser();
        return dependencies.executeTool(context, name, args);
      },
      executeApprovedGeneration: (store, runId, approval, signal) => {
        assertSameUser();
        return dependencies.executeApprovedGeneration(store, runId, approval, signal);
      },
      executeApprovedCanvasDelete: (context, runId, approval) => {
        assertSameUser();
        return dependencies.executeApprovedCanvasDelete(context, runId, approval);
      },
      executeApprovedDrama: (context, runId, approval) => {
        assertSameUser();
        return dependencies.executeApprovedDrama(context, runId, approval);
      },
      loadCanvasContext: (canvasId, signal) => {
        assertSameUser();
        return dependencies.loadCanvasContext(canvasId, signal);
      },
    };
    const parts = pathParts(request.url);
    if (parts[0] === "agent" && (parts[1] === "models" || parts[1] === "skills")) return undefined;
    const store = scopedDependencies.getStore();
    assertSameUser();
    return (
      (await routeSessions(store, scopedDependencies, request, parts)) ??
      (await routeSessionActions(store, scopedDependencies, request, parts)) ??
      (await routeRunActions(store, scopedDependencies, request, parts)) ??
      (await routeApprovalActions(store, scopedDependencies, request, parts))
    );
  };
};

/** 处理会话、历史、运行、审批和评价的本地读写。 */
export const handleAgentRequest = createAgentRequestHandler();
