import { openDB, type DBSchema, type IDBPDatabase } from "idb";

import type { LocalContentAdapter, OpfsFileAdapter } from "./adapter-contract";
import { LocalContentError } from "./errors";
import { isOpfsUnsupportedError, OpfsUnsupportedError } from "./opfs-errors";

/** IndexedDB 中一条带用户作用域的本地记录。 */
interface StoredLocalEntry {
  /** IndexedDB 复合主键。 */
  key: [scope: string, collection: string, id: string];
  /** 用于按用户和集合检索记录的稳定索引值。 */
  scopeCollection: string;
  /** 业务原始值。 */
  value: unknown;
  /** 最近一次写入的毫秒时间戳。 */
  updatedAt: number;
}

/** 本地内容 IndexedDB 数据库结构。 */
interface LocalContentDatabase extends DBSchema {
  /** 文档、文件元信息和 IndexedDB Blob 共用的记录表。 */
  entries: {
    /** 用户、集合、记录组成的复合键。 */
    key: [scope: string, collection: string, id: string];
    /** 持久化记录。 */
    value: StoredLocalEntry;
    /** 按用户集合分组检索。 */
    indexes: { scopeCollection: string };
  };
}

const DATABASE_NAME = "video-canvas-local-content";
const DATABASE_VERSION = 1;
const STORE_NAME = "entries";
const SCOPE_INDEX = "scopeCollection";
const OPFS_ROOT_DIRECTORY = "video-canvas-local-content";

let databasePromise: Promise<IDBPDatabase<LocalContentDatabase>> | undefined;

/**
 * 打开共享 IndexedDB，失败后清掉缓存以便下次重试。
 * @returns 打开的数据库连接
 */
function getDatabase(): Promise<IDBPDatabase<LocalContentDatabase>> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(
      new LocalContentError("当前浏览器不支持 IndexedDB，无法保存创作内容", 503, 59003),
    );
  }

  databasePromise ??= openDB<LocalContentDatabase>(DATABASE_NAME, DATABASE_VERSION, {
    upgrade(database) {
      const store = database.createObjectStore(STORE_NAME, { keyPath: "key" });
      store.createIndex(SCOPE_INDEX, SCOPE_INDEX);
    },
    blocking() {
      void databasePromise?.then((database) => database.close());
      databasePromise = undefined;
    },
  });
  databasePromise.catch(() => {
    databasePromise = undefined;
  });
  return databasePromise;
}

/**
 * 生成 IndexedDB 复合键。
 * @param scope 固定用户作用域
 * @param collection 业务集合名
 * @param id 集合内记录标识
 * @returns IndexedDB 复合键
 */
function entryKey(
  scope: string,
  collection: string,
  id: string,
): [scope: string, collection: string, id: string] {
  return [scope, collection, id];
}

/**
 * 生成不会与集合名拼接冲突的索引值。
 * @param scope 固定用户作用域
 * @param collection 业务集合名
 * @returns 序列化后的索引值
 */
function scopeCollection(scope: string, collection: string): string {
  return JSON.stringify([scope, collection]);
}

/**
 * 生成一条待写入记录。
 * @param scope 固定用户作用域
 * @param collection 业务集合名
 * @param id 集合内记录标识
 * @param value 原始值
 * @returns 带主键与索引值的记录
 */
function storedEntry<T>(scope: string, collection: string, id: string, value: T): StoredLocalEntry {
  return {
    key: entryKey(scope, collection, id),
    scopeCollection: scopeCollection(scope, collection),
    value,
    updatedAt: Date.now(),
  };
}

/**
 * 创建生产环境使用的 IndexedDB 文档适配器。
 * @returns IndexedDB 原子事务适配器
 */
