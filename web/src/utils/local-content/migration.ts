import { LocalContentError } from "./errors";
import {
  collectLocalAssetIds,
  isRecord,
  isValidCollectionName,
  LOCAL_ASSET_ID_PATTERN,
  sanitizeContent,
  sha256Blob,
  sha256Text,
  stableStringify,
  throwIfAborted,
} from "./transfer-format";
import type { LocalContentStoreLike, TransferProgress } from "./transfer-types";

/** 远端迁移中的一条创作文档。 */
export interface MigrationRecord {
  /** 本地目标集合名。 */
  collection: string;
  /** 稳定文档 ID。 */
  id: string;
  /** 原始 JSON；素材地址必须先经 remoteFile 下载。 */
  value: unknown;
}

/** 远端迁移中的一个文件。 */
export interface MigrationRemoteFile {
  /** 在本次快照内唯一的文件键。 */
  key: string;
  /** 文档中出现的旧地址。 */
  sourceUrl: string;
  /** 同一文件在文档中的其他别名。 */
  references?: string[];
  /** 原文件名。 */
  fileName: string;
  /** MIME 类型。 */
  mimeType: string;
}

/** 一次远端只读快照。 */
export interface MigrationSnapshot {
  /** 待迁移的文档。 */
  collections: Array<{
    /** 集合名。 */
    name: string;
    /** 集合中的文档。 */
    records: Array<{ id: string; value: unknown }>;
  }>;
  /** 文档引用的远端文件。 */
  files: MigrationRemoteFile[];
}

/** 远端快照分页。 */
export interface MigrationPage extends MigrationSnapshot {
  /** 下一页游标；null 或省略表示结束。 */
  nextCursor?: string | null;
}

/** 远程分页读取参数。 */
export interface MigrationReadContext {
  /** 上一页返回的游标；首页为 null。 */
  cursor: string | null;
  /** 取消信号。 */
  signal?: AbortSignal;
}

/** 远程文件读取参数。 */
export type MigrationFileReader = (
  file: MigrationRemoteFile,
  signal?: AbortSignal,
) => Promise<Blob>;

/** 旧数据迁移选项。 */
export interface MigrateRemoteContentOptions {
  /** 当前用户本地存储。 */
  store: LocalContentStoreLike;
  /** 显式注入的云端分页读取；迁移不会调用默认 API 请求层。 */
  remoteRead: (context: MigrationReadContext) => Promise<MigrationPage>;
  /** 显式注入的云端文件读取。 */
  remoteFile: MigrationFileReader;
  /** 标识这份远端数据源；与内容摘要共同用于幂等回执。 */
  sourceKey: string;
  /** 可选稳定本地文件 ID 生成器。 */
  newFileId?: (file: MigrationRemoteFile, blob: Blob) => string | Promise<string>;
  /** 进度回调。 */
  onProgress?: (progress: TransferProgress) => void;
  /** 取消信号。 */
  signal?: AbortSignal;
  /** 当前时间提供器。 */
  now?: () => Date;
}

/** 可交给迁移核心的显式远端数据源。 */
export type MigrateRemoteContentSource = Pick<
  MigrateRemoteContentOptions,
  "remoteRead" | "remoteFile" | "sourceKey"
> &
  Partial<Pick<MigrateRemoteContentOptions, "newFileId" | "now">>;

/** 迁移摘要。 */
export interface MigrationResult {
  /** 新写入文档数。 */
  records: number;
  /** 新写入文件数。 */
  files: number;
  /** 已有相同迁移回执时为 true。 */
  skipped: boolean;
}

/** 迁移完成回执存放的内部集合。 */
const MIGRATION_RECEIPTS = "_local-content-migration-receipts";

/**
 * 将显式读取到的旧云端创作内容迁入当前账号本地。
 * 所有云端访问都只经 remoteRead / remoteFile；完成前不会删除云端。
 * @param options 存储、云端读取函数、进度和取消信号。
 * @returns 本次迁移摘要。
 */
