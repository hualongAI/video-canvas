import type { LocalContentRequest } from "./routes-types";
import { LocalContentError } from "./errors";
import { createIndexedDbAdapter } from "./browser-adapters";
import {
  deleteLocalDraft,
  readLocalDraft,
  readLocalDrafts,
  writeLocalDraft,
} from "./draft-transfer";
import { getLocalContentStore } from "./store";
import {
  collectLocalAssetIds,
  fileOffsets,
  invalidBackup,
  isRecord,
  isValidCollectionName,
  LOCAL_ASSET_ID_PATTERN,
  MAX_BACKUP_FILES,
  MAX_BACKUP_MANIFEST_BYTES,
  MAX_BACKUP_RECORDS_PER_COLLECTION,
  packBackupArchive,
  parseBackupArchive,
  sanitizeContent,
  sha256Blob,
  sha256Text,
  stableStringify,
  throwIfAborted,
} from "./transfer-format";
import type {
  LocalBackupFile,
  LocalBackupDraft,
  LocalBackupManifest,
  LocalBackupRecord,
  LocalBackupResult,
  LocalContentStoreLike,
  LocalFileRecord,
  LocalRestoreResult,
  TransferPhase,
  TransferProgress,
} from "./transfer-types";
import { getCurrentUserId } from "@/utils/storage/user-id";

export type {
  LocalBackupDraft,
  LocalBackupFile,
  LocalBackupManifest,
  LocalBackupRecord,
  LocalBackupResult,
  LocalContentStoreLike,
  LocalFileRecord,
  LocalRestoreResult,
  TransferPhase,
  TransferProgress,
} from "./transfer-types";

/** 默认纳入备份的全部用户创作集合。 */
export const LOCAL_CONTENT_COLLECTIONS = [
  "canvas-projects",
  "assets",
  "library",
  "folders",
  "generated",
  "tasks",
  "task-submissions",
  "task-outputs",
  "conversations",
  "conversation-records",
  "conversation-submissions",
  "agent.sessions",
  "agent.events",
  "agent.runs",
  "agent.approvals",
  "agent.watches",
  "agent.feedback",
  "agent.runtimeTasks",
  "agent.steers",
  "drama.sources",
  "drama.sourceLinks",
  "drama.dramas",
  "drama.episodes",
  "drama.jobs",
  "drama.segments",
  "drama.prompts",
  "drama.assets",
  "drama.assetNodes",
  "drama.assetPrompts",
  "drama.runtimeTasks",
  "creative.canvasHandoffs",
  "marketing.projects",
  "marketing.rounds",
  "marketing.scripts",
  "marketing.prompts",
  "marketing.runtimeTasks",
  "storyboard.jobs",
  "storyboard.runtimeTasks",
] as const;
/** 备份只允许导回已知创作集合。 */
const LOCAL_CONTENT_COLLECTION_SET = new Set<string>(LOCAL_CONTENT_COLLECTIONS);

/** 导出选项。 */
export interface CreateLocalBackupOptions {
  /** 当前用户存储。 */
  store: LocalContentStoreLike;
  /** 与 store 同时捕获的当前用户 ID。 */
  userId?: string;
  /** 要导出的集合；默认使用完整创作集合清单。 */
  collections?: readonly string[];
  /** 进度回调。 */
  onProgress?: (progress: TransferProgress) => void;
  /** 取消信号。 */
  signal?: AbortSignal;
  /** 当前时间提供器，测试可固定。 */
  now?: () => Date;
  /** 草稿读取器；默认读取现有画布草稿数据库。 */
  draftReader?: (userId: string, signal?: AbortSignal) => Promise<LocalBackupDraft[]>;
}

/** 导入选项。 */
export interface ImportLocalBackupOptions {
  /** 当前用户存储；备份只能导入当前账号。 */
  store: LocalContentStoreLike;
  /** 与 store 同时捕获的当前用户 ID；备份含草稿时必填。 */
  userId?: string;
  /** 用户选择的备份文件。 */
  blob: Blob;
  /** 进度回调。 */
  onProgress?: (progress: TransferProgress) => void;
  /** 取消信号。 */
  signal?: AbortSignal;
  /** 读取当前账号一张草稿，测试可替换。 */
  readDraft?: (userId: string, canvasId: string) => Promise<unknown>;
  /** 写入当前账号一张草稿，测试可替换。 */
  writeDraft?: (userId: string, draft: LocalBackupDraft) => Promise<void>;
  /** 删除当前账号一张草稿，测试可替换。 */
  deleteDraft?: (userId: string, canvasId: string) => Promise<void>;
}

/** 画布导出扩展文件。 */
interface CanvasTransferFile extends LocalBackupFile {
  /** 兼容旧页面读取的素材键。 */
  contentHash: string;
  /** 原始本地文件 ID。 */
  localAssetId: string;
  /** base64 文件内容。 */
  data: string;
}

