import { LocalContentError } from "@/utils/local-content/errors";
import {
  migrateRemoteContent,
  type MigrateRemoteContentSource,
  type MigrationResult,
} from "@/utils/local-content/migration";
import {
  createLocalContentBackup,
  importLocalContentBackup,
  type LocalContentStoreLike,
  type LocalRestoreResult,
  type TransferProgress,
} from "@/utils/local-content/transfer";

/** 浏览器容量和持久保护状态。 */
export interface LocalStorageInfo {
  /** 已用字节数。 */
  usage: number;
  /** 浏览器给出的可用配额字节数。 */
  quota: number;
  /** 浏览器是否承诺不自动清理。 */
  persisted: boolean;
  /** 当前浏览器是否提供 Storage API。 */
  supported: boolean;
}

/** 可下载的备份文件。 */
export interface LocalStorageBackupFile {
  /** 文件内容。 */
  blob: Blob;
  /** 建议文件名。 */
  fileName: string;
}

/** 旧作品迁移执行器。 */
export type LocalStorageMigrationRunner = (
  signal: AbortSignal,
  onProgress: (progress: TransferProgress) => void,
) => Promise<MigrationResult>;

/** 管理面板可直接接入的旧数据源。 */
export type LocalStorageMigrationSource = MigrateRemoteContentSource;

/** 管理面板依赖的全部浏览器能力，测试可整体替换。 */
export interface LocalStorageManagerOperations {
  /** 读取容量和持久保护状态。 */
  inspect(): Promise<LocalStorageInfo>;
  /** 请求浏览器持久保存。 */
  requestPersistent(): Promise<boolean>;
  /** 导出完整备份；下载由面板在成功后显式执行。 */
  exportBackup(
    signal: AbortSignal,
    onProgress: (progress: TransferProgress) => void,
  ): Promise<LocalStorageBackupFile>;
  /** 导入完整备份。 */
  importBackup(
    file: Blob,
    signal: AbortSignal,
    onProgress: (progress: TransferProgress) => void,
  ): Promise<LocalRestoreResult>;
  /** 保存备份到用户设备。 */
  download(file: LocalStorageBackupFile): void;
  /** 显式迁移旧作品；不提供时不显示入口。 */
  migrate?: LocalStorageMigrationRunner;
}

/** 默认管理操作所需依赖。 */
export interface LocalStorageOperationsOptions {
  /** 与 userId 同时捕获的本地存储。 */
  store: LocalContentStoreLike;
  /** 当前登录用户 ID。 */
  userId: string;
  /** 已由集成入口接好的旧云端只读迁移。 */
  migration?: LocalStorageMigrationSource;
}

/**
 * 创建默认浏览器操作。
 * @param options 存储、用户和可选迁移来源。
 * @returns 面板可直接使用的操作集合。
 */
export function createLocalStorageManagerOperations(
  options: LocalStorageOperationsOptions,
): LocalStorageManagerOperations {
  const migration = options.migration;
  return {
    async inspect() {
      const storage = globalThis.navigator?.storage;
      if (!storage?.estimate) {
        return { usage: 0, quota: 0, persisted: false, supported: false };
      }
      const [estimate, persisted] = await Promise.all([
        storage.estimate(),
        storage.persisted?.() ?? Promise.resolve(false),
      ]);
      return {
        usage: estimate.usage ?? 0,
        quota: estimate.quota ?? 0,
        persisted,
        supported: true,
      };
    },
    async requestPersistent() {
      const storage = globalThis.navigator?.storage;
      if (!storage?.persist) {
        throw new LocalContentError("当前浏览器不支持持久存储申请", 501, 59101);
      }
      return storage.persist();
    },
    async exportBackup(signal, onProgress) {
      const result = await createLocalContentBackup({
        store: options.store,
        userId: options.userId,
        signal,
        onProgress,
      });
      return { blob: result.blob, fileName: result.fileName };
    },
    async importBackup(file, signal, onProgress) {
      return importLocalContentBackup({
        store: options.store,
        userId: options.userId,
        blob: file,
        signal,
        onProgress,
      });
    },
    download(file) {
      const url = URL.createObjectURL(file.blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = file.fileName;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    },
    ...(migration
      ? {
          migrate(signal: AbortSignal, onProgress: (progress: TransferProgress) => void) {
            return migrateRemoteContent({
              remoteRead: migration.remoteRead,
              remoteFile: migration.remoteFile,
              sourceKey: migration.sourceKey,
              ...(migration.newFileId ? { newFileId: migration.newFileId } : {}),
              ...(migration.now ? { now: migration.now } : {}),
              store: options.store,
              signal,
              onProgress,
            });
          },
        }
      : {}),
  };
}
