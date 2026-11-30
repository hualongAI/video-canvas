import { openDB, type IDBPDatabase } from "idb";

import type { LocalBackupDraft } from "./transfer-types";

/** 现有画布草稿数据库。 */
export const DRAFT_BACKUP_DATABASE_NAME = "video-canvas";
/** 现有画布草稿对象仓库。 */
export const DRAFT_BACKUP_STORE_NAME = "canvas-drafts";

/** 当前草稿数据库连接。 */
let databasePromise: Promise<IDBPDatabase> | undefined;

/** 打开现有草稿数据库。 */
function database(): Promise<IDBPDatabase> {
  databasePromise ??= openDB(DRAFT_BACKUP_DATABASE_NAME, 1, {
    upgrade(db) {
      db.createObjectStore(DRAFT_BACKUP_STORE_NAME);
    },
  });
  databasePromise.catch(() => {
    databasePromise = undefined;
  });
  return databasePromise;
}

/**
 * 读取一个账号的草稿，不触碰其他账号键。
 * @param userId 当前登录用户。
 * @param signal 取消信号。
 * @returns 不含账号前缀的草稿。
 */
export async function readLocalDrafts(
  userId: string,
  signal?: AbortSignal,
): Promise<LocalBackupDraft[]> {
  if (typeof indexedDB === "undefined") return [];
  signal?.throwIfAborted();
  const db = await database();
  const keys = await db.getAllKeys(DRAFT_BACKUP_STORE_NAME);
  const prefix = `${userId}:`;
  const drafts: LocalBackupDraft[] = [];
  for (const rawKey of keys) {
    signal?.throwIfAborted();
    const key = String(rawKey);
    if (!key.startsWith(prefix)) continue;
    const value = await db.get(DRAFT_BACKUP_STORE_NAME, rawKey);
    if (value !== undefined) drafts.push({ canvasId: key.slice(prefix.length), value });
  }
  return drafts.sort((left, right) => left.canvasId.localeCompare(right.canvasId));
}

/**
 * 读取当前账号下一张草稿。
 * @param userId 当前登录用户。
 * @param canvasId 画布 ID。
 * @returns 草稿原值或 undefined。
 */
export async function readLocalDraft(userId: string, canvasId: string): Promise<unknown> {
  if (typeof indexedDB === "undefined") return undefined;
  return (await database()).get(DRAFT_BACKUP_STORE_NAME, `${userId}:${canvasId}`);
}

/**
 * 写入当前账号的草稿。
 * @param userId 当前登录用户。
 * @param draft 已校验草稿。
 */
export async function writeLocalDraft(userId: string, draft: LocalBackupDraft): Promise<void> {
  await (await database()).put(DRAFT_BACKUP_STORE_NAME, draft.value, `${userId}:${draft.canvasId}`);
}

/**
 * 删除当前账号的草稿。
 * @param userId 当前登录用户。
 * @param canvasId 画布 ID。
 */
export async function deleteLocalDraft(userId: string, canvasId: string): Promise<void> {
  await (await database()).delete(DRAFT_BACKUP_STORE_NAME, `${userId}:${canvasId}`);
}