/** 本地画布导出文档，版本 2 在旧 schema 上附带文件。 */
interface LocalCanvasExportDocument {
  /** 固定旧格式标识。 */
  format: string;
  /** 导出格式版本。 */
  version: number;
  /** 导出时间。 */
  exportedAt: string;
  /** 应用版本。 */
  appVersion: string;
  /** 画布文档。 */
  canvas: {
    /** 标题。 */
    title: string;
    /** 节点。 */
    nodes: Array<Record<string, unknown>>;
    /** 连线。 */
    edges: Array<Record<string, unknown>>;
  };
  /** 旧 schema 的素材索引。 */
  assets: Record<string, unknown>;
  /** 本地扩展文件。 */
  localFiles: CanvasTransferFile[];
}

/** IndexedDB 中保存的本地文件元信息。 */
interface StoredLocalFile {
  /** 文件实体所在层。 */
  storage: "opfs" | "idb";
  /** 公开文件元信息。 */
  record: LocalFileRecord;
}

/** 同一操作捕获的本地存储与用户身份。 */
export interface LocalContentTransferContext {
  /** 固定用户作用域的本地存储。 */
  store: LocalContentStoreLike;
  /** 对应登录用户 ID。 */
  userId: string;
}

/** 当前用户存储提供器，供集成入口替换默认实现。 */
let storeProvider:
  | (() =>
      | LocalContentStoreLike
      | LocalContentTransferContext
      | Promise<LocalContentStoreLike | LocalContentTransferContext>)
  | null = null;

/**
 * 注入当前登录用户的本地存储。
 * @param provider 获取当前账号存储的函数。
 */
export function configureLocalContentTransferStore(
  provider:
    | (() =>
        | LocalContentStoreLike
        | LocalContentTransferContext
        | Promise<LocalContentStoreLike | LocalContentTransferContext>)
    | null,
): void {
  storeProvider = provider;
}

/**
 * 导出全部用户创作内容和本地文件。
 * @param options 存储、集合清单、进度和取消信号。
 * @returns 可下载备份。
 */
export async function createLocalContentBackup(
  options: CreateLocalBackupOptions,
): Promise<LocalBackupResult> {
  const {
    store,
    userId,
    collections = LOCAL_CONTENT_COLLECTIONS,
    onProgress,
    signal,
    now = () => new Date(),
  } = options;
  report(onProgress, "scan", 0, collections.length);

  const actualCollections = (await store.listCollections?.()) ?? [];
  const unregistered = actualCollections.filter(
    (name) =>
      !name.startsWith("__local_") &&
      !name.startsWith("_local-") &&
      !LOCAL_CONTENT_COLLECTION_SET.has(name),
  );
  if (unregistered.length > 0) {
    throw new LocalContentError(`以下创作集合尚未纳入备份：${unregistered.join("、")}`, 500, 59027);
  }

  const records: LocalBackupRecord[] = [];
  const grouped = new Map<string, Array<{ id: string; value: unknown }>>();
  for (const [index, collection] of collections.entries()) {
    throwIfAborted(signal);
    if (!isValidCollectionName(collection)) throw invalidBackup(`集合名无效：${collection}`);
    if (!LOCAL_CONTENT_COLLECTION_SET.has(collection)) {
      throw new LocalContentError(`集合 ${collection} 不属于创作内容`, 400, 59026);
    }
    const values = await store.list<unknown>(collection);
    if (values.length > MAX_BACKUP_RECORDS_PER_COLLECTION) {
      throw new LocalContentError(`集合 ${collection} 内容过多`, 413, 59016);
    }
    const sanitized = values.map(({ id, value }) => ({
      id,
      value: sanitizeContent(value, `${collection}.${id}`),
    }));
    grouped.set(collection, sanitized);
    for (const item of sanitized) records.push({ collection, ...item });
    report(onProgress, "scan", index + 1, collections.length, collection);
  }

  const referencedIds = new Set<string>();
  for (const record of records) {
    for (const id of collectLocalAssetIds(record.value)) referencedIds.add(id);
  }
  const capturedUserId = store.listFileRecords ? userId : (userId ?? getCurrentUserId());
  if (!store.listFileRecords && !capturedUserId) {
    throw new LocalContentError("未登录，无法导出本地内容", 401, 59023);
  }
  const drafts = capturedUserId
    ? await (options.draftReader ?? readLocalDrafts)(capturedUserId, signal)
    : [];
  const sanitizedDrafts = drafts.map((draft) => ({
    canvasId: draft.canvasId,
    value: sanitizeContent(draft.value, `drafts.${draft.canvasId}`),
  }));
  for (const draft of sanitizedDrafts) {
    for (const id of collectLocalAssetIds(draft.value)) referencedIds.add(id);
  }
  const selectedFiles = await collectFileRecords(store, capturedUserId ?? "");
  if (selectedFiles.length > MAX_BACKUP_FILES) {
    throw new LocalContentError("本地文件数量过多，无法导出", 413, 59017);
  }
  for (const id of referencedIds) {
    if (!selectedFiles.some((file) => file.id === id)) {
      throw invalidBackup(`画布引用的本地文件 ${id} 不存在`);
    }
  }
  assertTaskAssetReferences(records, new Set(selectedFiles.map((file) => file.id)), invalidBackup);

  const fileBlobs: Blob[] = [];
  const files: LocalBackupFile[] = [];
  let fileBytes = 0;
  for (const [index, file] of selectedFiles.entries()) {
    throwIfAborted(signal);
    const blob = await store.readFile(file.id);
    if (!blob) throw invalidBackup(`本地文件 ${file.id} 读取失败`);
    if (blob.size !== file.byteSize) throw invalidBackup(`本地文件 ${file.id} 大小不一致`);
    const hash = await sha256Blob(blob);
    fileBlobs.push(blob);
    files.push({
      assetId: file.id,
      fileName: file.fileName,
      mimeType: file.mimeType || blob.type || "application/octet-stream",
      byteSize: blob.size,
      sha256: hash,
    });
    fileBytes += blob.size;
    report(onProgress, "read", index + 1, selectedFiles.length, file.fileName);
  }

  const collectionsWithRecords = collections
    .map((name) => ({ name, records: grouped.get(name) ?? [] }))
    .filter((collection) => collection.records.length > 0);
  const baseManifest = {
    format: "video-canvas/local-content-backup" as const,
    version: 2 as const,
    exportedAt: now().toISOString(),
    collections: collectionsWithRecords,
    records,
    files,
    drafts: sanitizedDrafts,
  };
  const contentHash = await sha256Text(stableStringify(baseManifest));
  const manifest: LocalBackupManifest = { ...baseManifest, contentHash };
  const blob = packBackupArchive(manifest, fileBlobs);
  return {
    blob,
    fileName: `video-canvas-backup-${manifest.exportedAt.slice(0, 10)}.vcbak`,
    manifest,
    fileBytes,
  };
}

