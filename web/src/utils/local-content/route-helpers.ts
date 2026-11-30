import { LocalContentError } from "./errors";
import type { LocalContentRequest } from "./routes-types";

/** 本地画布集合名。 */
export const LOCAL_CANVAS_COLLECTION = "canvas-projects";

/** 本地首页会话集合名。 */
export const LOCAL_CONVERSATION_COLLECTION = "conversations";

/** 本地首页会话记录集合名。 */
export const LOCAL_CONVERSATION_RECORD_COLLECTION = "conversation-records";

/** 会话提交幂等索引集合名。 */
export const LOCAL_CONVERSATION_SUBMISSION_COLLECTION = "conversation-submissions";

/** 本地生成任务集合名。 */
export const LOCAL_TASK_COLLECTION = "tasks";

/** 通用参数错误码。 */
export const INVALID_PARAMS_CODE = 10001;

/** 画布不存在错误码。 */
export const CANVAS_NOT_FOUND_CODE = 30001;

/** 画布 revision 冲突错误码。 */
export const CANVAS_CONFLICT_CODE = 30002;

/** 画布载荷错误码。 */
export const CANVAS_PAYLOAD_CODE = 30003;

/** 画布没有可更新字段错误码。 */
export const CANVAS_NO_CHANGE_CODE = 30004;

/** 对话不存在错误码。 */
export const CONVERSATION_NOT_FOUND_CODE = 62001;

/** 对话数量达到上限错误码。 */
export const CONVERSATION_LIMIT_CODE = 62002;

/** 记录不存在错误码。 */
export const RECORD_NOT_FOUND_CODE = 62005;

/**
 * 判断值是否为普通对象。
 * @param value 待判断值
 * @returns 是否为非数组对象
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 读取业务路径，忽略查询串和片段。
 * @param request 本地内容请求
 * @returns 规范化后的业务路径
 */
export const routePath = (request: LocalContentRequest): string => {
  const parsed = new URL(request.url, "http://local-content.invalid");
  return parsed.pathname.replace(/\/+$/, "") || "/";
};

/**
 * 读取查询参数，请求显式 params 优先于 URL 查询串。
 * @param request 本地内容请求
 * @param name 参数名
 * @returns 原始参数值
 */
export const queryValue = (request: LocalContentRequest, name: string): unknown => {
  if (request.params && Object.prototype.hasOwnProperty.call(request.params, name)) {
    return request.params[name];
  }
  const parsed = new URL(request.url, "http://local-content.invalid");
  return parsed.searchParams.get(name) ?? undefined;
};

/**
 * 解析整数查询参数。
 * @param value 原始参数值
 * @param fallback 未传时的默认值
 * @param label 错误提示中的参数名
 * @returns 整数
 */
export const integerQuery = (value: unknown, fallback: number, label: string): number => {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new LocalContentError(`${label}格式错误`, 400, INVALID_PARAMS_CODE);
};

/**
 * 解析布尔查询参数。
 * @param value 原始参数值
 * @returns 是否等于 true
 */
export const booleanQuery = (value: unknown): boolean => value === true || value === "true";

/**
 * 把请求正文读取成普通对象。
 * @param value 请求正文
 * @returns 普通对象
 */
export const requestObject = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new LocalContentError("请求参数格式错误", 400, INVALID_PARAMS_CODE);
  }
  return value;
};

/**
 * 校验 JSON 对象载荷。
 * @param value 待校验值
 * @returns 合法对象
 */
export const canvasPayload = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new LocalContentError("画布内容必须是 JSON 对象", 400, CANVAS_PAYLOAD_CODE);
  }
  return value;
};

/**
 * 校验正安全整数的 revision。
 * @param value 原始 revision
 * @returns revision
 */
export const canvasRevision = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new LocalContentError("版本号格式错误", 400, INVALID_PARAMS_CODE);
  }
  return value;
};

/**
 * 比较两个本地十进制 ID，较新的大 ID 排在前面。
 * @param left 左值
 * @param right 右值
 * @returns 降序排序结果
 */
export const compareLocalIdsDesc = (left: string, right: string): number => {
  try {
    const a = BigInt(left);
    const b = BigInt(right);
    return a === b ? 0 : a > b ? -1 : 1;
  } catch {
    return right.localeCompare(left);
  }
};

/**
 * 在异步操作前检查取消信号。
 * @param signal 取消信号
 */
export const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("操作已取消", "AbortError");
  }
};
