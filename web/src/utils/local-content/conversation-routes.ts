import type { GenerateKind, RecordSubmitErrorDto } from "@/api/conversation/type";
import type { TaskView } from "@/api/generation-task/type";
import { getCurrentUserId } from "@/utils/storage/user-id";
import { LocalContentError } from "./errors";
import type {
  LocalContentHandler,
  LocalContentRequest,
  LocalContentResponse,
} from "./routes-types";
import {
  CONVERSATION_LIMIT_CODE,
  CONVERSATION_NOT_FOUND_CODE,
  INVALID_PARAMS_CODE,
  LOCAL_CONVERSATION_COLLECTION,
  LOCAL_CONVERSATION_RECORD_COLLECTION,
  LOCAL_CONVERSATION_SUBMISSION_COLLECTION,
  LOCAL_TASK_COLLECTION,
  RECORD_NOT_FOUND_CODE,
  booleanQuery,
  compareLocalIdsDesc,
  integerQuery,
  isRecord,
  queryValue,
  requestObject,
  routePath,
  throwIfAborted,
} from "./route-helpers";
import { getLocalContentStore, newLocalId, normalizeLocalReferences } from "./store";

/** 当前用户首页会话的本地存储。 */
type ConversationStore = Awaited<ReturnType<typeof getLocalContentStore>>;

/** 后端对话原始 DTO。 */
interface BackendConversationDto {
  /** 对话 ID。 */
  id: string;
  /** 对话标题。 */
  title: string;
  /** 记录条数。 */
  record_count: number;
  /** 最近一条记录的时间。 */
  last_record_at: string | null;
  /** 是否有进行中的任务。 */
  active: boolean;
  /** 创建时间。 */
  created_at: string;
}

/** 后端记录原始 DTO。 */
interface BackendConversationRecordDto {
  /** 记录 ID。 */
  id: string;
  /** 所属对话 ID。 */
  conversation_id: string;
  /** 生成种类。 */
  kind: GenerateKind;
  /** 模型 key。 */
  model_id: string;
  /** 提示词。 */
  prompt: string;
  /** 提交时的完整输入快照。 */
  input: Record<string, unknown>;
  /** 生成数量。 */
  count: number;
  /** 逐格任务快照。 */
  tasks: Array<TaskView | null>;
  /** 逐格提交失败原因。 */
  submit_errors: RecordSubmitErrorDto[];
  /** 提交时冻结的积分。 */
  quote_credits: number;
  /** 创建时间。 */
  created_at: string;
}

/** 带本地幂等键的记录。 */
interface StoredConversationRecord extends BackendConversationRecordDto {
  /** 本地提交幂等键。 */
  __local_idempotency_key?: string;
  /** 两阶段提交状态；旧记录缺省视为已提交。 */
  __local_submission_state?: "pending" | "submitted";
  /** 完成提交后恢复会话所需的标题。 */
  __local_conversation_title?: string;
}

/** 幂等键到本地记录 ID 的原子索引。 */
interface ConversationSubmissionMarker {
  /** 本次提交固定使用的本地记录 ID。 */
  record_id: string;
}

/** 本地任务集合中的当前任务快照。 */
interface StoredTaskSnapshot extends TaskView {
  /** task handler 保留在本机、不对外返回的输入快照。 */
  input?: Record<string, unknown>;
}

/** 本地任务集合按任务 ID 和节点 ID 建立的索引。 */
interface TaskSnapshotIndex {
  /** 按任务 ID 索引，合并记录快照时使用。 */
  byId: Map<string, StoredTaskSnapshot>;
  /** 按节点 ID 分组，恢复 pending 记录时使用。 */
  byNode: Map<string, StoredTaskSnapshot[]>;
}

/** 后端记录分页 DTO。 */
interface BackendRecordPageDto {
  /** 当前页记录。 */
  items: BackendConversationRecordDto[];
  /** 下一页游标。 */
  next: string | null;
}

/** 后端生成提交结果 DTO。 */
interface BackendSubmitResultDto {
  /** 记录所在对话 ID。 */
  conversation_id: string;
  /** 新建记录。 */
  record: BackendConversationRecordDto;
}

/** task handler 返回的一格提交结果。 */
interface BackendTaskItemDto {
  /** 本格绑定的任务节点 ID。 */
  node_id: string;
  /** 创建成功的任务快照。 */
  task?: TaskView;
  /** 单格提交失败原因。 */
  error?: {
    /** HTTP 状态。 */
    status: number;
    /** 业务错误码。 */
    code: number;
    /** 用户可见文案。 */
    message: string;
  };
}

