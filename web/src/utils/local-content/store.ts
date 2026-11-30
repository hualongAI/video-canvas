import { getCurrentUserId } from "@/utils/storage/user-id";

import { createIndexedDbAdapter, getBrowserOpfsAdapter } from "./browser-adapters";
import type { LocalContentStore } from "./contract";
import { LocalContentError } from "./errors";
import { assertLocalContentUserId, createLocalId } from "./identifiers";
import { createLocalContentStore } from "./store-engine";

export type { LocalContentStore, LocalFileMetadata, LocalFileRecord } from "./contract";
export { releaseLocalFileUrls } from "./object-url-registry";
export { normalizeLocalReferences, resolveLocalReferences } from "./references";

/**
 * 获取固定到当前登录用户或显式用户的浏览器本地内容存储。
 * @param userId 已由调用方捕获的用户标识；省略时在调用瞬间读取当前登录用户
 * @returns 固定用户作用域的本地内容存储
 */
export function getLocalContentStore(userId?: string): LocalContentStore {
  const capturedUserId = userId ?? getCurrentUserId();
  if (!capturedUserId) {
    throw new LocalContentError("未登录，无法访问本地创作内容", 401, 59002);
  }
  assertLocalContentUserId(capturedUserId);
  if (typeof indexedDB === "undefined") {
    throw new LocalContentError("当前浏览器不支持 IndexedDB，无法保存创作内容", 503, 59003);
  }

  return createLocalContentStore(capturedUserId, {
    adapter: createIndexedDbAdapter(),
    opfs: getBrowserOpfsAdapter(),
    now: Date.now,
  });
}

/**
 * 生成以十进制安全整数串表示、可用于本地记录和现有数字素材标识的新 ID。
 * @returns 正十进制安全整数串
 */
export function newLocalId(): string {
  return createLocalId();
}
