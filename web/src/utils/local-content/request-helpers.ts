import { LocalContentError } from "./errors";
import type { LocalContentRequest, LocalContentResponse } from "./routes-types";

/** 判断未知值是否为普通对象。 */
export const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** 读取字符串字段，非字符串返回空串。 */
export const stringField = (value: unknown, key: string): string => {
  const field = recordOf(value)?.[key];
  return typeof field === "string" ? field : "";
};

/** 读取数字字段，非有限数字返回 undefined。 */
export const numberField = (value: unknown, key: string): number | undefined => {
  const field = recordOf(value)?.[key];
  return typeof field === "number" && Number.isFinite(field) ? field : undefined;
};

/** 读取布尔字段，非布尔返回 false。 */
export const booleanField = (value: unknown, key: string): boolean =>
  recordOf(value)?.[key] === true;

/** 读取数组字段，非数组返回空数组。 */
export const arrayField = (value: unknown, key: string): unknown[] => {
  const field = recordOf(value)?.[key];
  return Array.isArray(field) ? field : [];
};

/** 读取请求里的字符串参数。 */
export const queryString = (request: LocalContentRequest, key: string): string | undefined => {
  const value = request.params?.[key];
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return undefined;
};

/** 读取请求里的数字参数。 */
export const queryNumber = (request: LocalContentRequest, key: string, fallback = 0): number => {
  const value = request.params?.[key];
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/** 把业务 URL 拆成已解码的路径段，并丢弃空尾段。 */
export const pathParts = (url: string): string[] => {
  const pathname = url.split("?", 1)[0] ?? "";
  return pathname
    .split("/")
    .filter(Boolean)
    .map((part) => decodeURIComponent(part));
};

/** 返回成功数据结构；void 路由也显式返回 data: undefined。 */
export const localResponse = (data: unknown): LocalContentResponse => ({ data });

/** 抛出稳定的本地业务错误。 */
export const fail = (message: string, status: number, code: number): never => {
  throw new LocalContentError(message, status, code);
};

/** 从异常中提取可展示文案。 */
export const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message.trim() ? error.message : fallback;

/** 按更新时间倒序比较带 updated_at 的原始 DTO。 */
export const newestUpdatedFirst = (left: { value: unknown }, right: { value: unknown }): number => {
  const leftAt = stringField(left.value, "updated_at");
  const rightAt = stringField(right.value, "updated_at");
  return rightAt.localeCompare(leftAt);
};

/** 去重后追加 ID。 */
export const appendUnique = (values: string[], value: string): string[] =>
  values.includes(value) ? values : [...values, value];