/** 已校验的生成提交请求。 */
export interface SubmitConversationRecordInput {
  /** 生成种类。 */
  kind: GenerateKind;
  /** 模型 key。 */
  model_id: string;
  /** 提示词。 */
  prompt: string;
  /** 完整输入快照。 */
  input: Record<string, unknown>;
  /** 生成数量。 */
  count: number;
  /** 新建对话时可使用的标题。 */
  title?: string;
}

/** 首页会话处理器的可选接线。 */
export interface ConversationRouteOptions {
  /** 原 /generation-tasks 形状的 task handler；由它统一映射到 /local-runtime/tasks。 */
  taskHandler?: LocalContentHandler;
}

/** 首页会话路由匹配结果。 */
type ConversationRoute =
  /** 会话集合。 */
  | { type: "collection" }
  /** 单段会话。 */
  | { type: "conversation"; id: string }
  /** 会话记录集合。 */
  | { type: "records"; conversationId: string }
  /** 单条记录。 */
  | { type: "record"; conversationId: string; recordId: string };

/** 终态任务状态；其余状态都让会话显示为进行中。 */
const TERMINAL_TASK_STATUSES = new Set(["succeeded", "failed", "canceled", "expired"]);

/** 本地待恢复格子的稳定错误码。 */
const PENDING_TASK_RETRY_CODE = 59007;

/**
 * 确认异步任务边界仍属于发起操作时的账号。
 * @param capturedUserId 处理请求开始时捕获的账号
 */
const assertSameUser = (capturedUserId: string): void => {
  if (!capturedUserId || getCurrentUserId() !== capturedUserId) {
    throw new LocalContentError("登录账号已变化，请重新提交", 401, 59002);
  }
};

/**
 * 匹配首页会话路径。
 * @param request 本地内容请求
 * @returns 路由或 undefined
 */
const matchConversationRoute = (request: LocalContentRequest): ConversationRoute | undefined => {
  const path = routePath(request);
  if (path === "/conversations") return { type: "collection" };

  const record = /^\/conversations\/([^/]+)\/records\/([^/]+)$/.exec(path);
  if (record) {
    return {
      type: "record",
      conversationId: decodeURIComponent(record[1]),
      recordId: decodeURIComponent(record[2]),
    };
  }

  const records = /^\/conversations\/([^/]+)\/records$/.exec(path);
  if (records) {
    return {
      type: "records",
      conversationId: decodeURIComponent(records[1]),
    };
  }

  const conversation = /^\/conversations\/([^/]+)$/.exec(path);
  if (conversation) {
    return {
      type: "conversation",
      id: decodeURIComponent(conversation[1]),
    };
  }
  return undefined;
};

/**
 * 校验并规范化对话标题。
 * @param value 原始标题
 * @param fallback 空标题时的默认值
 * @returns 规范标题
 */
const conversationTitle = (value: unknown, fallback: string): string => {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") {
    throw new LocalContentError("标题格式错误", 400, INVALID_PARAMS_CODE);
  }
  const title = value.trim();
  if (!title) return fallback;
  if (Array.from(title).length > 50) {
    throw new LocalContentError("标题最长 50 个字", 400, INVALID_PARAMS_CODE);
  }
  return title;
};

/**
 * 按提示词生成新对话标题。
 * @param title 显式标题
 * @param prompt 提示词
 * @returns 新对话标题
 */
const submittedConversationTitle = (title: unknown, prompt: string): string => {
  if (typeof title === "string" && title.trim()) {
    return conversationTitle(title, "新对话");
  }
  const compactPrompt = prompt.trim().replace(/\s+/gu, " ");
  return compactPrompt ? Array.from(compactPrompt).slice(0, 16).join("") : "新对话";
};

/**
 * 判断任务是否仍在运行。
 * @param task 任务快照
 * @returns 是否进行中
 */
const isActiveTask = (task: TaskView | null): task is TaskView =>
  task !== null && !TERMINAL_TASK_STATUSES.has(task.status);

/**
 * 由本地记录推导对话列表视图。
 * @param conversation 存储的对话
 * @param records 该对话的全部记录
 * @returns 后端对话 DTO
 */
