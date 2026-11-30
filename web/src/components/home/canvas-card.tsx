import { openDialog } from "@/store/dialog";
import { DramaShareDialog } from "@/pages/drama/share-dialog";
import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { motion } from "motion/react";
import { Loader2, MoreHorizontal, Plus, Trash2 } from "lucide-react";

import type { CanvasListItemDto } from "@/api/canvas/type";
import { CanvasCover } from "@/components/home/canvas-cover";
import { LOCAL_CONTENT_ONLY, SHARING_UNAVAILABLE } from "@/components/local-mode/unsupported";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { useCanvasTransitionStyle } from "@/hooks/use-canvas-transition";
import { DURATION, EASE_OUT, TAP } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { formatCanvasTime } from "@/utils/home/home";

/**
 * 画布卡的两种外观（设计稿 docs/design/首页 第 5 节）：
 * overlay 是首页最近画布的小卡，标题叠在封面底部的渐变上；
 * panel 是作品页的大卡，和短剧卡同一个样子：16:10 圆角封面（细描边），标题和时间在封面下面，没有外框。
 */
export type CanvasCardVariant = "overlay" | "panel";

/** 卡片外框：overlay 本身就是 4:3 封面；panel 没有外框，封面和文字直接排在网格里 */
const FRAME = {
  overlay: "aspect-[4/3] rounded-xl",
  panel: "",
} as const;

/** panel 的封面区：16:10、18px 圆角、细描边，和短剧卡一致 */
const PANEL_COVER = "aspect-16/10 rounded-[18px]";

/** 卡片删除时的退出淡出（不做入场动画，加载态由骨架屏承担） */
const EXIT_MOTION = {
  exit: { opacity: 0, transition: { duration: DURATION.base * 0.7 } },
};

/** 封面悬停放大用 CSS 过渡（跟着卡片的 group-hover），时长和曲线仍取自 lib/motion */
const COVER_TRANSITION = {
  transitionDuration: `${DURATION.base}s`,
  transitionTimingFunction: `cubic-bezier(${EASE_OUT.join(",")})`,
};