/**
 * 完整解析、校验后恢复备份。
 * 文档或文件 ID 已存在但内容不同会拒绝整包，避免覆盖现有内容。
 * @param options 当前用户存储、备份文件和进度。
 * @returns 恢复摘要。
 */
export async function importLocalContentBackup(
  options: ImportLocalBackupOptions,
): Promise<LocalRestoreResult> {
  const {
    store,
    userId,
    blob,
    onProgress,
    signal,
    readDraft = readLocalDraft,
    writeDraft = writeLocalDraft,
    deleteDraft = deleteLocalDraft,
  } = options;
  report(onProgress, "validate", 0, 1);
  const manifest = await validateBackupManifest(blob);
  throwIfAborted(signal);

  const existingRecords = new Map<string, unknown>();
  const recordsToWrite: LocalBackupRecord[] = [];
  let skippedRecords = 0;
  for (const [index, record] of manifest.records.entries()) {
    throwIfAborted(signal);
    const key = recordKey(record.collection, record.id);
    const current = await store.get(record.collection, record.id);
    existingRecords.set(key, current);
    if (current === undefined) {
      recordsToWrite.push(record);
    } else if (stableStringify(current) === stableStringify(record.value)) {
      skippedRecords += 1;
    } else {
      throw new LocalContentError(
        `本地已有同 ID 内容：${record.collection}/${record.id}`,
        409,
        59018,
      );
    }
    report(onProgress, "validate", index + 1, manifest.records.length, record.id);
  }

  const archive = await parseBackupArchive(blob);
  const offsets = fileOffsets(archive.dataOffset, manifest.files);
  const filesToWrite: Array<{ metadata: LocalBackupFile; blob: Blob }> = [];
  let skippedFiles = 0;
  for (const [index, file] of manifest.files.entries()) {
    throwIfAborted(signal);
    const current = await store.readFile(file.assetId);
    if (current) {
      if (current.size !== file.byteSize || (await sha256Blob(current)) !== file.sha256) {
        throw new LocalContentError(`本地文件 ID 冲突：${file.assetId}`, 409, 59019);
      }
      skippedFiles += 1;
      continue;
    }
    const offset = offsets[index];
    if (offset === undefined) throw invalidBackup(`文件 ${file.assetId} 偏移无效`);
    const fileBlob = blob.slice(offset, offset + file.byteSize, file.mimeType);
    if (fileBlob.size !== file.byteSize || (await sha256Blob(fileBlob)) !== file.sha256) {
      throw invalidBackup(`文件 ${file.fileName} 校验失败`);
    }
    filesToWrite.push({ metadata: file, blob: fileBlob });
    report(onProgress, "validate", index + 1, manifest.files.length, file.fileName);
  }

  const draftsToWrite: LocalBackupDraft[] = [];
  let skippedDrafts = 0;
  if (manifest.drafts.length > 0 && !userId) {
    throw new LocalContentError("导入草稿时缺少当前用户", 401, 59024);
  }
  for (const draft of manifest.drafts) {
    throwIfAborted(signal);
    const current = await readDraft(userId ?? "", draft.canvasId);
    if (current === undefined) {
      draftsToWrite.push(draft);
    } else if (stableStringify(current) === stableStringify(draft.value)) {
      skippedDrafts += 1;
    } else {
      throw new LocalContentError(`本机已有画布 ${draft.canvasId} 的不同草稿`, 409, 59025);
    }
  }

  const createdFiles: string[] = [];
  const createdRecords: LocalBackupRecord[] = [];
  const createdDrafts: string[] = [];
  try {
    for (const [index, file] of filesToWrite.entries()) {
      throwIfAborted(signal);
      await store.putFile(file.metadata.assetId, file.blob, {
        fileName: file.metadata.fileName,
        mimeType: file.metadata.mimeType,
      });
      createdFiles.push(file.metadata.assetId);
      report(onProgress, "write", index + 1, filesToWrite.length, file.metadata.fileName);
    }
    for (const [index, record] of recordsToWrite.entries()) {
      throwIfAborted(signal);
      await store.put(record.collection, record.id, record.value);
      createdRecords.push(record);
      report(onProgress, "write", index + 1, recordsToWrite.length, record.id);
    }
    for (const draft of draftsToWrite) {
      throwIfAborted(signal);
      await writeDraft(userId ?? "", draft);
      createdDrafts.push(draft.canvasId);
    }
    await verifyRestoredReferences(store, recordsToWrite, signal);
  } catch (error) {
    await rollbackRestore(
      store,
      createdFiles,
      createdRecords,
      existingRecords,
      createdDrafts,
      userId ?? "",
      deleteDraft,
    );
    throw error;
  }
  report(onProgress, "verify", 1, 1);
  return {
    records: recordsToWrite.length,
    files: filesToWrite.length,
    skippedRecords,
    skippedFiles,
    drafts: draftsToWrite.length,
    skippedDrafts,
  };
}