const conversationView = (
  conversation: BackendConversationDto,
  records: BackendConversationRecordDto[],
): BackendConversationDto => {
  const lastRecordAt =
    records
      .map((record) => record.created_at)
      .sort((left, right) => right.localeCompare(left))[0] ?? null;
  return {
    ...conversation,
    record_count: records.length,
    last_record_at: lastRecordAt,
    active: records.some((record) => record.tasks.some(isActiveTask)),
  };
};

/**
 * 移除仅用于本地去重的内部字段。
 * @param record 存储记录
 * @returns 后端原始记录 DTO
 */
const publicRecord = (record: StoredConversationRecord): BackendConversationRecordDto => {
  const result = { ...record };
  delete result.__local_idempotency_key;
  delete result.__local_submission_state;
  delete result.__local_conversation_title;
  return result;
};

/**
 * 判断记录是否仍处于两阶段提交的未完成阶段。
 * @param record 存储记录
 * @returns 是否应暂时隐藏
 */
const isPendingRecord = (record: StoredConversationRecord): boolean =>
  record.__local_submission_state === "pending";

/**
 * 读取全部本地记录。
 * @param store 当前账号存储
 * @returns 记录值列表
 */
const allRecords = async (store: ConversationStore): Promise<StoredConversationRecord[]> => {
  const rows = await store.list<StoredConversationRecord>(LOCAL_CONVERSATION_RECORD_COLLECTION);
  return rows.map((row) => row.value);
};

/**
 * 读取本地任务集合的当前快照，并按任务 ID、节点 ID 建索引。
 * @param store 当前账号存储
 * @returns 任务当前快照索引
 */
const taskSnapshotIndex = async (store: ConversationStore): Promise<TaskSnapshotIndex> => {
  const rows = await store.list<StoredTaskSnapshot>(LOCAL_TASK_COLLECTION);
  const byId = new Map<string, StoredTaskSnapshot>();
  const byNode = new Map<string, StoredTaskSnapshot[]>();
  for (const row of rows) {
    const task = row.value;
    byId.set(String(task.id), task);
    const nodeTasks = byNode.get(task.node_id) ?? [];
    nodeTasks.push(task);
    nodeTasks.sort((left, right) => right.created_at.localeCompare(left.created_at));
    byNode.set(task.node_id, nodeTasks);
  }
  return { byId, byNode };
};

/**
 * 把记录里的任务初始快照替换成本地任务集合的当前状态。
 * @param record 记录
 * @param tasksById 当前任务快照
 * @returns 合并后的记录
 */
const mergeCurrentTasks = (
  record: StoredConversationRecord,
  tasksById: Map<string, StoredTaskSnapshot>,
): StoredConversationRecord => ({
  ...record,
  tasks: record.tasks.map((task) => {
    if (!task) return null;
    const current = tasksById.get(String(task.id));
    if (!current) return task;
    const { input: _input, ...currentTask } = current;
    return currentTask;
  }),
});

/**
 * 用本地 tasks 集合恢复一条 pending skeleton；只读匹配，不触发任何付费提交。
 * @param record pending 记录
 * @param index 本地任务索引
 * @returns 可供展示并回写的记录
 */
const recoverPendingRecord = (
  record: StoredConversationRecord,
  index: TaskSnapshotIndex,
): StoredConversationRecord => {
  const nodeIds = conversationNodeIds(record.id, record.count);
  const tasks = nodeIds.map((nodeId) => index.byNode.get(nodeId)?.[0] ?? null);
  const submitErrors: RecordSubmitErrorDto[] = [];
  for (const [slot, task] of tasks.entries()) {
    if (task) continue;
    submitErrors.push({
      index: slot,
      status: 409,
      code: PENDING_TASK_RETRY_CODE,
      message: "任务尚未受理或状态待恢复，请重试；系统不会自动重复扣费提交",
    });
  }
  return {
    ...record,
    tasks,
    submit_errors: submitErrors,
    quote_credits: tasks.reduce((total, task) => total + (task?.credits ?? 0), 0),
    __local_submission_state: tasks.every((task) => task !== null) ? "submitted" : "pending",
  };
};

/**
 * 回写 pending 恢复结果，并补齐任务已受理但会话尚未落盘的记录。
 * @param store 当前账号存储
 * @param records 待检查记录
 * @param index 本地任务索引
 * @returns 可见记录
 */
