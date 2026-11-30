import { LockKeyhole } from "lucide-react";

import { cn } from "@/lib/utils";

/** 当前版本强制使用本地存储，不提供云端共享和备案能力。 */
export const LOCAL_CONTENT_ONLY = true;

/** 共享与交付统一的用户说明。 */
export const SHARING_UNAVAILABLE = "本地存储模式不支持共享或交付，内容只保存在当前设备，不会上传。";

/** 真人库与方舟备案统一的用户说明。 */
export const HUMAN_LIBRARY_UNAVAILABLE =
  "本地存储模式不支持真人库备案，图片只保存在当前设备，不会上传到真人库。";

/** Agent 本轮撤销暂不支持的说明。 */
export const AGENT_UNDO_UNAVAILABLE =
  "本地存储模式暂不支持撤销本轮，已完成的画布改动不会被自动回退。";

/**
 * 本地模式能力说明：用于旧入口仍可直接打开时的兜底反馈。
 * @param title 能力名称
 * @param message 不可用原因
 * @param compact 是否用于浮层，减少上下留白
 */
export function LocalModeUnsupported({
  title,
  message,
  compact = false,
}: {
  title: string;
  message: string;
  compact?: boolean;
}) {
  return (
    <div
      role="status"
      data-slot="local-mode-unsupported"
      className={cn(
        "ring-chrome-border bg-chrome-hover mx-auto flex w-full max-w-xl items-start gap-3 rounded-2xl px-4 ring-1 [corner-shape:squircle]",
        compact ? "py-3" : "my-10 py-5",
      )}
    >
      <span className="bg-foreground/8 grid size-9 shrink-0 place-items-center rounded-full">
        <LockKeyhole className="size-4" aria-hidden="true" />
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-medium">{title}</span>
        <span className="text-muted-foreground mt-0.5 block text-xs leading-5">{message}</span>
      </span>
    </div>
  );
}
