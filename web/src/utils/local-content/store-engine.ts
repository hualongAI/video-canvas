import type { LocalContentAdapter, OpfsFileAdapter } from "./adapter-contract";
import type { LocalContentStore, LocalFileMetadata, LocalFileRecord } from "./contract";
import { LocalContentError } from "./errors";
import { withLocalFileLock } from "./file-lock";
import {
  assertLocalContentUserId,
  assertLocalFileId,
  assertRecordIdentifier,
  createLocalId,
} from "./identifiers";
import {
  getLocalFileUrlGeneration,
  getManagedObjectUrl,
  invalidateLocalAssetObjectUrl,
  isLocalFileUrlGenerationCurrent,
} from "./object-url-registry";
import { isOpfsUnsupportedError } from "./opfs-errors";
import { normalizeLocalReferencesForScope } from "./references";

/** 可注入的本地内容存储依赖。 */
export interface LocalContentStoreOptions {
  /** 文档与文件元信息的原子持久化适配器。 */
  adapter: LocalContentAdapter;
  /** 支持时优先保存文件实体的 OPFS 适配器。 */
  opfs?: OpfsFileAdapter;
  /** 创建文件对象 URL 的浏览器函数。 */
  createObjectUrl?: (blob: Blob) => string;
  /** 释放文件对象 URL 的浏览器函数。 */
  revokeObjectUrl?: (url: string) => void;
  /** 生成文件创建和版本时间的函数。 */
  now?: () => number;
}

/** 文件元信息与实体定位记录。 */
interface StoredLocalFile {
  /** 文件实体实际所在的存储层。 */
  storage: "opfs" | "idb";
  /** 对外返回的文件元信息。 */
  record: LocalFileRecord;
  /** 每次成功提交生成的文件版本。 */
  version: string;
  /** OPFS 中不可复用的唯一物理文件名。 */
  opfsId?: string;
  /** OPFS 不可用时持久化在 IndexedDB 的实体。 */
  blob?: Blob;
}

/** 一次文件读取得到的实体和版本。 */
interface LocalFileContent {
  /** 文件内容。 */
  blob: Blob;
  /** 用于使旧对象 URL 失效的持久化版本。 */
  fingerprint: string;
  /** 与本次读取内容属于同一版本的文件元信息。 */
  record: LocalFileRecord;
}

const FILE_COLLECTION = "__local_files__";

/**
 * 校验集合与记录标识。
 * @param collection 业务集合名
 * @param id 集合内记录标识
 */
function assertDocumentKey(collection: string, id: string): void {
  assertRecordIdentifier("集合", collection);
  assertRecordIdentifier("记录", id);
}

/**
 * 创建浏览器默认对象 URL。
 * @param blob 文件内容
 * @returns 当前页面可展示的对象 URL
 */
function defaultCreateObjectUrl(blob: Blob): string {
  if (typeof URL.createObjectURL !== "function") {
    throw new LocalContentError("当前浏览器不支持本地文件预览", 503, 59003);
  }
  return URL.createObjectURL(blob);
}

/**
 * 释放浏览器默认对象 URL。
 * @param url 对象 URL
 */
function defaultRevokeObjectUrl(url: string): void {
  if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
}

/**
 * 判断一条读取结果是否为当前模块写出的文件记录。
 * @param value 底层读取结果
 * @returns 是否为文件记录
 */
function isStoredLocalFile(value: unknown): value is StoredLocalFile {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<StoredLocalFile>;
  return (
    (candidate.storage === "opfs" || candidate.storage === "idb") &&
    Boolean(candidate.record) &&
    typeof candidate.record?.id === "string"
  );
}

/**
 * 兼容早期文件记录并生成对象 URL 版本。
 * @param stored 文件记录
 * @returns 可在复写或删除时失效的版本
 */