const recoverPendingRecords = async (
  store: ConversationStore,
  records: StoredConversationRecord[],
  index: TaskSnapshotIndex,
): Promise<StoredConversationRecord[]> => {
  const recovered: StoredConversationRecord[] = [];
  for (const stored of records) {
    if (!isPendingRecord(stored)) {
      recovered.push(stored);
      continue;
    }
    const updated =
      (await store.update<StoredConversationRecord>(
        LOCAL_CONVERSATION_RECORD_COLLECTION,
        stored.id,
        (current) =>
          current && isPendingRecord(current) ? recoverPendingRecord(current, index) : current,
      )) ?? stored;
    await ensureConversationForRecord(store, updated);
    recovered.push(updated);
  }
  return recovered;
};

/**
 * 列出对话。
 * @param store 当前账号存储
 * @returns 后端对话 DTO 列表
 */
const listConversations = async (store: ConversationStore): Promise<BackendConversationDto[]> => {
  const [storedRecords, index] = await Promise.all([allRecords(store), taskSnapshotIndex(store)]);
  const records = await recoverPendingRecords(store, storedRecords, index);
  const rows = await store.list<BackendConversationDto>(LOCAL_CONVERSATION_COLLECTION);
  const recordsByConversation = new Map<string, BackendConversationRecordDto[]>();
  for (const stored of records) {
    const record = mergeCurrentTasks(stored, index.byId);
    const group = recordsByConversation.get(record.conversation_id) ?? [];
    group.push(record);
    recordsByConversation.set(record.conversation_id, group);
  }
  return rows
    .map((row) => conversationView(row.value, recordsByConversation.get(row.value.id) ?? []))
    .sort((left, right) => {
      const leftTime = left.last_record_at ?? left.created_at;
      const rightTime = right.last_record_at ?? right.created_at;
      return rightTime.localeCompare(leftTime) || compareLocalIdsDesc(left.id, right.id);
    });
};

/**
 * 读取一段对话，不存在时抛标准错误。
 * @param id 对话 ID
 * @param store 当前账号存储
 * @returns 存储的对话
 */
const requireConversation = async (
  id: string,
  store: ConversationStore,
): Promise<BackendConversationDto> => {
  const conversation = await store.get<BackendConversationDto>(LOCAL_CONVERSATION_COLLECTION, id);
  if (!conversation) {
    throw new LocalContentError("对话不存在", 404, CONVERSATION_NOT_FOUND_CODE);
  }
  return conversation;
};

/**
 * 新建对话。
 * @param request 本地内容请求
 * @param store 当前账号存储
 * @returns 后端对话 DTO
 */
const createConversation = async (
  request: LocalContentRequest,
  store: ConversationStore,
): Promise<BackendConversationDto> => {
  const rows = await store.list<BackendConversationDto>(LOCAL_CONVERSATION_COLLECTION);
  if (rows.length >= 200) {
    throw new LocalContentError(
      "对话数量已达上限，请先删除不用的对话",
      409,
      CONVERSATION_LIMIT_CODE,
    );
  }
  const body = request.data === undefined ? {} : requestObject(request.data);
  const conversation: BackendConversationDto = {
    id: newLocalId(),
    title: conversationTitle(body.title, "新对话"),
    record_count: 0,
    last_record_at: null,
    active: false,
    created_at: new Date().toISOString(),
  };
  await store.put(LOCAL_CONVERSATION_COLLECTION, conversation.id, conversation);
  return conversation;
};

/**
 * 重命名对话。
 * @param request 本地内容请求
 * @param id 对话 ID
 * @param store 当前账号存储
 */
const renameConversation = async (
  request: LocalContentRequest,
  id: string,
  store: ConversationStore,
): Promise<void> => {
  const body = requestObject(request.data);
  if (typeof body.title !== "string" || !body.title.trim()) {
    throw new LocalContentError("标题不能为空", 400, INVALID_PARAMS_CODE);
  }
  const title = conversationTitle(body.title, "新对话");
  const updated = await store.update<BackendConversationDto>(
    LOCAL_CONVERSATION_COLLECTION,
    id,
    (current) => (current ? { ...current, title } : undefined),
  );
  if (!updated) {
    throw new LocalContentError("对话不存在", 404, CONVERSATION_NOT_FOUND_CODE);
  }
};

/**
 * 删除对话及其本地记录。
 * @param id 对话 ID
 * @param store 当前账号存储
 */