/**
 * 只解析备份清单，供 UI 和测试预检。
 * @param blob 备份文件。
 * @returns 已验签的清单。
 */
export async function readLocalBackupManifest(blob: Blob): Promise<LocalBackupManifest> {
  return validateBackupManifest(blob);
}

/**
 * 处理兼容现有画布 API 的本地导出/导入请求。
 * 集成入口需先调用 configureLocalContentTransferStore 注入当前账号存储。
 * @param request 本地业务请求。
 * @returns 现有 CanvasExportResultDto / CanvasImportResultDto 兼容数据。
 */
export async function handleTransferRequest(
  request: LocalContentRequest,
): Promise<{ data: unknown } | undefined> {
  const exportMatch = /^\/canvas\/([^/]+)\/export(?:\?.*)?$/.exec(request.url);
  if (request.method === "get" && exportMatch?.[1]) {
    const context = await currentTransferContext();
    return {
      data: await exportCanvasDocument(
        context.store,
        context.userId,
        decodeURIComponent(exportMatch[1]),
        request.signal,
      ),
    };
  }
  if (request.method === "post" && /^\/canvas\/import(?:\?.*)?$/.test(request.url)) {
    const document = isRecord(request.data) ? request.data.document : undefined;
    if (!isRecord(document)) throw invalidBackup("导入文档无效");
    const context = await currentTransferContext();
    return { data: await importCanvasDocument(context.store, document, request.signal) };
  }
  return undefined;
}

/** 在同一时刻捕获登录用户和对应 store。 */
async function currentTransferContext(): Promise<LocalContentTransferContext> {
  if (storeProvider) {
    const provided = await storeProvider();
    if ("store" in provided) return provided;
    const userId = getCurrentUserId();
    if (!userId) throw new LocalContentError("未登录，无法访问本地内容", 401, 59002);
    return { store: provided, userId };
  }
  const userId = getCurrentUserId();
  if (!userId) throw new LocalContentError("未登录，无法访问本地内容", 401, 59002);
  return { store: getLocalContentStore(userId), userId };
}

