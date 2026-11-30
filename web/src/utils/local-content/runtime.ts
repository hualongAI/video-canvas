import service from "@/utils/requests/service";
import { getCurrentUserId } from "@/utils/storage/user-id";
import type { CredentialUsage } from "@/api/credentials/type";
import { credentialSupportsUsage, useHualongCredentialsStore } from "@/store/credentials";
import { credentialIdForUsage } from "@/store/models";

import { LocalContentError } from "./errors";
import { recordOf, stringField } from "./request-helpers";
import { getLocalContentStore, type LocalContentStore } from "./store";

/** 发送给一次无历史落库计算任务的数据。 */
export interface LocalRuntimeTaskRequest {
  /** 本地业务动作，服务器按白名单处理。 */
  action: string;
  /** 同一次用户点击重试必须复用的幂等键。 */
  idempotency_key: string;
  /** 动作所需内容；只在本次请求内存中处理。 */
  payload: Record<string, unknown>;
  /** 开始时冻结的华龙凭据；同一次点击重试必须原样复用。 */
  credential_ref?: string;
}

/** 经过形状归一后的本地计算任务。 */
export interface LocalRuntimeTask {
  /** 服务端任务 ID。 */
  id: string;
  /** 原始状态。 */
  status: string;
  /** 结果正文等同步返回内容。 */
  result: Record<string, unknown> | undefined;
}

/** 提交通用本地计算任务的函数签名。 */
export type SubmitLocalRuntimeTask = (
  request: LocalRuntimeTaskRequest,
  signal?: AbortSignal,
  expectedUserId?: string,
) => Promise<unknown>;

/** 通过专用入口提交计算任务；调用方不得回退到旧创作接口。 */
export const submitLocalRuntimeTask: SubmitLocalRuntimeTask = async (
  data,
  signal,
  expectedUserId,
) => {
  assertRuntimeUser(expectedUserId);
  const credentialRef = await resolveRuntimeCredentialRef(data, expectedUserId);
  const media = mediaTaskRequest(data, credentialRef);
  if (media) {
    assertRuntimeUser(expectedUserId);
    const { handleTaskRequest } = await import("./task-routes");
    assertRuntimeUser(expectedUserId);
    const response = await handleTaskRequest({
      url: "/generation-tasks",
      method: "post",
      idempotencyKey: data.idempotency_key,
      data: media,
      signal,
    });
    const items = recordOf(response?.data)?.items;
    if (!Array.isArray(items)) return undefined;
    const first = items[0];
    return recordOf(first)?.task;
  }
  assertRuntimeUser(expectedUserId);
  return service.post<unknown>(
    "/local-runtime/agent/execute",
    {
      action: data.action,
      idempotency_key: data.idempotency_key,
      model_key: stringField(data.payload, "model_key"),
      input: data.payload,
      ...(credentialRef ? { credential_ref: credentialRef } : {}),
    },
    {
      signal,
      silent: true,
      timeout: 6 * 60 * 1000,
      headers: { "Idempotency-Key": data.idempotency_key },
    },
  );
};

/** 同一幂等任务在本页内的冻结凭据；生成任务正文会另行随提交上下文持久化。 */
const prefixedCredentialRefs = new Map<string, string>();
/** 仅供运行时恢复的内部集合；不属于用户创作内容，明确排除在完整备份之外。 */
export const LOCAL_RUNTIME_CREDENTIAL_COLLECTION = "__local_runtime_credential_refs__";

/**
 * 判断 local-runtime 动作使用哪类凭据。
 * @param data 本地计算请求
 * @returns 图片、视频或文字用途；无需模型的动作返回 null
 */
export const credentialUsageForRuntimeTask = (
  data: LocalRuntimeTaskRequest,
): CredentialUsage | null => {
  if (data.action === "drama.generate") return "video";
  if (data.action === "marketing.render" || data.action === "agent.generate") {
    const media = recordOf(data.payload.media);
    const kind = stringField(media, "kind");
    return kind === "image" || kind === "video"
      ? kind
      : data.action === "marketing.render"
        ? "video"
        : "image";
  }
  if (data.action === "drama.cancel" || data.action === "marketing.cancel") return null;
  return "text";
};

export const resolveRuntimeCredentialRef = async (
  data: LocalRuntimeTaskRequest,
  expectedUserId?: string,
  storeOverride?: LocalContentStore,
): Promise<string | undefined> => {
  const usage = credentialUsageForRuntimeTask(data);
  if (!usage) return undefined;
  const userId = expectedUserId || safeCurrentUserId();
  const memoryKey = `${userId ?? "anonymous"}:${data.action}:${data.idempotency_key}`;
  const memory = prefixedCredentialRefs.get(memoryKey);
  if (memory) return memory;
  const store =
    storeOverride ?? (expectedUserId ? getLocalContentStore(expectedUserId) : undefined);
  const persisted = store ? await readRuntimeCredentialRef(store, data) : null;
  if (persisted) {
    prefixedCredentialRefs.set(memoryKey, persisted);
    return persisted;
  }

  const requested = validateRequestedCredential(data.credential_ref, usage);
  if (!requested && !useHualongCredentialsStore.getState().view) return undefined;
  const resolved = requested || credentialIdForUsage(usage);
  if (!resolved) {
    if (useHualongCredentialsStore.getState().view) {
      throw new LocalContentError(`当前${usageLabel(usage)}用途尚未配置默认 Key`, 409, 59008);
    }
    return undefined;
  }
  prefixedCredentialRefs.set(memoryKey, resolved);
  if (store) await persistRuntimeCredentialRef(store, data, resolved);
  return resolved;
};

