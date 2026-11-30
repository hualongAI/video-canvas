/** 本地文件的持久元信息。 */
export interface LocalFileRecord {
  /** 本地文件 ID，只含正十进制安全整数。 */
  id: string;
  /** 原文件名。 */
  fileName: string;
  /** MIME 类型。 */
  mimeType: string;
  /** 文件字节数。 */
  byteSize: number;
  /** 创建时间，ISO 8601。 */
  createdAt: string;
}

/**
 * 迁移与备份所需的共享存储子集。
 * listFileRecords 未提供时只能备份由文档引用到的文件。
 */
export interface LocalContentStoreLike {
  /** 读取一条文档。 */
  get<T>(collection: string, id: string): Promise<T | undefined>;
  /** 新建或替换一条文档。 */
  put<T>(collection: string, id: string, value: T): Promise<void>;
  /** 删除一条文档。 */
  remove(collection: string, id: string): Promise<void>;
  /** 列出一个集合中的全部文档。 */
  list<T>(collection: string): Promise<Array<{ id: string; value: T }>>;
  /** 原子读取并更新一条文档。 */
  update<T>(
    collection: string,
    id: string,
    change: (current: T | undefined) => T | undefined,
  ): Promise<T | undefined>;
  /** 保存本地文件。 */
  putFile(
    id: string,
    blob: Blob,
    metadata?: { fileName?: string; mimeType?: string },
  ): Promise<LocalFileRecord>;
  /** 读取本地文件。 */
  readFile(id: string): Promise<Blob | undefined>;
  /** 删除本地文件。 */
  deleteFile(id: string): Promise<void>;
  /** 取当前页面可用的展示地址。 */
  fileUrl(id: string): Promise<string>;
  /** 列出全部文件元信息；用于备份没有被文档引用的文件。 */
  listFileRecords?(): Promise<LocalFileRecord[]>;
  /** 列出当前用户实际存在的业务集合；用于核对完整备份范围。 */
  listCollections?(): Promise<string[]>;
}

/** 一条待写入备份的文档。 */
export interface LocalBackupRecord {
  /** 集合名。 */
  collection: string;
  /** 文档 ID。 */
  id: string;
  /** 已完成凭据剔除的 JSON 值。 */
  value: unknown;
}

/** 备份中的文件元信息。 */
export interface LocalBackupFile {
  /** 本地文件 ID。 */
  assetId: string;
  /** 原文件名。 */
  fileName: string;
  /** MIME 类型。 */
  mimeType: string;
  /** 文件字节数。 */
  byteSize: number;
  /** SHA-256 十六进制摘要。 */
  sha256: string;
}

/** 备份中的一张未同步画布草稿。 */
export interface LocalBackupDraft {
  /** 画布 ID；导入时自动绑定当前账号。 */
  canvasId: string;
  /** 现有草稿存储中的完整记录。 */
  value: unknown;
}

/** 备份归档里的清单。 */
export interface LocalBackupManifest {
  /** 固定格式标识。 */
  format: "video-canvas/local-content-backup";
  /** 格式版本。 */
  version: 1 | 2;
  /** 导出时间，ISO 8601。 */
  exportedAt: string;
  /** 按集合分组的文档。 */
  collections: Array<{
    /** 集合名。 */
    name: string;
    /** 集合内文档。 */
    records: Array<{ id: string; value: unknown }>;
  }>;
  /** 扁平文档列表，便于清单校验。 */
  records: LocalBackupRecord[];
  /** 备份包含的全部文件。 */
  files: LocalBackupFile[];
  /** 画布草稿。 */
  drafts: LocalBackupDraft[];
  /** 清单内容的 SHA-256 摘要。 */
  contentHash: string;
}

/** 长任务阶段。 */
export type TransferPhase = "scan" | "read" | "download" | "validate" | "write" | "verify";

/** 进度回调数据。 */
export interface TransferProgress {
  /** 当前阶段。 */
  phase: TransferPhase;
  /** 已完成数量。 */
  completed: number;
  /** 总数量；未知时为 0。 */
  total: number;
  /** 当前项目名称。 */
  label?: string;
}

/** 备份导出结果。 */
export interface LocalBackupResult {
  /** 可下载归档。 */
  blob: Blob;
  /** 建议文件名。 */
  fileName: string;
  /** 已生成的清单。 */
  manifest: LocalBackupManifest;
  /** 本地文件字节数。 */
  fileBytes: number;
}

/** 备份导入摘要。 */
export interface LocalRestoreResult {
  /** 新写入文档数。 */
  records: number;
  /** 新写入文件数。 */
  files: number;
  /** 因内容已存在而跳过的文档数。 */
  skippedRecords: number;
  /** 因文件已存在而跳过的文件数。 */
  skippedFiles: number;
  /** 新写入草稿数。 */
  drafts: number;
  /** 因内容已存在而跳过的草稿数。 */
  skippedDrafts: number;
}