/** 校验备份清单、引用关系和大小限制。 */
async function validateBackupManifest(blob: Blob): Promise<LocalBackupManifest> {
  const parsed = await parseBackupArchive(blob);
  const manifest = parsed.manifest;
  if (
    manifest.format !== "video-canvas/local-content-backup" ||
    (manifest.version !== 1 && manifest.version !== 2) ||
    typeof manifest.exportedAt !== "string" ||
    !Array.isArray(manifest.collections) ||
    !Array.isArray(manifest.records) ||
    !Array.isArray(manifest.files) ||
    typeof manifest.contentHash !== "string"
  ) {
    throw invalidBackup("备份清单字段无效");
  }
  if (manifest.files.length > MAX_BACKUP_FILES) throw invalidBackup("备份文件数量过多");
  if (new TextEncoder().encode(JSON.stringify(manifest)).byteLength > MAX_BACKUP_MANIFEST_BYTES) {
    throw invalidBackup("备份清单过大");
  }

  const normalizedRecords: LocalBackupRecord[] = [];
  const collectionSizes = new Map<string, number>();
  const recordIds = new Set<string>();
  for (const value of manifest.records) {
    if (
      !isRecord(value) ||
      typeof value.collection !== "string" ||
      typeof value.id !== "string" ||
      !isValidCollectionName(value.collection) ||
      !LOCAL_CONTENT_COLLECTION_SET.has(value.collection) ||
      value.id.length === 0
    ) {
      throw invalidBackup("备份文档字段无效");
    }
    const size = (collectionSizes.get(value.collection) ?? 0) + 1;
    if (size > MAX_BACKUP_RECORDS_PER_COLLECTION) throw invalidBackup("备份文档数量过多");
    collectionSizes.set(value.collection, size);
    const recordKey = `${value.collection}\u0000${value.id}`;
    if (recordIds.has(recordKey)) throw invalidBackup("备份包含重复文档 ID");
    recordIds.add(recordKey);
    normalizedRecords.push({
      collection: value.collection,
      id: value.id,
      value: sanitizeContent(value.value),
    });
  }

  const files: LocalBackupFile[] = [];
  const fileIds = new Set<string>();
  let expectedFileBytes = 0;
  for (const value of manifest.files) {
    if (
      !isRecord(value) ||
      typeof value.assetId !== "string" ||
      !LOCAL_ASSET_ID_PATTERN.test(value.assetId) ||
      typeof value.fileName !== "string" ||
      typeof value.mimeType !== "string" ||
      !Number.isSafeInteger(value.byteSize) ||
      Number(value.byteSize) < 0 ||
      typeof value.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.sha256)
    ) {
      throw invalidBackup("备份文件字段无效");
    }
    if (fileIds.has(value.assetId)) throw invalidBackup("备份包含重复文件 ID");
    fileIds.add(value.assetId);
    expectedFileBytes += Number(value.byteSize);
    files.push({
      assetId: value.assetId as string,
      fileName: value.fileName as string,
      mimeType: value.mimeType as string,
      byteSize: Number(value.byteSize),
      sha256: value.sha256 as string,
    });
  }
  if (blob.size !== parsed.dataOffset + expectedFileBytes) {
    throw invalidBackup("备份文件数据长度不一致");
  }

  const referencedIds = new Set<string>();
  for (const record of normalizedRecords) {
    for (const id of collectLocalAssetIds(record.value)) referencedIds.add(id);
  }
  for (const id of referencedIds) {
    if (!fileIds.has(id)) throw invalidBackup(`备份缺少本地文件 ${id}`);
  }
  assertTaskAssetReferences(normalizedRecords, fileIds, invalidBackup);

  const collections = manifest.collections;
  const collectionNames = new Set<string>();
  if (
    !collections.every(
      (item) =>
        isRecord(item) &&
        typeof item.name === "string" &&
        LOCAL_CONTENT_COLLECTION_SET.has(item.name) &&
        Array.isArray(item.records),
    )
  ) {
    throw invalidBackup("备份集合字段无效");
  }
  for (const collection of collections) {
    if (collectionNames.has(collection.name)) throw invalidBackup("备份包含重复集合");
    collectionNames.add(collection.name);
  }
  const groupedRecords = Object.fromEntries(
    collections.map((item) => [
      item.name,
      (item.records as Array<{ id: string; value: unknown }>).map((record) => ({
        id: record.id,
        value: sanitizeContent(record.value, `${item.name}.${record.id}`),
      })),
    ]),
  );
  const expectedGrouped = Object.fromEntries(
    Array.from(collectionSizes.keys()).map((name) => [
      name,
      normalizedRecords
        .filter((record) => record.collection === name)
        .map((record) => ({ id: record.id, value: record.value })),
    ]),
  );
  if (stableStringify(groupedRecords) !== stableStringify(expectedGrouped)) {
    throw invalidBackup("备份集合与文档清单不一致");
  }
  const drafts: LocalBackupDraft[] = [];
  if (manifest.version === 2) {
    if (!Array.isArray(manifest.drafts)) throw invalidBackup("备份草稿字段无效");
    const draftCanvasIds = new Set<string>();
    for (const value of manifest.drafts) {
      if (
        !isRecord(value) ||
        typeof value.canvasId !== "string" ||
        !value.canvasId ||
        !isRecord(value.value) ||
        value.value.schemaVersion !== 1
      ) {
        throw invalidBackup("备份草稿字段无效");
      }
      if (draftCanvasIds.has(value.canvasId)) throw invalidBackup("备份包含重复草稿");
      draftCanvasIds.add(value.canvasId);
      drafts.push({
        canvasId: value.canvasId,
        value: sanitizeContent(value.value, `drafts.${value.canvasId}`),
      });
    }
  }
  const normalized: LocalBackupManifest = {
    format: "video-canvas/local-content-backup",
    version: manifest.version,
    exportedAt: manifest.exportedAt,
    collections: collections as LocalBackupManifest["collections"],
    records: normalizedRecords,
    files,
    drafts,
    contentHash: manifest.contentHash,
  };
  const base = {
    format: normalized.format,
    version: normalized.version,
    exportedAt: normalized.exportedAt,
    collections: normalized.collections,
    records: normalized.records,
    files: normalized.files,
    drafts: normalized.drafts,
  };
  if (normalized.contentHash !== (await sha256Text(stableStringify(base)))) {
    throw invalidBackup("备份清单校验失败");
  }
  return normalized;
}