/**
 * 读取内部集合中某动作幂等键已冻结的凭据引用。
 * @param store 当前用户本地存储
 * @param data 本地计算请求
 * @returns 已冻结引用；没有时返回 null
 */
export const readRuntimeCredentialRef = async (
  store: ReturnType<typeof getLocalContentStore>,
  data: Pick<LocalRuntimeTaskRequest, "action" | "idempotency_key">,
): Promise<string | null> => {
  const row = await store.get<{ credential_ref?: string }>(
    LOCAL_RUNTIME_CREDENTIAL_COLLECTION,
    `${data.action}:${data.idempotency_key}`,
  );
  return row?.credential_ref || null;
};

/**
 * 原子保存内部冻结引用；不包含 Key 明文，也不会进入用户内容备份。
 * @param store 当前用户本地存储
 * @param data 本地计算请求
 * @param credentialRef 华龙凭据 ID
 */
export const persistRuntimeCredentialRef = async (
  store: ReturnType<typeof getLocalContentStore>,
  data: Pick<LocalRuntimeTaskRequest, "action" | "idempotency_key">,
  credentialRef: string,
): Promise<void> => {
  await store.update<{ credential_ref: string }>(
    LOCAL_RUNTIME_CREDENTIAL_COLLECTION,
    `${data.action}:${data.idempotency_key}`,
    (current) => current ?? { credential_ref: credentialRef },
  );
};

const safeCurrentUserId = (): string | null => {
  try {
    return getCurrentUserId();
  } catch {
    return null;
  }
};

const validateRequestedCredential = (
  credentialRef: string | undefined,
  usage: CredentialUsage,
): string | undefined => {
  if (!credentialRef) return undefined;
  const credential = useHualongCredentialsStore
    .getState()
    .view?.credentials.find((item) => item.id === credentialRef);
  if (!credential || !credentialSupportsUsage(credential, usage)) {
    throw new LocalContentError("所选华龙 Key 不支持本次用途", 409, 59008);
  }
  return credential.id;
};

const usageLabel = (usage: CredentialUsage): string =>
  usage === "image" ? "图片" : usage === "video" ? "视频" : "文字";

const assertRuntimeUser = (expectedUserId?: string): void => {
  if (expectedUserId && getCurrentUserId() !== expectedUserId) {
    throw new LocalContentError("登录账号已变化，已停止本次计算，请重新提交", 401, 59003);
  }
};

const mediaTaskRequest = (
  data: LocalRuntimeTaskRequest,
  credentialRef?: string,
): Record<string, unknown> | undefined => {
  if (data.action === "drama.generate") {
    const body = recordOf(data.payload.body);
    const modelKey = stringField(body, "model_id");
    const input = recordOf(body?.input);
    if (modelKey && input) {
      return {
        kind: "video",
        model_id: modelKey,
        canvas_id: stringField(data.payload, "canvas_id"),
        node_id: stringField(data.payload, "segment_id"),
        input,
        ...(credentialRef ? { credential_id: credentialRef } : {}),
      };
    }
  }
  if (data.action === "marketing.render" || data.action === "agent.generate") {
    const media = recordOf(data.payload.media);
    const modelKey = stringField(media, "model_key");
    const input = recordOf(media?.input);
    if (modelKey && input) {
      return {
        kind:
          stringField(media, "kind") || (data.action === "marketing.render" ? "video" : "image"),
        model_id: modelKey,
        canvas_id:
          stringField(data.payload, "canvas_id") ||
          `marketing:${stringField(data.payload, "project_id") || "local"}`,
        node_id:
          stringField(data.payload, "node_id") ||
          `mkt:${stringField(data.payload, "script_id") || "local"}`,
        input,
        ...(credentialRef ? { credential_id: credentialRef } : {}),
      };
    }
    throw new LocalContentError("媒体生成缺少模型或输入，已停止以免误扣费", 400, 59004);
  }
  return undefined;
};

/** 从任务响应的多种兼容包装中取统一任务结构。 */
export const readLocalRuntimeTask = (raw: unknown): LocalRuntimeTask => {
  const root = recordOf(raw) ?? {};
  const task = recordOf(root.task) ?? recordOf(root.data) ?? root;
  const result = recordOf(root.result) ?? recordOf(task.result);
  return {
    id:
      stringField(task, "id") ||
      stringField(task, "task_id") ||
      stringField(root, "id") ||
      stringField(root, "task_id"),
    status: stringField(task, "status") || stringField(root, "status"),
    result,
  };
};

/** 读取同步任务里的文本结果。 */
export const runtimeText = (result: Record<string, unknown> | undefined): string => {
  if (!result) return "";
  const direct = result.text;
  if (typeof direct === "string") return direct;
  const output = recordOf(result.output);
  return typeof output?.text === "string" ? output.text : "";
};
