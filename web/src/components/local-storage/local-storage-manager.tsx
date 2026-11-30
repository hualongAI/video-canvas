import {
  Database,
  Download,
  HardDrive,
  Loader2,
  ShieldCheck,
  Upload,
  WandSparkles,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { TransferProgress } from "@/utils/local-content/transfer";

import type { LocalStorageInfo, LocalStorageManagerOperations } from "./operations";

/** 面板上的操作种类。 */
type OperationKind = "export" | "import" | "migrate" | "persist";

/** 面板状态消息。 */
interface StatusMessage {
  /** 语义色。 */
  tone: "neutral" | "success" | "error";
  /** 面向用户的结果。 */
  text: string;
}

/** 本地存储管理面板参数。 */
export interface LocalStorageManagerProps {
  /** 浏览器与存储操作。 */
  operations: LocalStorageManagerOperations;
  /** 外层布局类。 */
  className?: string;
}

/** 进度阶段文案。 */
const PHASE_LABEL: Record<TransferProgress["phase"], string> = {
  scan: "整理作品",
  read: "读取文件",
  download: "下载旧文件",
  validate: "校验备份",
  write: "写入本机",
  verify: "检查关联",
};

/**
 * 本机作品容量、持久存储、完整备份和旧数据迁移管理面板。
 * @param props 操作依赖和外层样式。
 */
export function LocalStorageManager({ operations, className }: LocalStorageManagerProps) {
  const [storage, setStorage] = useState<LocalStorageInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<OperationKind | null>(null);
  const [progress, setProgress] = useState<TransferProgress | null>(null);
  const [status, setStatus] = useState<StatusMessage | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    void operations
      .inspect()
      .then((next) => {
        if (active) setStorage(next);
      })
      .catch((error: unknown) => {
        if (active) setStatus({ tone: "error", text: errorText(error) });
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      abortRef.current?.abort();
    };
  }, [operations]);

  const start = (kind: OperationKind): AbortController => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(kind);
    setProgress(kind === "persist" ? null : { phase: "scan", completed: 0, total: 0 });
    setStatus(null);
    return controller;
  };

  const finish = () => {
    setBusy(null);
    setProgress(null);
    abortRef.current = null;
  };

  const requestPersistent = async () => {
    const controller = start("persist");
    try {
      const persisted = await operations.requestPersistent();
      if (controller.signal.aborted) return;
      setStorage((current) => (current ? { ...current, persisted } : current));
      setStatus({
        tone: persisted ? "success" : "error",
        text: persisted ? "已启用持久保存" : "浏览器未授予持久保存",
      });
    } catch (error) {
      if (!controller.signal.aborted) setStatus({ tone: "error", text: errorText(error) });
    } finally {
      if (abortRef.current === controller) finish();
    }
  };

  const exportBackup = async () => {
    const controller = start("export");
    try {
      const file = await operations.exportBackup(controller.signal, setProgress);
      if (controller.signal.aborted) return;
      operations.download(file);
      setStatus({ tone: "success", text: "备份已导出" });
    } catch (error) {
      if (!controller.signal.aborted) setStatus({ tone: "error", text: errorText(error) });
    } finally {
      if (abortRef.current === controller) finish();
    }
  };

  const importBackup = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    const controller = start("import");
    try {
      const result = await operations.importBackup(file, controller.signal, setProgress);
      if (controller.signal.aborted) return;
      setStatus({
        tone: "success",
        text: `导入完成：${result.records} 个作品，${result.files} 个文件${
          result.drafts > 0 ? `，${result.drafts} 个草稿` : ""
        }`,
      });
    } catch (error) {
      if (!controller.signal.aborted) setStatus({ tone: "error", text: errorText(error) });
    } finally {
      if (abortRef.current === controller) finish();
    }
  };

  const migrate = async () => {
    if (!operations.migrate) return;
    const controller = start("migrate");
    try {
      const result = await operations.migrate(controller.signal, setProgress);
      if (controller.signal.aborted) return;
      setStatus({
        tone: "success",
        text: result.skipped
          ? "旧作品已经迁移完成"
          : `迁移完成：${result.records} 个作品，${result.files} 个文件`,
      });
    } catch (error) {
      if (!controller.signal.aborted) setStatus({ tone: "error", text: errorText(error) });
    } finally {
      if (abortRef.current === controller) finish();
    }
  };

  const cancel = () => {
    abortRef.current?.abort();
    finish();
    setStatus({ tone: "neutral", text: "已取消" });
  };

  const ratio = storage && storage.quota > 0 ? Math.min(1, storage.usage / storage.quota) : 0;
  const progressRatio =
    progress && progress.total > 0
      ? Math.min(1, progress.completed / progress.total)
      : progress
        ? 0
        : 0;

  return (
    <section
      data-slot="local-storage-manager"
      className={cn(
        "bg-card text-card-foreground rounded-2xl p-4 ring-1 ring-foreground/10",
        className,
      )}
      aria-labelledby="local-storage-title"
    >
      <div className="flex items-start gap-3">
        <span className="bg-primary/10 text-primary grid size-10 shrink-0 place-items-center rounded-full">
          <HardDrive className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id="local-storage-title" className="font-heading text-base font-medium">
            本机作品
          </h2>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="text-muted-foreground tabular-nums">
              {loading
                ? "读取容量…"
                : storage?.supported
                  ? `${formatBytes(storage.usage)} / ${formatBytes(storage.quota)}`
                  : "当前浏览器不提供容量信息"}
            </span>
            {storage?.supported && (
              <span
                className={cn(
                  "inline-flex items-center gap-1",
                  storage.persisted ? "text-emerald-600" : "text-amber-600",
                )}
              >
                <ShieldCheck className="size-3.5" />
                {storage.persisted ? "浏览器已保护本机作品" : "浏览器可能自动清理"}
              </span>
            )}
          </div>
          <p className="text-muted-foreground mt-2 text-xs">
            作品保存在当前浏览器，换设备或清理浏览器数据前请导出备份。
          </p>
        </div>
      </div>

      {storage?.supported && (
        <div
          role="progressbar"
          aria-label="本机存储用量"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(ratio * 100)}
          className="bg-muted mt-4 h-1.5 overflow-hidden rounded-full"
        >
          <span
            className="bg-primary block size-full origin-left rounded-full transition-transform"
            style={{ transform: `scaleX(${ratio})` }}
          />
        </div>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => void exportBackup()}
          disabled={Boolean(busy)}
        >
          <Download />
          导出备份
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => fileRef.current?.click()}
          disabled={Boolean(busy)}
        >
          <Upload />
          导入备份
        </Button>
        {storage?.supported && !storage.persisted && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void requestPersistent()}
            disabled={Boolean(busy)}
          >
            <ShieldCheck />
            允许持久保存
          </Button>
        )}
        {operations.migrate && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void migrate()}
            disabled={Boolean(busy)}
          >
            <WandSparkles />
            迁移旧作品
          </Button>
        )}
        {busy && busy !== "persist" && (
          <Button variant="ghost" size="sm" onClick={cancel}>
            <X />
            取消
          </Button>
        )}
      </div>

      <input
        ref={fileRef}
        type="file"
        accept=".vcbak,application/octet-stream"
        className="sr-only"
        aria-label="选择本地备份"
        onChange={(event) => void importBackup(event)}
      />

      {progress && (
        <div className="mt-4 grid gap-2" aria-live="polite">
          <div className="text-muted-foreground flex items-center gap-2 text-xs">
            {busy === "export" ? (
              <Database className="size-3.5" />
            ) : (
              <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
            )}
            <span className="min-w-0 flex-1 truncate">
              {PHASE_LABEL[progress.phase]}
              {progress.label ? ` · ${progress.label}` : ""}
            </span>
            {progress.total > 0 && (
              <span className="tabular-nums">
                {progress.completed} / {progress.total}
              </span>
            )}
          </div>
          <div
            role="progressbar"
            aria-label="任务进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progressRatio * 100)}
            className="bg-muted h-1.5 overflow-hidden rounded-full"
          >
            <span
              className="bg-foreground/70 block size-full origin-left rounded-full transition-transform"
              style={{ transform: `scaleX(${progressRatio})` }}
            />
          </div>
        </div>
      )}

      {status && (
        <p
          role={status.tone === "error" ? "alert" : "status"}
          className={cn(
            "mt-3 text-xs",
            status.tone === "error"
              ? "text-destructive"
              : status.tone === "success"
                ? "text-emerald-600"
                : "text-muted-foreground",
          )}
        >
          {status.text}
        </p>
      )}
    </section>
  );
}

/**
 * 面向用户的字节数。
 * @param bytes 字节数。
 * @returns 简短单位文本。
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** index;
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

/** 从未知错误中取可展示文案。 */
function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "操作失败，请重试";
}