/** 收集全部文件；共享 store 未公开枚举时读取同一数据库的内部文件元信息集合。 */
async function collectFileRecords(
  store: LocalContentStoreLike,
  userId: string,
): Promise<LocalFileRecord[]> {
  if (store.listFileRecords) return store.listFileRecords();
  const rows = await createIndexedDbAdapter().list<StoredLocalFile>(userId, "__local_files__");
  return rows.map(({ value }) => value.record);
}

/** 校验任务输出和本地参考素材引用都能落到备份文件。 */
function assertTaskAssetReferences(
  records: readonly LocalBackupRecord[],
  fileIds: ReadonlySet<string>,
  error: (message: string) => LocalContentError,
): void {
  for (const record of records) {
    for (const assetId of taskAssetReferences(record)) {
      if (!fileIds.has(assetId)) throw error(`任务引用的本地文件 ${assetId} 不存在`);
    }
  }
}

/** 提取任务产物、生成历史、资产库和本地提交输入里的素材 ID。 */
function taskAssetReferences(record: LocalBackupRecord): Set<string> {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    const id = value === undefined || value === null ? "" : String(value);
    if (LOCAL_ASSET_ID_PATTERN.test(id)) ids.add(id);
  };
  const addInput = (input: unknown) => {
    if (!isRecord(input)) return;
    for (const field of ["images", "videos", "audios", "assetIds", "asset_ids"]) {
      if (Array.isArray(input[field])) input[field].forEach(add);
    }
  };
  const value = record.value;
  if (record.collection === "tasks" && isRecord(value)) {
    addInput(value.input);
    if (Array.isArray(value.outputs)) {
      for (const output of value.outputs) {
        if (isRecord(output)) add(output.asset_id ?? output.assetId);
      }
    }
  }
  if (record.collection === "task-outputs" && isRecord(value)) add(value.id);
  if (record.collection === "task-submissions" && isRecord(value) && isRecord(value.body)) {
    addInput(value.body.input);
  }
  if (
    (record.collection === "assets" ||
      record.collection === "generated" ||
      record.collection === "library") &&
    isRecord(value)
  ) {
    add(value.id);
    if (isRecord(value.asset)) add(value.asset.id);
  }
  return ids;
}

/** 文档与集合的复合键。 */
function recordKey(collection: string, id: string): string {
  return `${collection}\u0000${id}`;
}

/** 写入失败时删除本次新增内容。 */
async function rollbackRestore(
  store: LocalContentStoreLike,
  fileIds: readonly string[],
  records: readonly LocalBackupRecord[],
  existingRecords: ReadonlyMap<string, unknown>,
  draftCanvasIds: readonly string[],
  userId: string,
  deleteDraft: (userId: string, canvasId: string) => Promise<void>,
): Promise<void> {
  for (const record of [...records].reverse()) {
    const previous = existingRecords.get(recordKey(record.collection, record.id));
    if (previous === undefined) {
      await store.remove(record.collection, record.id);
    } else {
      await store.put(record.collection, record.id, previous);
    }
  }
  for (const id of [...fileIds].reverse()) await store.deleteFile(id);
  for (const canvasId of [...draftCanvasIds].reverse()) await deleteDraft(userId, canvasId);
}

/** 写入后再次保证文档引用的文件都可读取。 */
async function verifyRestoredReferences(
  store: LocalContentStoreLike,
  records: readonly LocalBackupRecord[],
  signal?: AbortSignal,
): Promise<void> {
  for (const record of records) {
    throwIfAborted(signal);
    for (const id of collectLocalAssetIds(record.value)) {
      if (!(await store.readFile(id))) throw invalidBackup(`本地文件 ${id} 恢复后缺失`);
    }
  }
}

/** 发出进度。 */
function report(
  callback: ((progress: TransferProgress) => void) | undefined,
  phase: TransferPhase,
  completed: number,
  total: number,
  label?: string,
): void {
  callback?.({ phase, completed, total, ...(label ? { label } : {}) });
}

/** 把 Blob 转成 base64。 */
async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

/** 从 base64 恢复 Blob。 */
function base64ToBlob(value: string, mimeType: string): Blob {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mimeType });
}