export async function migrateRemoteContent(
  options: MigrateRemoteContentOptions,
): Promise<MigrationResult> {
  const {
    store,
    remoteRead,
    remoteFile,
    sourceKey,
    newFileId = defaultFileId,
    onProgress,
    signal,
    now = () => new Date(),
  } = options;
  const snapshot = await readAllPages(remoteRead, signal, onProgress);
  const normalized = normalizeSnapshot(snapshot);
  const sourceHash = await sha256Text(
    stableStringify({
      sourceKey,
      collections: normalized.collections,
      files: normalized.files,
    }),
  );
  const receiptId = await sha256Text(sourceKey);
  const receipt = await store.get<unknown>(MIGRATION_RECEIPTS, receiptId);
  if (isRecord(receipt) && receipt.sourceHash === sourceHash) {
    report(onProgress, "verify", 1, 1);
    return { records: 0, files: 0, skipped: true };
  }

  const downloaded: Array<{
    file: MigrationRemoteFile;
    blob: Blob;
    hash: string;
    id: string;
    exists: boolean;
  }> = [];
  const replacements = new Map<string, string>();
  const assetIdReplacements = new Map<string, string>();
  const downloadedById = new Map<string, (typeof downloaded)[number]>();
  for (const [index, file] of normalized.files.entries()) {
    throwIfAborted(signal);
    const blob = await remoteFile(file, signal);
    throwIfAborted(signal);
    const hash = await sha256Blob(blob);
    let id = await newFileId(file, blob);
    assertAssetId(id);
    const existing = await store.readFile(id);
    if (existing && (await sha256Blob(existing)) !== hash) {
      id = await collisionFreeFileId(store, hash, newFileId, file, blob);
    }
    const idExists = await store.readFile(id);
    const existingDownload = downloadedById.get(id);
    if (existingDownload && existingDownload.hash !== hash) {
      throw new LocalContentError("不同旧素材被映射到了同一本地 ID", 409, 59039);
    }
    if (!existingDownload) {
      const item = { file, blob, hash, id, exists: Boolean(idExists) };
      downloaded.push(item);
      downloadedById.set(id, item);
    }
    if (/^[1-9]\d*$/.test(file.key)) assetIdReplacements.set(file.key, id);
    replacements.set(file.sourceUrl, `local-asset:${id}`);
    for (const reference of file.references ?? []) {
      replacements.set(reference, `local-asset:${id}`);
    }
    report(onProgress, "download", index + 1, normalized.files.length, file.fileName);
  }

  const records = dedupeMigratedRecords(
    normalized.collections.flatMap((collection) =>
      collection.records.map((record) => {
        const remappedValue =
          collection.name === "task-outputs" &&
          isRecord(record.value) &&
          assetIdReplacements.has(String(record.value.id ?? ""))
            ? {
                ...record.value,
                id: assetIdReplacements.get(String(record.value.id)),
              }
            : record.value;
        return {
          collection: collection.name,
          id:
            (collection.name === "assets" || collection.name === "generated") &&
            assetIdReplacements.has(record.id)
              ? assetIdReplacements.get(record.id)!
              : record.id,
          value: sanitizeContent(
            replaceMigrationReferences(remappedValue, replacements, assetIdReplacements, [
              collection.name,
            ]),
            `${collection.name}.${record.id}`,
          ),
        };
      }),
    ),
  );
  for (const record of records) {
    for (const id of collectLocalAssetIds(record.value)) {
      if (!downloaded.some((file) => file.id === id)) {
        throw new LocalContentError(`迁移文档引用了未知文件 ${id}`, 400, 59031);
      }
    }
  }

  const recordsToWrite: typeof records = [];
  for (const record of records) {
    throwIfAborted(signal);
    const current = await store.get(record.collection, record.id);
    if (current === undefined) {
      recordsToWrite.push(record);
    } else if (stableStringify(current) !== stableStringify(record.value)) {
      throw new LocalContentError(
        `本机已有同 ID 的不同内容：${record.collection}/${record.id}`,
        409,
        59032,
      );
    }
  }
  const filesToWrite = downloaded.filter((file) => !file.exists);
  const createdFiles: string[] = [];
  const createdRecords: typeof records = [];
  let receiptWritten = false;
  try {
    for (const file of filesToWrite) {
      throwIfAborted(signal);
      await store.putFile(file.id, file.blob, {
        fileName: file.file.fileName,
        mimeType: file.file.mimeType || file.blob.type,
      });
      createdFiles.push(file.id);
    }
    for (const record of recordsToWrite) {
      throwIfAborted(signal);
      await store.put(record.collection, record.id, record.value);
      createdRecords.push(record);
    }
    throwIfAborted(signal);
    await store.put(MIGRATION_RECEIPTS, receiptId, {
      sourceKey,
      sourceHash,
      completedAt: now().toISOString(),
    });
    receiptWritten = true;
    report(onProgress, "verify", 1, 1);
  } catch (error) {
    if (receiptWritten) await store.remove(MIGRATION_RECEIPTS, receiptId);
    for (const record of [...createdRecords].reverse()) {
      await store.remove(record.collection, record.id);
    }
    for (const id of [...createdFiles].reverse()) await store.deleteFile(id);
    throw error;
  }
  return {
    records: recordsToWrite.length,
    files: filesToWrite.length,
    skipped: false,
  };
}