function fileFingerprint(stored: StoredLocalFile): string {
  return (
    stored.version ||
    `${stored.record.createdAt}:${stored.record.byteSize}:${stored.record.mimeType}`
  );
}

/**
 * 用持久化元信息恢复 Blob MIME；OPFS getFile 和部分 IndexedDB 内容可能丢失 type。
 * @param blob 持久化文件实体
 * @param mimeType 文件记录中保存的 MIME
 * @returns 内容不变、MIME 已恢复的 Blob
 */
function restoreBlobMime(blob: Blob, mimeType: string): Blob {
  const restored = mimeType.trim();
  if (!restored || blob.type.toLowerCase() === restored.toLowerCase()) return blob;
  return blob.slice(0, blob.size, restored);
}

/**
 * 创建固定到单个用户作用域的本地内容存储。
 * @param userId 创建时捕获的用户标识
 * @param options 底层适配器与浏览器能力
 * @returns 本地内容存储
 */
export function createLocalContentStore(
  userId: string,
  options: LocalContentStoreOptions,
): LocalContentStore {
  const scope = assertLocalContentUserId(userId);
  const createObjectUrl = options.createObjectUrl ?? defaultCreateObjectUrl;
  const revokeObjectUrl = options.revokeObjectUrl ?? defaultRevokeObjectUrl;
  const now = options.now ?? Date.now;

  const readFileContent = async (id: string): Promise<LocalFileContent | undefined> => {
    assertLocalFileId(id);
    const stored = await options.adapter.get<unknown>(scope, FILE_COLLECTION, id);
    if (!isStoredLocalFile(stored)) {
      invalidateLocalAssetObjectUrl(scope, id);
      return undefined;
    }

    if (stored.storage === "idb") {
      if (typeof Blob !== "undefined" && stored.blob instanceof Blob) {
        return {
          blob: restoreBlobMime(stored.blob, stored.record.mimeType),
          fingerprint: fileFingerprint(stored),
          record: stored.record,
        };
      }
      invalidateLocalAssetObjectUrl(scope, id);
      return undefined;
    }

    if (!options.opfs) {
      throw new LocalContentError("浏览器 OPFS 当前不可用，无法读取本地文件", 503, 59003);
    }
    const physicalId = stored.opfsId ?? stored.record.id;
    const blob = await options.opfs.read(scope, physicalId);
    if (!blob) {
      invalidateLocalAssetObjectUrl(scope, id);
      return undefined;
    }
    return {
      blob: restoreBlobMime(blob, stored.record.mimeType),
      fingerprint: fileFingerprint(stored),
      record: stored.record,
    };
  };

  const commitFile = async (stored: StoredLocalFile, newPhysicalId?: string): Promise<void> => {
    let previous: StoredLocalFile | undefined;
    await options.adapter.update<StoredLocalFile>(
      scope,
      FILE_COLLECTION,
      stored.record.id,
      (current) => {
        previous = isStoredLocalFile(current) ? current : undefined;
        return stored;
      },
    );
    invalidateLocalAssetObjectUrl(scope, stored.record.id, stored.version);

    if (previous?.storage === "opfs" && options.opfs && previous.opfsId !== newPhysicalId) {
      try {
        await options.opfs.delete(scope, previous.opfsId ?? previous.record.id);
      } catch {
        return;
      }
    }
  };

  const putIndexedDbFile = async (stored: StoredLocalFile): Promise<void> => {
    await commitFile(stored);
  };

  const store: LocalContentStore = {
    async get<T>(collection: string, id: string) {
      assertDocumentKey(collection, id);
      return options.adapter.get<T>(scope, collection, id);
    },
    async put<T>(collection: string, id: string, value: T) {
      assertDocumentKey(collection, id);
      await options.adapter.put(
        scope,
        collection,
        id,
        normalizeLocalReferencesForScope(value, scope),
      );
    },
    async remove(collection: string, id: string) {
      assertDocumentKey(collection, id);
      await options.adapter.remove(scope, collection, id);
    },
    async list<T>(collection: string) {
      assertRecordIdentifier("集合", collection);
      return options.adapter.list<T>(scope, collection);
    },
    async listCollections() {
      const collections = await options.adapter.listCollections(scope);
      return collections.filter((collection) => collection !== FILE_COLLECTION).sort();
    },
    async update<T>(
      collection: string,
      id: string,
      change: (current: T | undefined) => T | undefined,
    ) {
      assertDocumentKey(collection, id);
      return options.adapter.update<T>(scope, collection, id, (current) => {
        const next = change(current);
        return next === undefined ? undefined : normalizeLocalReferencesForScope(next, scope);
      });
    },
    async putFile(id: string, blob: Blob, metadata: LocalFileMetadata = {}) {
      assertLocalFileId(id);
      const version = createLocalId();
      const record: LocalFileRecord = {
        id,
        fileName: metadata.fileName?.trim() || id,
        mimeType: metadata.mimeType?.trim() || blob.type || "application/octet-stream",
        byteSize: blob.size,
        createdAt: new Date(now()).toISOString(),
      };

      if (!options.opfs) {
        await putIndexedDbFile({
          storage: "idb",
          record,
          version,
          blob,
        });
        return record;
      }

      const physicalId = `${id}.${version}.bin`;
      try {
        await options.opfs.put(scope, physicalId, blob);
      } catch (error) {
        if (!isOpfsUnsupportedError(error)) throw error;
        await putIndexedDbFile({
          storage: "idb",
          record,
          version,
          blob,
        });
        return record;
      }

      try {
        await commitFile(
          {
            storage: "opfs",
            record,
            version,
            opfsId: physicalId,
          },
          physicalId,
        );
      } catch (error) {
        try {
          await options.opfs.delete(scope, physicalId);
        } catch {}
        throw error;
      }
      return record;
    },
    async ensureFile(id, load, metadata) {
      assertLocalFileId(id);
      return withLocalFileLock(scope, id, async () => {
        const existing = await readFileContent(id);
        if (existing) return existing.record;
        return store.putFile(id, await load(), metadata);
      });
    },
    async readFile(id: string) {
      return (await readFileContent(id))?.blob;
    },
    async deleteFile(id: string) {
      assertLocalFileId(id);
      let previous: StoredLocalFile | undefined;
      await options.adapter.update<StoredLocalFile>(scope, FILE_COLLECTION, id, (current) => {
        previous = isStoredLocalFile(current) ? current : undefined;
        return undefined;
      });
      invalidateLocalAssetObjectUrl(scope, id);
      if (previous?.storage === "opfs") {
        if (!options.opfs) {
          throw new LocalContentError("浏览器 OPFS 当前不可用，无法删除本地文件", 503, 59003);
        }
        await options.opfs.delete(scope, previous.opfsId ?? previous.record.id);
      }
    },
    async listFileRecords() {
      const rows = await options.adapter.list<unknown>(scope, FILE_COLLECTION);
      return rows
        .flatMap(({ value }) => (isStoredLocalFile(value) ? [value.record] : []))
        .sort((left, right) => left.id.localeCompare(right.id));
    },
    async fileUrl(id: string) {
      const generation = getLocalFileUrlGeneration();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const content = await readFileContent(id);
        if (!isLocalFileUrlGenerationCurrent(generation)) {
          throw new LocalContentError("本地文件地址已随页面退出释放", 409, 59003);
        }
        if (!content) {
          throw new LocalContentError("本地文件不存在或已丢失", 404, 59004);
        }
        const url = getManagedObjectUrl(
          scope,
          id,
          content.blob,
          content.fingerprint,
          createObjectUrl,
          revokeObjectUrl,
        );
        if (url) return url;
      }
      throw new LocalContentError("本地文件正在更新，请稍后重试", 503, 59003);
    },
  };
  return store;
}