const deleteConversation = async (id: string, store: ConversationStore): Promise<void> => {
  await requireConversation(id, store);
  const records = await allRecords(store);
  await Promise.all(
    records
      .filter((record) => record.conversation_id === id)
      .flatMap((record) => [
        store.remove(LOCAL_CONVERSATION_RECORD_COLLECTION, record.id),
        ...(record.__local_idempotency_key
          ? [store.remove(LOCAL_CONVERSATION_SUBMISSION_COLLECTION, record.__local_idempotency_key)]
          : []),
      ]),
  );
  await store.remove(LOCAL_CONVERSATION_COLLECTION, id);
};

/**
 * 分页读取对话记录。
 * @param request 本地内容请求
 * @param conversationId 对话 ID
 * @param store 当前账号存储
 * @returns 后端记录分页 DTO
 */
const listConversationRecords = async (
  request: LocalContentRequest,
  conversationId: string,
  store: ConversationStore,
): Promise<BackendRecordPageDto> => {
  const rawLimit = integerQuery(queryValue(request, "limit"), 20, "条数");
  const limit = rawLimit < 1 ? 20 : Math.min(50, rawLimit);
  const rawBefore = queryValue(request, "before");
  if (rawBefore !== undefined && typeof rawBefore !== "string") {
    throw new LocalContentError("游标格式错误", 400, INVALID_PARAMS_CODE);
  }
  const [storedRecords, index] = await Promise.all([allRecords(store), taskSnapshotIndex(store)]);
  const records = (
    await recoverPendingRecords(
      store,
      storedRecords.filter((record) => record.conversation_id === conversationId),
      index,
    )
  ).sort(
    (left, right) =>
      right.created_at.localeCompare(left.created_at) || compareLocalIdsDesc(left.id, right.id),
  );
  await requireConversation(conversationId, store);
  const cursorIndex = rawBefore ? records.findIndex((record) => record.id === rawBefore) : -1;
  if (rawBefore && cursorIndex < 0) {
    throw new LocalContentError("游标格式错误", 400, INVALID_PARAMS_CODE);
  }
  const remaining = cursorIndex < 0 ? records : records.slice(cursorIndex + 1);
  const hasMore = remaining.length > limit;
  const items = remaining.slice(0, limit);
  return {
    items: items.map((record) => publicRecord(mergeCurrentTasks(record, index.byId))),
    next: hasMore ? items[items.length - 1].id : null,
  };
};

/**
 * 删除一条记录。
 * @param request 本地内容请求
 * @param conversationId 对话 ID
 * @param recordId 记录 ID
 * @param store 当前账号存储
 * @param options 处理器的 task handler
 * @param capturedUserId 请求开始时捕获的账号
 */
const deleteConversationRecord = async (
  request: LocalContentRequest,
  conversationId: string,
  recordId: string,
  store: ConversationStore,
  options: ConversationRouteOptions,
  capturedUserId: string,
): Promise<void> => {
  await requireConversation(conversationId, store);
  const record = await store.get<StoredConversationRecord>(
    LOCAL_CONVERSATION_RECORD_COLLECTION,
    recordId,
  );
  if (!record || record.conversation_id !== conversationId) {
    throw new LocalContentError("记录不存在", 404, RECORD_NOT_FOUND_CODE);
  }

  const cancelActive = booleanQuery(queryValue(request, "cancel_active"));
  const taskIds = record.tasks.flatMap((task) =>
    cancelActive && isActiveTask(task) ? [task.id] : [],
  );
  if (taskIds.length > 0) {
    if (!options.taskHandler) {
      throw new LocalContentError("本地生成任务处理器尚未接入", 501, 10000);
    }
    for (const taskId of taskIds) {
      assertSameUser(capturedUserId);
      try {
        const response = await options.taskHandler({
          url: `/generation-tasks/${encodeURIComponent(String(taskId))}/cancel`,
          method: "post",
          signal: request.signal,
        });
        if (response === undefined) {
          throw new LocalContentError("本地生成任务处理器未处理取消", 502, 10000);
        }
      } catch (error) {
        if (
          error instanceof LocalContentError &&
          (error.status === 404 || error.code === 40004 || error.code === 40005)
        ) {
          continue;
        }
        throw error;
      }
    }
  }
  if (record.__local_idempotency_key) {
    await store.remove(LOCAL_CONVERSATION_SUBMISSION_COLLECTION, record.__local_idempotency_key);
  }
  await store.remove(LOCAL_CONVERSATION_RECORD_COLLECTION, recordId);
};

/**
 * 校验生成提交正文。
 * @param value 原始请求正文
 * @returns 校验后的提交内容
 */