/** 卡片右上角的「⋯」：目前只有删除，删除不能撤销，所以要先确认 */
function CardActions({
  title,
  onDelete,
  onShare,
}: {
  title: string;
  onDelete: () => void;
  onShare?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  return (
    <>
      <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger
          aria-label="更多操作"
          className={cn(
            "bg-cover-scrim absolute top-2 right-2 z-10 grid size-7 place-items-center rounded-full text-cover-foreground outline-none",
            "opacity-0 transition-opacity duration-150 group-hover/card:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100",
            "focus-visible:ring-2 focus-visible:ring-cover-foreground/70 max-md:opacity-100 [&_svg]:size-4",
          )}
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={6} className="w-36">
          {onShare && (
            <DropdownMenuItem
              disabled={LOCAL_CONTENT_ONLY}
              title={LOCAL_CONTENT_ONLY ? SHARING_UNAVAILABLE : undefined}
              onClick={onShare}
            >
              {LOCAL_CONTENT_ONLY ? "共享画布（不支持）" : "共享画布"}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem variant="destructive" onClick={() => setConfirmOpen(true)}>
            <Trash2 />
            删除
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除「{title}」？</AlertDialogTitle>
            <AlertDialogDescription>
              画布里的节点和连线会一起删除，删除后无法恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirmOpen(false);
                onDelete();
              }}
            >
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** 一张画布卡：点击进画布（用 Link，中键能新开标签页），右上角「⋯」可删除 */
export function CanvasCard({
  canvas,
  variant,
  deleting,
  onTransferred,
  shared,
  onDelete,
}: {
  canvas: CanvasListItemDto;
  variant: CanvasCardVariant;
  /** 删除请求进行中：半透明、不可点 */
  deleting?: boolean;
  onTransferred?: () => void;
  /** 首页最近画布里也有这张卡：从首页点「更多」进来时它是转场的共享元素 */
  shared?: boolean;
  onDelete: () => void;
}) {
  const time = formatCanvasTime(canvas.updatedAt);
  const transitionStyle = useCanvasTransitionStyle(canvas.id, shared);

  return (
    <motion.div
      data-slot="canvas-card"
      data-variant={variant}
      {...EXIT_MOTION}
      whileTap={TAP}
      style={transitionStyle}
      className={cn(
        "group/card relative min-w-0",
        FRAME[variant],
        variant === "overlay" && "overflow-hidden",
        deleting && "pointer-events-none opacity-50",
      )}
    >
      <Link
        to={`/canvas/${canvas.id}`}
        target="_blank"
        rel="noopener"
        aria-label={`打开画布 ${canvas.title}`}
        className={cn(
          "block outline-none",
          variant === "overlay" ? "absolute inset-0" : "rounded-[18px]",
          "focus-visible:ring-ring/60 focus-visible:ring-3",
          variant === "overlay" && "rounded-xl focus-visible:ring-inset",
        )}
      >
        <div
          className={cn(
            "relative overflow-hidden",
            variant === "overlay"
              ? "absolute inset-0"
              : cn(
                  PANEL_COVER,
                  "ring-chrome-border group-hover/card:ring-foreground/20 ring-1 transition-shadow duration-150",
                ),
          )}
        >
          <div
            style={COVER_TRANSITION}
            className="size-full transition-transform group-hover/card:scale-[1.03] motion-reduce:group-hover/card:scale-100"
          >
            <CanvasCover id={canvas.id} coverUrl={canvas.coverUrl} />
          </div>
        </div>
        {variant === "overlay" ? (
          <div className="from-cover-scrim absolute inset-x-0 bottom-0 bg-linear-to-t to-transparent px-3 pt-7 pb-2.5 text-cover-foreground">
            <div className="truncate text-[13px] font-semibold">{canvas.title}</div>
            <div className="text-[11px] tabular-nums opacity-75">{time}</div>
          </div>
        ) : (
          <div className="px-1 pt-3">
            <div className="truncate text-[15px] font-medium">{canvas.title}</div>
            <div className="text-muted-foreground mt-1 text-[13px] tabular-nums">{time}</div>
          </div>
        )}
      </Link>
      <div className={cn(variant === "panel" && "absolute inset-x-0 top-0")}>
        <CardActions
          onShare={
            onTransferred &&
            (() =>
              openDialog(DramaShareDialog, {
                id: canvas.id,
                title: canvas.title,
                revision: canvas.revision,
                transferred: onTransferred,
              }))
          }
          title={canvas.title}
          onDelete={onDelete}
        />
      </div>
    </motion.div>
  );
}

/** 两种卡片底部信息区的占位高度，新建卡和骨架屏靠它和真卡对齐 */
function PanelInfoSpacer() {
  return (
    <div aria-hidden className="invisible px-1 pt-3">
      <div className="text-[15px]">&nbsp;</div>
      <div className="mt-1 text-[13px]">&nbsp;</div>
    </div>
  );
}

/**
 * 「＋ 新建画布」卡：和画布卡用同一套骨架（4:3 封面区 + 信息区），
 * 「＋」叠在上面居中，所以列表为空或失败时也是完整卡高。
 */
export function NewCanvasCard({
  variant,
  creating,
  onCreate,
}: {
  variant: CanvasCardVariant;
  creating: boolean;
  onCreate: () => void;
}) {
  /** 从首页点「更多」进来时，它和首页的「新建画布」卡是同一个共享元素 */
  const transitionStyle = useCanvasTransitionStyle("new");
  return (
    <motion.button
      type="button"
      data-slot="new-canvas-card"
      disabled={creating}
      whileTap={creating ? undefined : TAP}
      style={transitionStyle}
      onClick={onCreate}
      className={cn(
        "group/new text-muted-foreground relative min-w-0 text-left outline-none",
        "hover:text-foreground focus-visible:ring-ring/60 transition-colors duration-150 focus-visible:ring-3 disabled:cursor-progress",
        FRAME[variant],
      )}
    >
      {variant === "panel" && (
        <>
          <div className={PANEL_COVER} />
          <PanelInfoSpacer />
        </>
      )}
      <span
        className={cn(
          "group-hover/new:bg-chrome-hover absolute flex flex-col items-center justify-center gap-2.5 transition-colors duration-150",
          variant === "overlay"
            ? "bg-muted/40 ring-border inset-0 rounded-xl ring-1 ring-inset"
            : cn(
                PANEL_COVER,
                "inset-x-0 top-0 border border-dashed border-[color-mix(in_oklch,var(--foreground)_18%,transparent)]",
              ),
        )}
      >
        <span
          className={cn(
            "bg-chrome-hover ring-chrome-border grid place-items-center rounded-full ring-1",
            variant === "overlay" ? "size-10" : "size-12",
          )}
        >
          {creating ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-5" />}
        </span>
        <span className={variant === "overlay" ? "text-[13px]" : "text-sm"}>
          {creating ? "正在创建…" : "新建画布"}
        </span>
      </span>
    </motion.button>
  );
}

/** 加载中的卡片骨架，尺寸和真卡一致 */
export function CanvasCardSkeleton({ variant }: { variant: CanvasCardVariant }) {
  if (variant === "overlay") return <Skeleton className="aspect-[4/3] rounded-xl" />;
  return (
    <div>
      <Skeleton className={cn(PANEL_COVER, "motion-reduce:animate-none")} />
      <div className="px-1 pt-3">
        <Skeleton className="h-3.5 w-1/2" />
        <Skeleton className="mt-2 h-3 w-1/3" />
      </div>
    </div>
  );
}

/** 卡片列表旁边的说明：空、搜索无结果、失败，在剩余列里垂直居中 */
export function CardListNote({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "text-muted-foreground flex flex-col items-center justify-center gap-2 self-center py-6 text-center text-[13px]",
        className ?? "col-span-full sm:col-start-2",
      )}
    >
      {children}
    </div>
  );
}
