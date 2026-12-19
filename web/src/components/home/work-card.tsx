import { useState, type KeyboardEvent, type MouseEvent } from "react";
import { motion } from "motion/react";
import {
  CircleAlert,
  CircleStop,
  Copy,
  Download,
  ImageOff,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Music,
  Pencil,
  Play,
  RotateCw,
  Sparkles,
  Trash2,
  Workflow,
} from "lucide-react";
import { Link } from "react-router";
import { toast } from "sonner";

import type { RecordDto } from "@/api/conversation/type";
import type { TaskOutput, TaskView } from "@/api/generation-task/type";
import { ConfirmDialog } from "@/components/admin-ui/confirm-dialog";
import { MediaPreview, VideoPoster } from "@/components/canvas/media-preview";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MODE_NAME } from "@/constants/creation";
import { useRemoteModels } from "@/hooks/use-models";
import { useNow } from "@/hooks/use-now";
import { isModelOffline, useRecordActions, useRecordTasks } from "@/hooks/use-record-actions";
import { useSendToCanvas } from "@/hooks/use-send-to-canvas";
import { TAP } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { useBillingStore } from "@/store/billing";
import { useConversationRecordsStore } from "@/store/conversation-records";
import { downloadMedia, downloadName } from "@/utils/canvas/download";
import {
  cellNeedsClock,
  deriveCell,
  recordActive,
  type CellState,
} from "@/utils/conversation/cell";
import { sendableOutput } from "@/utils/conversation/to-canvas";
import { paramSummary } from "@/utils/tasks/capabilities";
import { normalizeProgress } from "@/utils/tasks/node-view";
import { isCancelableTask } from "@/utils/tasks/status";
import { variantUrl } from "@/utils/canvas/media-lod";

/** 作品墙上的卡片数据 */
export type WorkPreviewTarget = {
  /** 被点结果的任务 ID，灯箱靠它定位 */
  id: string;
  /** 结果所属记录 */
  record: RecordDto;
  /** 结果格序号，从 0 开始 */
  index: number;
  /** 结果产出 */
  output: TaskOutput;
  /** 卡片在屏幕上的中心，灯箱的缩放原点 */
  origin: { x: number; y: number };
};

/** 作品卡属性 */
export type WorkCardProps = {
  /** 生成记录 */
  record: RecordDto;
  /** 结果格序号，从 0 开始 */
  index: number;
  /** 打开图片、视频或音频预览 */
  onPreview: (target: WorkPreviewTarget) => void;
};

/**
 * 作品卡上的相对时间：今天显示「今天 HH:mm」，昨天显示「昨天」，更早显示「M月D日」。
 * 按用户本地时区判断，和页面上看到的日期一致。
 * @param iso 记录创建时间（ISO 字符串）
 * @param now 当前时间，测试时可传入固定时间
 * @returns 相对时间文案；无法解析时返回空串
 */
export function formatWorkTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    const hours = String(date.getHours()).padStart(2, "0");
    const minutes = String(date.getMinutes()).padStart(2, "0");
    return `今天 ${hours}:${minutes}`;
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return "昨天";
  }
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

const errorTextOf = (cell: CellState): string | null => {
  switch (cell.kind) {
    case "submit_error":
      return `提交失败：${cell.message}`;
    case "missing":
      return "找不到这个任务";
    case "failed":
      return cell.message || "生成失败";
    case "canceled":
      return "已取消";
    default:
      return null;
  }
};

const THUMB_BUTTON =
  "bg-background/90 text-foreground focus-visible:ring-ring/60 grid size-8 place-items-center rounded-full shadow-sm outline-none hover:bg-background focus-visible:ring-2";

/**
 * 作品墙的一张卡片：一条记录里的一个结果格，支持预览、重试和记录操作。
 * @param record 生成记录
 * @param index 结果格序号
 * @param onPreview 打开预览
 */