const parseSubmitRecord = (value: unknown): SubmitConversationRecordInput => {
  const body = requestObject(value);
  if (body.kind !== "image" && body.kind !== "video" && body.kind !== "audio") {
    throw new LocalContentError("生成种类格式错误", 400, INVALID_PARAMS_CODE);
  }
  if (typeof body.model_id !== "string" || !body.model_id || body.model_id.length > 128) {
    throw new LocalContentError("模型格式错误", 400, INVALID_PARAMS_CODE);
  }
  if (typeof body.prompt !== "string" || Array.from(body.prompt).length > 4000) {
    throw new LocalContentError("提示词格式错误", 400, INVALID_PARAMS_CODE);
  }
  if (!isRecord(body.input)) {
    throw new LocalContentError("生成参数格式错误", 400, INVALID_PARAMS_CODE);
  }
  if (
    typeof body.count !== "number" ||
    !Number.isInteger(body.count) ||
    body.count < 1 ||
    body.count > 4
  ) {
    throw new LocalContentError("生成数量需为 1–4", 400, INVALID_PARAMS_CODE);
  }
  if (body.title !== undefined && typeof body.title !== "string") {
    throw new LocalContentError("标题格式错误", 400, INVALID_PARAMS_CODE);
  }
  return {
    kind: body.kind,
    model_id: body.model_id,
    prompt: body.prompt,
    input: body.input,
    count: body.count,
    ...(typeof body.title === "string" ? { title: body.title } : {}),
  };
};

/**
 * 读取本地提交幂等键。
 * @param request 本地内容请求
 * @returns 幂等键，没有时为空串
 */
const submitIdempotencyKey = (request: LocalContentRequest): string => {
  const value =
    request.idempotencyKey ??
    queryValue(request, "idempotency_key") ??
    queryValue(request, "Idempotency-Key");
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > 120) {
    throw new LocalContentError("Idempotency-Key 格式错误", 400, INVALID_PARAMS_CODE);
  }
  return value;
};

/**
 * 从已持久化记录恢复提交上下文；重试不再依赖新的请求正文。
 * @param record 已持久化记录
 * @returns task handler 所需的提交内容
 */
const submissionDataFromRecord = (
  record: StoredConversationRecord,
): SubmitConversationRecordInput => ({
  kind: record.kind,
  model_id: record.model_id,
  prompt: record.prompt,
  input: record.input,
  count: record.count,
  ...(record.__local_conversation_title ? { title: record.__local_conversation_title } : {}),
});

/**
 * 确保记录引用的会话存在；任务创建后若会话写入失败，幂等重试可据此补齐。
 * @param store 当前账号存储
 * @param record 已持久化记录
 */
const ensureConversationForRecord = async (
  store: ConversationStore,
  record: StoredConversationRecord,
): Promise<void> => {
  if (
    await store.get<BackendConversationDto>(LOCAL_CONVERSATION_COLLECTION, record.conversation_id)
  ) {
    return;
  }
  const conversation: BackendConversationDto = {
    id: record.conversation_id,
    title:
      record.__local_conversation_title ?? submittedConversationTitle(undefined, record.prompt),
    record_count: 0,
    last_record_at: null,
    active: false,
    created_at: record.created_at,
  };
  await store.put(LOCAL_CONVERSATION_COLLECTION, conversation.id, conversation);
};

/**
 * 把 pending skeleton 切换成可展示的最终记录。
 * @param skeleton 原记录
 * @param submission task handler 结果
 * @returns 最终记录
 */
const submittedRecord = (
  skeleton: StoredConversationRecord,
  submission: {
    tasks: Array<TaskView | null>;
    submitErrors: RecordSubmitErrorDto[];
    quoteCredits: number;
  },
): StoredConversationRecord => ({
  ...skeleton,
  tasks: submission.tasks,
  submit_errors: submission.submitErrors,
  quote_credits: submission.quoteCredits,
  __local_submission_state: "submitted",
});

/**
 * 按幂等键查找已持久化的提交。
 * @param store 当前账号存储
 * @param idempotencyKey 提交幂等键
 * @returns 已有记录或 undefined
 */
