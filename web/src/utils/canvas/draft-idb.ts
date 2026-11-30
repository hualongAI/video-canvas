import { openDB, type IDBPDatabase } from "idb";

import { getLocalContentStore } from "@/utils/local-content/store";
import { LocalContentError } from "@/utils/local-content/errors";
import type { LocalContentStore } from "@/utils/local-content/contract";
import { getCurrentUserId } from "@/utils/storage/user-id";

import { createDraftStore, type DraftBackend } from "./draft-store";
import {
  normalizeLocalReferencesForScope,
  resolveLocalReferences,
} from "@/utils/local-content/references";

const DB_NAME = "video-canvas";
const STORE = "canvas-drafts";

/** 草稿持久化时使用的本地引用归一化能力。 */
export interface DraftReferenceRuntime {
  /**
   * 把当前页面的对象 URL 转成所属账号固定的 local-asset 引用。
   * @param value 待保存草稿
   * @param userId 草稿键所属账号
   * @returns 可持久化的草稿值
   */
  normalize<T>(value: T, userId: string): T;
  /**
   * 把 local-asset 引用恢复成当前页面的对象 URL。
   * @param value 已保存草稿
   * @param userId 草稿键所属账号
   * @returns 可交给画布加载的草稿值
   */
  resolve<T>(value: T, userId: string): Promise<T>;
}

/**
 * 创建草稿引用处理能力；缺失文件保留 local-asset，避免整份草稿被判损坏。
 * @param storeForUser 获取固定账号本地文件能力的函数
 * @returns 草稿引用处理能力
 */
export function createDraftReferences(
  storeForUser: (userId: string) => Pick<LocalContentStore, "fileUrl">,
): DraftReferenceRuntime {
  return {
    normalize: normalizeLocalReferencesForScope,
    resolve: (value, userId) => {
      const store = storeForUser(userId);
      return resolveLocalReferences(value, {
        fileUrl: async (id) => {
          try {
            return await store.fileUrl(id);
          } catch (error) {
            if (
              error instanceof LocalContentError &&
              (error.status === 404 || error.status === 503)
            ) {
              return `local-asset:${id}`;
            }
            throw error;
          }
        },
      });
    },
  };
}

const productionReferences = createDraftReferences(getLocalContentStore);

let dbPromise: Promise<IDBPDatabase> | undefined;

/** 打开库；打开失败（隐私模式、被禁用）时清掉缓存，下次再试，错误交给上层按降级处理 */
function db() {
  dbPromise ??= openDB(DB_NAME, 1, {
    upgrade(database) {
      database.createObjectStore(STORE);
    },
  });
  dbPromise.catch(() => {
    dbPromise = undefined;
  });
  return dbPromise;
}

const rawIdbBackend: DraftBackend = {
  get: async (key) => (await db()).get(STORE, key),
  put: async (key, value) => {
    await (await db()).put(STORE, value, key);
  },
  delete: async (key) => {
    await (await db()).delete(STORE, key);
  },
  keys: async () => (await (await db()).getAllKeys(STORE)).map(String),
};

/**
 * 从 user:canvas 键里取固定账号。
 * @param key 草稿键
 * @returns 账号标识，格式无效时为 null
 */
function keyOwner(key: string): string | null {
  const separator = key.indexOf(":");
  if (separator <= 0 || separator === key.length - 1) return null;
  return key.slice(0, separator);
}

/**
 * 创建把草稿键固定在当前登录账号并处理本地文件引用的后端。
 * @param backend 原始 IndexedDB 或测试后端
 * @param references 本地引用处理能力
 * @param currentUserId 当前登录账号读取函数
 * @returns 只允许当前账号访问的草稿后端
 */
export function createScopedDraftBackend(
  backend: DraftBackend,
  references: DraftReferenceRuntime = productionReferences,
  currentUserId: () => string | null = getCurrentUserId,
): DraftBackend {
  const assertOwner = (key: string): string => {
    const owner = keyOwner(key);
    const current = currentUserId();
    if (!owner || !current || owner !== current) {
      throw new Error("草稿不属于当前登录账号");
    }
    return owner;
  };

  return {
    async get(key) {
      const owner = assertOwner(key);
      const value = await backend.get(key);
      return value === undefined ? undefined : references.resolve(value, owner);
    },
    async put(key, value) {
      const owner = assertOwner(key);
      await backend.put(key, references.normalize(value, owner));
    },
    async delete(key) {
      assertOwner(key);
      await backend.delete(key);
    },
    async keys() {
      const owner = currentUserId();
      if (!owner) return [];
      const prefix = `${owner}:`;
      return (await backend.keys()).filter((key) => key.startsWith(prefix));
    },
  };
}

/** 生产环境用的草稿存储：账号固定、引用可恢复的 IndexedDB 后端 */
export const draftStore = createDraftStore(createScopedDraftBackend(rawIdbBackend));