/** 循显式游标读完整个远端正快照。 */
async function readAllPages(
  remoteRead: MigrateRemoteContentOptions["remoteRead"],
  signal: AbortSignal | undefined,
  onProgress: ((progress: TransferProgress) => void) | undefined,
): Promise<MigrationSnapshot> {
  const collections: MigrationSnapshot["collections"] = [];
  const files: MigrationRemoteFile[] = [];
  let cursor: string | null = null;
  let pageNumber = 0;
  do {
    throwIfAborted(signal);
    const page = await remoteRead({ cursor, signal });
    collections.push(...page.collections);
    files.push(...page.files);
    pageNumber += 1;
    report(onProgress, "scan", pageNumber, page.nextCursor ? pageNumber + 1 : pageNumber);
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return { collections, files };
}

/** 校验远端快照并合并重复集合。 */
function normalizeSnapshot(snapshot: MigrationSnapshot): MigrationSnapshot {
  const collections = new Map<string, Map<string, unknown>>();
  for (const collection of snapshot.collections) {
    if (!isValidCollectionName(collection.name)) {
      throw new LocalContentError(`云端集合名无效：${collection.name}`, 400, 59033);
    }
    const records = collections.get(collection.name) ?? new Map<string, unknown>();
    for (const record of collection.records) {
      if (!record.id) throw new LocalContentError("云端创作内容缺少 ID", 400, 59034);
      if (records.has(record.id)) {
        throw new LocalContentError(
          `云端内容 ID 重复：${collection.name}/${record.id}`,
          400,
          59035,
        );
      }
      records.set(record.id, record.value);
    }
    collections.set(collection.name, records);
  }
  const keys = new Set<string>();
  for (const file of snapshot.files) {
    if (!file.key || !file.sourceUrl || keys.has(file.key)) {
      throw new LocalContentError("云端文件清单重复或缺少标识", 400, 59036);
    }
    keys.add(file.key);
  }
  return {
    collections: Array.from(collections, ([name, records]) => ({
      name,
      records: Array.from(records, ([id, value]) => ({ id, value })),
    })),
    files: [...snapshot.files],
  };
}

/** 按原地址替换为本地稳定引用。 */
function replaceMigrationReferences(
  value: unknown,
  replacements: ReadonlyMap<string, string>,
  assetIds: ReadonlyMap<string, string>,
  path: readonly string[],
): unknown {
  if (path.at(-1) === "runtimeInput") return value;
  if (typeof value === "string") {
    const local = /^local-asset:(\d+)$/.exec(value);
    if (local?.[1] && assetIds.has(local[1])) return `local-asset:${assetIds.get(local[1])}`;
    return replacements.get(value) ?? value;
  }
  if (typeof value === "number") return value;
  if (Array.isArray(value)) {
    return value.map((item) => replaceMigrationReferences(item, replacements, assetIds, path));
  }
  if (!isRecord(value)) return value;
  const assetLike =
    typeof value.url === "string" ||
    typeof value.src === "string" ||
    typeof value.media_type === "string" ||
    typeof value.mediaType === "string" ||
    typeof value.mime_type === "string" ||
    typeof value.mimeType === "string";
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (ASSET_ID_KEYS.has(key)) {
        const oldId = item === undefined || item === null ? "" : String(item);
        return [key, assetIds.get(oldId) ?? item];
      }
      if (key === "id" && assetLike) {
        const oldId = String(item ?? "");
        return [key, assetIds.get(oldId) ?? item];
      }
      if (ASSET_ID_ARRAY_KEYS.has(key) && Array.isArray(item)) {
        return [key, item.map((entry) => assetIds.get(String(entry)) ?? entry)];
      }
      return [key, replaceMigrationReferences(item, replacements, assetIds, [...path, key])];
    }),
  );
}