const idempotentRecord = async (
  store: ConversationStore,
  idempotencyKey: string,
): Promise<StoredConversationRecord | undefined> => {
  const marker = await store.get<ConversationSubmissionMarker>(
    LOCAL_CONVERSATION_SUBMISSION_COLLECTION,
    idempotencyKey,
  );
  if (marker) {
    const indexed = await store.get<StoredConversationRecord>(
      LOCAL_CONVERSATION_RECORD_COLLECTION,
      marker.record_id,
    );
    if (indexed) return indexed;
  }
  return (await allRecords(store)).find(
    (record) => record.__local_idempotency_key === idempotencyKey,
  );
};

/**
 * 生成记录里每一格任务的历史节点 ID。
 * @param recordId 记录 ID
 * @param count 生成数量
 * @returns 节点 ID 列表
 */
const conversationNodeIds = (recordId: string, count: number): string[] =>
  Array.from({ length: count }, (_, index) => `rec:${recordId}:${index}`);

/**
 * 解析 task handler 返回的逐格结果。
 * @param response task handler 原始响应
 * @param nodeIds 本次提交的节点 ID
 * @returns 任务快照、提交失败原因和冻结积分
 */
const parseTaskResponse = (
  response: LocalContentResponse | undefined,
  nodeIds: string[],
): {
  tasks: Array<TaskView | null>;
  submitErrors: RecordSubmitErrorDto[];
  quoteCredits: number;
} => {
  if (!isRecord(response?.data) || !Array.isArray(response.data.items)) {
    throw new LocalContentError("本地任务结果格式错误", 502, 10000);
  }
  const byNode = new Map<string, BackendTaskItemDto>();
  for (const item of response.data.items) {
    if (!isRecord(item) || typeof item.node_id !== "string") {
      throw new LocalContentError("本地任务结果格式错误", 502, 10000);
    }
    byNode.set(item.node_id, item as unknown as BackendTaskItemDto);
  }

  const tasks: Array<TaskView | null> = [];
  const submitErrors: RecordSubmitErrorDto[] = [];
  for (const [index, nodeId] of nodeIds.entries()) {
    const item = byNode.get(nodeId);
    tasks.push(item?.task ?? null);
    if (item?.error) {
      submitErrors.push({
        index,
        status: item.error.status,
        code: item.error.code,
        message: item.error.message,
      });
    }
  }
  return {
    tasks,
    submitErrors,
    quoteCredits: tasks.reduce((total, task) => total + (task?.credits ?? 0), 0),
  };
};

/**
 * 通过统一 task handler 创建本次记录的任务。
 * @param request 原首页会话请求
 * @param taskHandler 原 /generation-tasks 形状的本地处理器
 * @param data 已校验提交内容
 * @param recordId 本地记录 ID
 * @param idempotencyKey 本次提交幂等键
 * @returns 与记录格子对齐的任务结果
 */
const createConversationTasks = async (
  request: LocalContentRequest,
  taskHandler: LocalContentHandler,
  data: SubmitConversationRecordInput,
  recordId: string,
  idempotencyKey: string,
): Promise<{
  tasks: Array<TaskView | null>;
  submitErrors: RecordSubmitErrorDto[];
  quoteCredits: number;
}> => {
  const nodeIds = conversationNodeIds(recordId, data.count);
  const response = await taskHandler({
    url: "/generation-tasks",
    method: "post",
    data: {
      kind: data.kind,
      model_id: data.model_id,
      node_id: nodeIds[0],
      node_ids: nodeIds,
      input: data.input,
    },
    idempotencyKey,
    signal: request.signal,
  });
  return parseTaskResponse(response, nodeIds);
};

/**
 * 通过统一 task handler 提交并保存一条本地记录。
 * @param request 本地内容请求
 * @param target 提交目标
 * @param store 当前账号存储
 * @param options task handler
 * @param capturedUserId 请求开始时捕获的账号
 * @returns 后端提交结果 DTO
 */