/** 导出单张本地画布及其引用素材。 */
async function exportCanvasDocument(
  store: LocalContentStoreLike,
  userId: string,
  canvasId: string,
  signal?: AbortSignal,
): Promise<{ document: LocalCanvasExportDocument; report: { skipped_assets: number } }> {
  const canvas = await store.get<unknown>("canvas-projects", canvasId);
  if (!isRecord(canvas)) throw new LocalContentError("画布不存在", 404, 59021);
  const graph = isRecord(canvas.graph)
    ? canvas.graph
    : isRecord(canvas.payload_json)
      ? canvas.payload_json
      : {};
  const nodes = Array.isArray(graph.nodes)
    ? (graph.nodes.filter(isRecord) as Array<Record<string, unknown>>)
    : [];
  const edges = Array.isArray(graph.edges)
    ? (graph.edges.filter(isRecord) as Array<Record<string, unknown>>)
    : [];
  const safeNodes = sanitizeContent(nodes, "document.canvas.nodes") as Array<
    Record<string, unknown>
  >;
  const safeEdges = sanitizeContent(edges, "document.canvas.edges") as Array<
    Record<string, unknown>
  >;
  const ids = collectLocalAssetIds({ nodes: safeNodes, edges: safeEdges });
  const records = new Map((await collectFileRecords(store, userId)).map((item) => [item.id, item]));
  const files: CanvasTransferFile[] = [];
  let skipped = 0;
  for (const id of ids) {
    throwIfAborted(signal);
    const blob = await store.readFile(id);
    if (!blob) {
      skipped += 1;
      continue;
    }
    const hash = await sha256Blob(blob);
    files.push({
      assetId: id,
      localAssetId: id,
      contentHash: hash,
      fileName: records.get(id)?.fileName ?? `${id}.${extensionForType(blob.type)}`,
      mimeType: blob.type || "application/octet-stream",
      byteSize: blob.size,
      sha256: hash,
      data: await blobToBase64(blob),
    });
  }
  const assets = Object.fromEntries(
    files.map((file) => [
      file.sha256,
      {
        kind: file.mimeType.startsWith("video/")
          ? "video"
          : file.mimeType.startsWith("audio/")
            ? "audio"
            : "image",
        mimeType: file.mimeType,
        byteSize: file.byteSize,
        width: 0,
        height: 0,
        durationMs: 0,
        fileName: file.fileName,
      },
    ]),
  );
  return {
    document: {
      format: "video-canvas/canvas",
      version: 2,
      exportedAt: new Date().toISOString(),
      appVersion: "local",
      canvas: {
        title: typeof canvas.title === "string" ? canvas.title : "未命名画布",
        nodes: safeNodes,
        edges: safeEdges,
      },
      assets,
      localFiles: files,
    },
    report: { skipped_assets: skipped },
  };
}

/** 从 MIME 推断简单扩展名。 */
function extensionForType(mimeType: string): string {
  if (mimeType.startsWith("video/")) return mimeType.slice(6) || "mp4";
  if (mimeType.startsWith("audio/")) return mimeType.slice(6) || "mp3";
  if (mimeType.startsWith("image/")) return mimeType.slice(6) || "png";
  return "bin";
}