/** 合并目标 ID 相同的记录；值不同则拒绝，避免后写静默覆盖先写。 */
function dedupeMigratedRecords(
  records: readonly {
    collection: string;
    id: string;
    value: unknown;
  }[],
): Array<{ collection: string; id: string; value: unknown }> {
  const grouped = new Map<string, { collection: string; id: string; value: unknown }>();
  for (const record of records) {
    const key = `${record.collection}\u0000${record.id}`;
    const current = grouped.get(key);
    if (!current) {
      grouped.set(key, record);
      continue;
    }
    if (stableStringify(current.value) !== stableStringify(record.value)) {
      throw new LocalContentError(
        `迁移目标出现冲突：${record.collection}/${record.id}`,
        409,
        59040,
      );
    }
  }
  return Array.from(grouped.values());
}

/** 单值素材引用字段。 */
const ASSET_ID_KEYS = new Set(["assetId", "asset_id", "coverAssetId", "cover_asset_id"]);

/** 数组素材引用字段。 */
const ASSET_ID_ARRAY_KEYS = new Set(["images", "videos", "audios", "assetIds", "asset_ids"]);

/** 默认按文件内容摘要生成稳定十进制 ID。 */
export async function defaultFileId(file: MigrationRemoteFile, blob: Blob): Promise<string> {
  const hash = await sha256Text(`${file.key}\u0000${await sha256Blob(blob)}`);
  const value = 1_000_000_000_000 + (Number.parseInt(hash.slice(0, 14), 16) % 8_000_000_000_000);
  return String(value);
}

/** 文件 ID 冲突时使用摘要与现有 ID 数生成备用值。 */
async function collisionFreeFileId(
  store: LocalContentStoreLike,
  hash: string,
  generator: NonNullable<MigrateRemoteContentOptions["newFileId"]>,
  file: MigrationRemoteFile,
  blob: Blob,
): Promise<string> {
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    const generated = await generator(file, blob);
    const seed = await sha256Text(`${hash}\u0000${generated}\u0000${attempt}`);
    const id = String(
      1_000_000_000_000 + (Number.parseInt(seed.slice(0, 14), 16) % 8_000_000_000_000),
    );
    if (!(await store.readFile(id))) return id;
  }
  throw new LocalContentError("无法生成本地文件 ID", 500, 59037);
}

/** 校验本地文件 ID。 */
function assertAssetId(id: string): void {
  if (!LOCAL_ASSET_ID_PATTERN.test(id)) {
    throw new LocalContentError("本地文件 ID 生成器返回了无效值", 500, 59038);
  }
}

/** 发出迁移进度。 */
function report(
  callback: ((progress: TransferProgress) => void) | undefined,
  phase: TransferProgress["phase"],
  completed: number,
  total: number,
  label?: string,
): void {
  callback?.({ phase, completed, total, ...(label ? { label } : {}) });
}