export function createIndexedDbAdapter(): LocalContentAdapter {
  return {
    async get<T>(scope: string, collection: string, id: string) {
      const database = await getDatabase();
      return (await database.get(STORE_NAME, entryKey(scope, collection, id)))?.value as
        | T
        | undefined;
    },
    async put<T>(scope: string, collection: string, id: string, value: T) {
      const database = await getDatabase();
      await database.put(STORE_NAME, storedEntry(scope, collection, id, value));
    },
    async remove(scope: string, collection: string, id: string) {
      const database = await getDatabase();
      await database.delete(STORE_NAME, entryKey(scope, collection, id));
    },
    async list<T>(scope: string, collection: string) {
      const database = await getDatabase();
      const entries = await database.getAllFromIndex(
        STORE_NAME,
        SCOPE_INDEX,
        scopeCollection(scope, collection),
      );
      return entries.map((entry) => ({
        id: entry.key[2],
        value: entry.value as T,
      }));
    },
    async listCollections(scope: string) {
      const database = await getDatabase();
      const keys = await database.getAllKeys(STORE_NAME);
      return [
        ...new Set(
          keys
            .filter(
              (key): key is [string, string, string] =>
                Array.isArray(key) &&
                key.length === 3 &&
                key.every((part) => typeof part === "string") &&
                key[0] === scope,
            )
            .map((key) => key[1]),
        ),
      ].sort();
    },
    async update<T>(
      scope: string,
      collection: string,
      id: string,
      change: (current: T | undefined) => T | undefined,
    ) {
      const database = await getDatabase();
      const transaction = database.transaction(STORE_NAME, "readwrite", {
        durability: "strict",
      });
      const key = entryKey(scope, collection, id);
      try {
        const current = (await transaction.store.get(key))?.value as T | undefined;
        const next = change(current);
        if (next === undefined) await transaction.store.delete(key);
        else {
          await transaction.store.put(storedEntry(scope, collection, id, next));
        }
        await transaction.done;
        return next;
      } catch (error) {
        void transaction.done.catch(() => {});
        try {
          transaction.abort();
        } catch {
          return Promise.reject(error);
        }
        return Promise.reject(error);
      }
    },
  };
}

/**
 * 判断浏览器错误是否为文件不存在。
 * @param error 捕获到的错误
 * @returns 是否为 NotFoundError
 */
function isNotFoundError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

/**
 * 获取用户专属 OPFS 目录。
 * @param scope 固定用户作用域
 * @param create 是否允许创建目录
 * @returns 用户目录，不存在且不允许创建时为 undefined
 */
async function getUserDirectory(
  scope: string,
  create: boolean,
): Promise<FileSystemDirectoryHandle | undefined> {
  try {
    const storage = globalThis.navigator?.storage;
    if (typeof storage?.getDirectory !== "function") return undefined;
    const root = await storage.getDirectory();
    const contentRoot = await root.getDirectoryHandle(OPFS_ROOT_DIRECTORY, { create });
    return await contentRoot.getDirectoryHandle(`u-${encodeURIComponent(scope)}`, {
      create,
    });
  } catch (error) {
    if (isOpfsUnsupportedError(error)) throw new OpfsUnsupportedError(error);
    if (!create && isNotFoundError(error)) return undefined;
    throw error;
  }
}

/**
 * 创建浏览器 OPFS 文件实体适配器。
 * @returns OPFS 文件写入、读取和删除适配器
 */
export function createOpfsAdapter(): OpfsFileAdapter {
  return {
    async put(scope, id, blob) {
      const directory = await getUserDirectory(scope, true);
      if (!directory) throw new Error("OPFS 用户目录创建失败");
      const handle = await directory.getFileHandle(id, { create: true });
      const writable = await handle.createWritable();
      try {
        await writable.write(blob);
        await writable.close();
      } catch (error) {
        try {
          await writable.abort();
        } catch {
          return Promise.reject(error);
        }
        return Promise.reject(error);
      }
    },
    async read(scope, id) {
      try {
        const directory = await getUserDirectory(scope, false);
        if (!directory) return undefined;
        const handle = await directory.getFileHandle(id);
        return await handle.getFile();
      } catch (error) {
        if (isNotFoundError(error)) return undefined;
        throw error;
      }
    },
    async delete(scope, id) {
      try {
        const directory = await getUserDirectory(scope, false);
        if (!directory) return;
        await directory.removeEntry(id);
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    },
  };
}

/**
 * 在浏览器支持 OPFS 时创建文件实体适配器。
 * @returns OPFS 适配器，浏览器不支持时为 undefined
 */
export function getBrowserOpfsAdapter(): OpfsFileAdapter | undefined {
  if (typeof navigator === "undefined") return undefined;
  return typeof navigator.storage?.getDirectory === "function" ? createOpfsAdapter() : undefined;
}