/** 导入为一张新的本地画布并校验素材。 */
async function importCanvasDocument(
  store: LocalContentStoreLike,
  document: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{
  canvas: { id: string; title: string; revision: number };
  report: {
    assets: {
      total: number;
      copied: number;
      missing: Array<{ node_id: string; file_name: string }>;
    };
    edges_dropped: number;
  };
}> {
  if (document.format !== "video-canvas/canvas" || !isRecord(document.canvas)) {
    throw invalidBackup("画布导出文档无效");
  }
  const canvas = document.canvas;
  const nodes = sanitizeContent(
    Array.isArray(canvas.nodes) ? canvas.nodes : [],
    "document.canvas.nodes",
  ) as Array<Record<string, unknown>>;
  const edges = sanitizeContent(
    Array.isArray(canvas.edges) ? canvas.edges : [],
    "document.canvas.edges",
  ) as Array<Record<string, unknown>>;
  const localFiles = Array.isArray(document.localFiles) ? document.localFiles : [];
  const declaredFileIds = new Set(
    localFiles.flatMap((value) =>
      isRecord(value) && typeof value.localAssetId === "string" ? [value.localAssetId] : [],
    ),
  );
  const replacements = new Map<string, string>();
  const assetIdReplacements = new Map<string, string>();
  const createdFiles: string[] = [];
  let copied = 0;
  for (const [index, value] of localFiles.entries()) {
    throwIfAborted(signal);
    if (
      !isRecord(value) ||
      typeof value.localAssetId !== "string" ||
      typeof value.fileName !== "string" ||
      typeof value.mimeType !== "string" ||
      typeof value.sha256 !== "string" ||
      typeof value.data !== "string"
    ) {
      throw invalidBackup("画布素材字段无效");
    }
    const blob = base64ToBlob(value.data, value.mimeType);
    if ((await sha256Blob(blob)) !== value.sha256) throw invalidBackup("画布素材校验失败");
    const saved = await findOrCreateCanvasFile(store, value.localAssetId, value.fileName, blob);
    if (saved.created) createdFiles.push(saved.id);
    replacements.set(`local-asset:${value.localAssetId}`, `local-asset:${saved.id}`);
    assetIdReplacements.set(value.localAssetId, saved.id);
    copied += 1;
    report(undefined, "write", index + 1, localFiles.length, value.fileName);
  }
  const originalIds = collectLocalAssetIds({ nodes, edges });
  for (const assetId of originalIds) {
    if (!declaredFileIds.has(assetId)) {
      replacements.set(`local-asset:${assetId}`, "");
      assetIdReplacements.set(assetId, "");
    }
  }
  const safeRestoredNodes = replaceLocalAssetIds(nodes, replacements, assetIdReplacements);
  const nodeIds = new Set(
    safeRestoredNodes.flatMap((node) =>
      typeof node.id === "string" || typeof node.id === "number" ? [String(node.id)] : [],
    ),
  );
  const retainedEdges = edges.filter(
    (edge) => nodeIds.has(String(edge.source ?? "")) && nodeIds.has(String(edge.target ?? "")),
  );
  const restoredEdges = replaceLocalAssetIds(retainedEdges, replacements, assetIdReplacements);
  const id = await nextCanvasId(store);
  const title =
    typeof canvas.title === "string" && canvas.title.trim() ? canvas.title : "未命名画布";
  try {
    await store.put("canvas-projects", id, {
      id,
      title,
      payload_json: {
        nodes: safeRestoredNodes,
        edges: restoredEdges,
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    for (const fileId of createdFiles) await store.deleteFile(fileId);
    throw error;
  }
  const missing = Array.from(originalIds)
    .filter((assetId) => !declaredFileIds.has(assetId))
    .map((assetId) => ({
      node_id: missingAssetNodeId(nodes, assetId),
      file_name: assetId,
    }));
  const declaredAssets = isRecord(document.assets) ? Object.keys(document.assets).length : 0;
  return {
    canvas: { id, title, revision: 1 },
    report: {
      assets: {
        total: Math.max(declaredAssets, localFiles.length + missing.length),
        copied,
        missing,
      },
      edges_dropped: edges.length - retainedEdges.length,
    },
  };
}

/** 替换本地文件 ID。 */
function replaceLocalAssetIds<T>(
  value: T,
  replacements: ReadonlyMap<string, string>,
  assetIds: ReadonlyMap<string, string>,
): T {
  if (typeof value === "string") {
    const local = /^local-asset:(\d+)$/.exec(value);
    if (local?.[1] && assetIds.has(local[1])) return `local-asset:${assetIds.get(local[1])}` as T;
    return (replacements.get(value) ?? value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => replaceLocalAssetIds(item, replacements, assetIds)) as T;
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
      if (CANVAS_ASSET_ID_KEYS.has(key)) {
        const oldId = item === undefined || item === null ? "" : String(item);
        return [key, assetIds.get(oldId) ?? item];
      }
      if (key === "id" && assetLike) {
        const oldId = String(item ?? "");
        return [key, assetIds.get(oldId) ?? item];
      }
      if (CANVAS_ASSET_ID_ARRAY_KEYS.has(key) && Array.isArray(item)) {
        return [key, item.map((entry) => assetIds.get(String(entry)) ?? entry)];
      }
      return [key, replaceLocalAssetIds(item, replacements, assetIds)];
    }),
  ) as T;
}

/** 画布单值素材引用字段。 */
const CANVAS_ASSET_ID_KEYS = new Set(["assetId", "asset_id", "coverAssetId", "cover_asset_id"]);

/** 画布数组素材引用字段。 */
const CANVAS_ASSET_ID_ARRAY_KEYS = new Set(["images", "videos", "audios", "assetIds", "asset_ids"]);

/** 查找同内容文件或写入新文件。 */
async function findOrCreateCanvasFile(
  store: LocalContentStoreLike,
  expectedId: string,
  fileName: string,
  blob: Blob,
): Promise<{ id: string; created: boolean }> {
  const current = await store.readFile(expectedId);
  if (!current) {
    await store.putFile(expectedId, blob, { fileName, mimeType: blob.type });
    return { id: expectedId, created: true };
  }
  if ((await sha256Blob(current)) === (await sha256Blob(blob))) {
    return { id: expectedId, created: false };
  }
  const id = await newDecimalId();
  await store.putFile(id, blob, { fileName, mimeType: blob.type });
  return { id, created: true };
}

/** 为新画布生成不冲突的十进制 ID。 */
async function nextCanvasId(store: LocalContentStoreLike): Promise<string> {
  for (let attempts = 0; attempts < 20; attempts += 1) {
    const id = await newDecimalId();
    if (!(await store.get("canvas-projects", id))) return id;
  }
  throw new LocalContentError("无法生成画布 ID", 500, 59022);
}

/** 生成正十进制安全整数。 */
async function newDecimalId(): Promise<string> {
  const random = new Uint32Array(2);
  crypto.getRandomValues(random);
  const value =
    1_000_000_000_000 + (((random[0] ?? 0) * 2 ** 21 + (random[1] ?? 0)) % 8_000_000_000_000);
  return String(value);
}

/** 找出引用指定素材的画布节点。 */
function missingAssetNodeId(nodes: readonly Record<string, unknown>[], assetId: string): string {
  const node = nodes.find((item) => collectLocalAssetIds(item).has(assetId));
  return String(node?.id ?? "unknown");
}