const persistLocalConversationSubmission = async (
  request: LocalContentRequest,
  target: string,
  store: ConversationStore,
  options: ConversationRouteOptions,
  capturedUserId: string,
): Promise<BackendSubmitResultDto> => {
  const data = parseSubmitRecord(request.data);
  const idempotencyKey = submitIdempotencyKey(request);
  if (!idempotencyKey) {
    throw new LocalContentError("Idempotency-Key 不能为空", 400, INVALID_PARAMS_CODE);
  }
  let record = await idempotentRecord(store, idempotencyKey);

  if (!record) {
    const existing = target === "new" ? undefined : await requireConversation(target, store);
    if (!existing) {
      const rows = await store.list<BackendConversationDto>(LOCAL_CONVERSATION_COLLECTION);
      if (rows.length >= 200) {
        throw new LocalContentError(
          "对话数量已达上限，请先删除不用的对话",
          409,
          CONVERSATION_LIMIT_CODE,
        );
      }
    }
    if (!options.taskHandler) {
      throw new LocalContentError("本地生成任务处理器尚未接入", 501, 10000);
    }

    const marker = await store.update<ConversationSubmissionMarker>(
      LOCAL_CONVERSATION_SUBMISSION_COLLECTION,
      idempotencyKey,
      (current) => current ?? { record_id: newLocalId() },
    );
    const recordId = marker!.record_id;
    const conversationId = existing?.id ?? newLocalId();
    const createdAt = new Date().toISOString();
    const skeleton: StoredConversationRecord = {
      id: recordId,
      conversation_id: conversationId,
      kind: data.kind,
      model_id: data.model_id,
      prompt: data.prompt,
      input: data.input,
      count: data.count,
      tasks: Array.from({ length: data.count }, () => null),
      submit_errors: [],
      quote_credits: 0,
      created_at: createdAt,
      __local_idempotency_key: idempotencyKey,
      __local_submission_state: "pending",
      __local_conversation_title:
        existing?.title ?? submittedConversationTitle(data.title, data.prompt),
    };
    record =
      (await store.update<StoredConversationRecord>(
        LOCAL_CONVERSATION_RECORD_COLLECTION,
        recordId,
        (current) => current ?? skeleton,
      )) ?? skeleton;
  }

  if (isPendingRecord(record)) {
    if (!options.taskHandler) {
      throw new LocalContentError("本地生成任务处理器尚未接入", 501, 10000);
    }
    assertSameUser(capturedUserId);
    const submission = await createConversationTasks(
      request,
      options.taskHandler,
      submissionDataFromRecord(record),
      record.id,
      idempotencyKey,
    );
    const completed = submittedRecord(record, submission);
    const normalized = normalizeLocalReferences(completed);
    await store.put(LOCAL_CONVERSATION_RECORD_COLLECTION, record.id, normalized);
    record = normalized;
  }

  await ensureConversationForRecord(store, record);
  const index = await taskSnapshotIndex(store);
  return {
    conversation_id: record.conversation_id,
    record: publicRecord(mergeCurrentTasks(record, index.byId)),
  };
};

/**
 * 处理首页会话、记录和生成提交的本地路由。
 * @param request 本地内容请求
 * @param options 任务提交与取消适配器
 * @returns 后端原始 DTO；未认领路径为 undefined
 */
export const handleConversationRequest: (
  request: LocalContentRequest,
  options?: ConversationRouteOptions,
) => ReturnType<LocalContentHandler> = async (request, options = {}) => {
  const route = matchConversationRoute(request);
  if (!route) return undefined;

  throwIfAborted(request.signal);
  const capturedUserId = getCurrentUserId() ?? "";
  if (!capturedUserId) {
    throw new LocalContentError("请先登录后读取本机作品", 401, 59002);
  }
  const store = await getLocalContentStore(capturedUserId);

  if (route.type === "collection") {
    if (request.method === "get") {
      return { data: await listConversations(store) };
    }
    if (request.method === "post") {
      return { data: await createConversation(request, store) };
    }
    return undefined;
  }

  if (route.type === "conversation") {
    if (request.method === "patch") {
      await renameConversation(request, route.id, store);
      return { data: null };
    }
    if (request.method === "delete") {
      await deleteConversation(route.id, store);
      return { data: null };
    }
    return undefined;
  }

  if (route.type === "records") {
    if (request.method === "get") {
      return {
        data: await listConversationRecords(request, route.conversationId, store),
      };
    }
    if (request.method === "post") {
      return {
        data: await persistLocalConversationSubmission(
          request,
          route.conversationId,
          store,
          options,
          capturedUserId,
        ),
      };
    }
    return undefined;
  }

  if (request.method === "delete") {
    await deleteConversationRecord(
      request,
      route.conversationId,
      route.recordId,
      store,
      options,
      capturedUserId,
    );
    return { data: null };
  }
  return undefined;
};

/**
 * 把 task handler 等接线固定到首页会话处理器，供总路由直接组合。
 * @param options 任务提交与取消适配器
 * @returns 只接收一次本地请求的会话处理器
 */
export const createConversationHandler = (
  options: ConversationRouteOptions = {},
): LocalContentHandler => {
  return (request) => handleConversationRequest(request, options);
};