export function WorkCard({ record, index, onPreview }: WorkCardProps) {
  const liveTasks = useRecordTasks(record);
  const initial = record.tasks[index];
  const task: TaskView | undefined = initial
    ? (liveTasks.find((item) => String(item.id) === String(initial.id)) ?? initial)
    : undefined;
  const now = useNow(cellNeedsClock(task));
  const cell = deriveCell(record, index, task, now);
  const { models, status: modelsStatus } = useRemoteModels(record.kind);
  const model = models.find((item) => item.key === record.modelId);
  const offline = isModelOffline(
    record,
    modelsStatus === "ready" ? models.map((item) => item.key) : null,
  );
  const actions = useRecordActions(record.conversationId);
  const sendToCanvas = useSendToCanvas();
  const hualongBillingEnabled = useBillingStore((state) => state.hualongBillingEnabled);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const active = recordActive(liveTasks);
  const cancelable = liveTasks.some(isCancelableTask);
  const summary = model ? paramSummary(model.capabilities, record.input) : "";
  const modelName = offline
    ? `${model?.label ?? record.modelId}（已下线）`
    : (model?.label ?? record.modelId);
  const modelLine = [modelName, summary].filter(Boolean).join(" · ");
  const kindLine = [MODE_NAME[record.kind], formatWorkTime(record.createdAt)]
    .filter(Boolean)
    .join(" · ");
  const prompt = record.prompt.trim() ? record.prompt : "未填写提示词";
  const output = cell.kind === "done" ? cell.output : undefined;
  const mediaType = output?.media_type;
  const isImageDone = cell.kind === "done" && mediaType === "image" && Boolean(output?.url);
  const isVideoDone = cell.kind === "done" && mediaType === "video" && Boolean(output?.url);
  const isAudioDone = cell.kind === "done" && mediaType === "audio" && Boolean(output?.url);
  /** 视频封面：后端 /files/ 地址有 poster 变体；外链视频没有变体，直接挂 video 取首帧当封面 */
  const videoPosterUrl = isVideoDone && output?.url ? variantUrl(output.url, "poster") : null;
  const pending = cell.kind === "queued" || cell.kind === "running" || cell.kind === "finalizing";
  const progress = cell.kind === "running" ? normalizeProgress(cell.progress) : null;
  const pendingLabel =
    cell.kind === "queued"
      ? "排队中"
      : cell.kind === "finalizing"
        ? "即将完成"
        : progress === null
          ? "生成中"
          : `生成中 ${progress}%`;
  const errorText = errorTextOf(cell);
  const retryable =
    cell.kind === "failed" || cell.kind === "canceled" || cell.kind === "submit_error";
  const sendable = task && output ? sendableOutput(task, output) : null;
  const ariaLabel = errorText ?? (pending ? `${prompt}，${pendingLabel}` : prompt);

  const openCard = (element: HTMLElement) => {
    if (cell.kind !== "done" || !output?.url || !task) return;
    if (mediaType !== "image" && mediaType !== "video" && mediaType !== "audio") return;
    const rect = element.getBoundingClientRect();
    onPreview({
      id: String(task.id),
      record,
      index,
      output,
      origin: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
    });
  };

  const handleCardClick = (event: MouseEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest("button, a, [role='menu']")) return;
    openCard(event.currentTarget);
  };

  const handleCardKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    openCard(event.currentTarget);
  };

  const copyPrompt = () => {
    void navigator.clipboard?.writeText(record.prompt).then(() => toast.success("已复制提示词"));
  };

  const download = () => {
    if (!output?.url) return;
    const base = record.prompt.slice(0, 20) || "生成结果";
    void downloadMedia(output.url, downloadName(`${base}-${index + 1}`, output.url));
  };

  const send = () => {
    if (!task || !output || !sendable) return;
    void sendToCanvas.sendOutput(record, task, output);
  };

  const remove = async () => {
    setDeleting(true);
    try {
      await useConversationRecordsStore.getState().remove(record.conversationId, record.id, active);
      setConfirmDelete(false);
    } catch {
      /** 提示由请求层统一弹，确认框保持打开，用户可以重试 */
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <DropdownMenu modal={false}>
        <article
          data-slot="work-card"
          role="button"
          tabIndex={0}
          aria-label={ariaLabel}
          aria-busy={pending || undefined}
          aria-disabled={cell.kind === "done" ? undefined : true}
          onClick={handleCardClick}
          onKeyDown={handleCardKeyDown}
          className={cn(
            "group/work-card bg-card border-border/70 hover:border-border relative min-w-0 overflow-hidden rounded-xl border outline-none transition-[transform,box-shadow,border-color] duration-200 ease-out hover:-translate-y-px hover:shadow-md focus-visible:ring-ring/60 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-reduce:transition-none motion-reduce:hover:translate-y-0",
            cell.kind === "done" ? "cursor-pointer" : "cursor-default",
          )}
        >
          <div
            data-slot="work-card-thumb"
            className="bg-muted relative aspect-[16/10] overflow-hidden"
          >
            {isImageDone && output?.url ? (
              <MediaPreview
                src={output.url}
                alt={prompt}
                mode="thumb"
                fit="cover"
                draggable={false}
              />
            ) : isVideoDone && output?.url ? (
              videoPosterUrl?.hasVariant ? (
                <VideoPoster src={output.url} />
              ) : (
                <video
                  src={output.url}
                  muted
                  preload="metadata"
                  playsInline
                  className="size-full object-cover"
                />
              )
            ) : isAudioDone ? (
              <div className="text-muted-foreground grid size-full place-items-center">
                <Music className="size-8" aria-hidden />
              </div>
            ) : cell.kind === "done" ? (
              <div className="text-muted-foreground grid size-full place-items-center">
                <ImageOff className="size-8" aria-hidden />
              </div>
            ) : pending ? (
              <>
                <div className="from-muted to-muted/60 grid size-full place-items-center bg-linear-to-b">
                  <Sparkles className="text-muted-foreground/40 size-8" aria-hidden />
                </div>
                <div className="absolute inset-x-3.5 bottom-3">
                  <span className="text-foreground block text-sm font-medium tabular-nums">
                    {pendingLabel}
                  </span>
                  {progress !== null && (
                    <span className="bg-foreground/10 mt-2 block h-1.5 overflow-hidden rounded-full">
                      <span
                        className="bg-primary block h-full rounded-full transition-[width] duration-[400ms] ease-out motion-reduce:transition-none"
                        style={{ width: `${progress}%` }}
                      />
                    </span>
                  )}
                </div>
              </>
            ) : (
              <div className="text-muted-foreground flex size-full flex-col items-center justify-center gap-2 px-4 text-center">
                <CircleAlert className="size-5 shrink-0" aria-hidden />
                <span
                  className="line-clamp-1 max-w-full text-[13px]"
                  title={errorText ?? undefined}
                >
                  {errorText}
                </span>
                {retryable && (
                  <button
                    type="button"
                    disabled={actions.busy}
                    onClick={(event) => {
                      event.stopPropagation();
                      void actions.retryCell(record);
                    }}
                    className="bg-background text-foreground ring-border hover:bg-accent focus-visible:ring-ring/60 inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-medium ring-1 transition-colors outline-none focus-visible:ring-2 disabled:opacity-50"
                  >
                    {actions.busy ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : (
                      <RotateCw className="size-3" />
                    )}
                    重试
                  </button>
                )}
              </div>
            )}

            {isVideoDone && (
              <span
                aria-hidden
                className="bg-background/90 text-foreground pointer-events-none absolute top-3 right-3 grid size-8 place-items-center rounded-full shadow-sm"
              >
                <Play className="size-3.5 translate-x-px fill-current" />
              </span>
            )}

            <DropdownMenuTrigger
              render={<motion.button type="button" whileTap={TAP} />}
              aria-label="更多操作"
              title="更多操作"
              onClick={(event) => event.stopPropagation()}
              className={cn(
                THUMB_BUTTON,
                "absolute top-3 z-10 opacity-100 transition-opacity duration-150 sm:opacity-0 sm:group-hover/work-card:opacity-100 sm:group-focus-within/work-card:opacity-100 data-popup-open:opacity-100 max-md:opacity-100",
                isVideoDone ? "right-13" : "right-3",
              )}
            >
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
          </div>

          <div className="p-4">
            <p className="text-foreground line-clamp-2 min-h-[46px] text-[15px] leading-[1.55] break-words whitespace-pre-wrap">
              {prompt}
            </p>
            <div className="text-muted-foreground mt-2 space-y-0.5 text-[13px] leading-[1.5]">
              <p className="line-clamp-1">{modelLine}</p>
              <p className="line-clamp-1 tabular-nums">{kindLine}</p>
            </div>
          </div>
        </article>

        <DropdownMenuContent side="top" sideOffset={6} align="end" className="w-48">
          <DropdownMenuItem onClick={() => actions.reEdit(record)}>
            <Pencil />
            重新编辑
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={offline || actions.busy}
            title={offline ? "原模型已下线，请重新编辑" : "用同样的设置再生成一次"}
            onClick={() => void actions.regenerate(record)}
          >
            {actions.busy ? <Loader2 className="animate-spin" /> : <RotateCw />}
            再次生成
          </DropdownMenuItem>
          <DropdownMenuItem render={<Link to={`/conversations/${record.conversationId}`} />}>
            <MessageSquare />
            打开对话
          </DropdownMenuItem>
          {cancelable && (
            <DropdownMenuItem disabled={actions.busy} onClick={() => void actions.cancel(record)}>
              <CircleStop />
              取消
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={copyPrompt}>
            <Copy />
            复制提示词
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!output?.url} onClick={download}>
            <Download />
            下载
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!sendable || sendToCanvas.busy}
            title={sendable ? "把这个结果放进一张新画布" : "这个结果不能发到画布"}
            onClick={send}
          >
            {sendToCanvas.busy ? <Loader2 className="animate-spin" /> : <Workflow />}
            发到画布
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={() => setConfirmDelete(true)}>
            <Trash2 />
            删除记录
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <ConfirmDialog
        open={confirmDelete}
        title="删除这条记录？"
        description={
          active
            ? hualongBillingEnabled
              ? "其中进行中的生成会被取消。已经生成的素材仍保留在资产里。"
              : "其中进行中的生成会被取消，积分退回。已经生成的素材仍保留在资产里。"
            : "已经生成的素材仍保留在资产里。"
        }
        confirmLabel="删除"
        destructive
        busy={deleting}
        onConfirm={() => void remove()}
        onCancel={() => setConfirmDelete(false)}
      />
    </>
  );
}
