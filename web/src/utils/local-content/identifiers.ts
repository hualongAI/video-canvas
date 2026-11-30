import { LocalContentError } from "./errors";

const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const RANDOM_RANGE = 2 ** 21;
const RANDOM_WIDTH = 2 ** 32;
const FALLBACK_WIDTH = 4096;
let fallbackCounter = 0;

/**
 * 校验并返回固定的用户作用域。
 * @param userId 当前登录用户标识
 * @returns 原样返回用户标识
 */
export function assertLocalContentUserId(userId: string): string {
  if (!userId || userId.trim() !== userId) {
    throw new LocalContentError("本地创作内容需要有效的用户身份", 401, 59002);
  }
  return userId;
}

/**
 * 校验集合名与记录标识，避免空键造成不可检索的数据。
 * @param kind 标识类型，用于错误信息
 * @param value 待检查的标识
 */
export function assertRecordIdentifier(kind: "集合" | "记录", value: string): void {
  if (!value) {
    throw new LocalContentError(`${kind}标识不能为空`, 400, 59001);
  }
}

/**
 * 校验本地文件标识与现有数字素材输入兼容。
 * @param id 待检查的本地文件标识
 */
export function assertLocalFileId(id: string): void {
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
    throw new LocalContentError("本地文件标识必须是正十进制安全整数串", 400, 59001);
  }
}

/**
 * 生成可安全转成 JavaScript number 的正整数串。
 * @returns 正十进制安全整数串
 */
export function createLocalId(): string {
  const randomValues = new Uint32Array(2);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(randomValues);
    const high = randomValues[0] % RANDOM_RANGE;
    const value = high * RANDOM_WIDTH + randomValues[1];
    return String(value || 1);
  }

  fallbackCounter = (fallbackCounter + 1) % FALLBACK_WIDTH;
  const timeWidth = Math.floor(MAX_SAFE_INTEGER / FALLBACK_WIDTH);
  const value = Math.min(Date.now(), timeWidth) * FALLBACK_WIDTH + fallbackCounter;
  return String(value);
}
