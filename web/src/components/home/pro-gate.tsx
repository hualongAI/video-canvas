import { useCallback, useState, type MouseEvent, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { ArrowUpRight, FolderOpen, Workflow, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useIsMobile } from "@/hooks/use-mobile";

/** 无限画布的列表页：侧栏的「无限画布」和「最近画布 · 全部」都去这里 */
export const INFINITE_CANVAS_PATH = "/canvases";

/** 「已经说明过一次」记在本机，跨标签页、跨会话都算数 */
export const PRO_GATE_SEEN_KEY = "hl.proGateSeen";

/**
 * 说明过没有。隐私模式下 localStorage 连读都会抛错，这时当作已经看过：
 * 宁可少说明一次，也不要每次点入口都弹。
 */
function hasSeen(): boolean {
  try {
    return globalThis.localStorage?.getItem(PRO_GATE_SEEN_KEY) === "1";
  } catch {
    return true;
  }
}

/** 记成已说明；存不进去只影响下次还弹不弹，不影响跳转 */
function markSeen() {
  try {
    globalThis.localStorage?.setItem(PRO_GATE_SEEN_KEY, "1");
  } catch {
    /** 隐私模式等存不进去：下次再说明一次，可以接受 */
  }
}

/** 三条要点：画布是什么、东西放在哪、什么时候去 */
const POINTS = [
  {
    icon: Workflow,
    title: "节点式编排自动保存",
    hint: "镜头和素材连成节点，改动自己存下来。",
  },
  {
    icon: FolderOpen,
    title: "产物独立存放，不混进最近生成",
    hint: "画布的成品留在画布自己身上。",
  },
  {
    icon: ArrowUpRight,
    title: "需要时再过去，单向",
    hint: "画布是另一套全屏界面，专门做多镜头编排。",
  },
];

/**
 * 进无限画布前的一次说明：标题、三条要点，两个按钮。「留在工作台」只是关掉，
 * 「进入无限画布」关掉并跳过去。两条路都算说明过了，不会再弹。
 */
function ProGateDialog({
  open,
  onDismiss,
  onEnter,
}: {
  open: boolean;
  onDismiss: () => void;
  onEnter: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Esc、点遮罩、点右上角关闭都走这里，和两个按钮一样算说明过
        if (!next) onDismiss();
      }}
    >
      <DialogContent
        variant="chrome"
        showCloseButton={false}
        className="home-theme-portal gap-4 px-5 py-4 sm:max-w-md"
      >
        <DialogHeader className="gap-1.5">
          <DialogTitle className="pr-7 text-base leading-snug">
            无限画布：给多镜头工作流用的节点编辑器
          </DialogTitle>
          <DialogDescription className="text-xs leading-5">
            只在第一次进入前说明一次，之后点「无限画布」直接过去。
          </DialogDescription>
        </DialogHeader>

        <ul className="grid gap-3">
          {POINTS.map(({ icon: Icon, title, hint }) => (
            <li key={title} className="flex gap-3">
              <span className="bg-muted text-muted-foreground mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg [&_svg]:size-3.5">
                <Icon aria-hidden />
              </span>
              <div className="min-w-0">
                <p className="text-foreground text-[13px] leading-5 font-medium">{title}</p>
                <p className="text-muted-foreground text-xs leading-5">{hint}</p>
              </div>
            </li>
          ))}
        </ul>

        <DialogFooter className="border-chrome-border bg-transparent">
          <Button variant="outline" onClick={onDismiss}>
            留在工作台
          </Button>
          <Button onClick={onEnter}>进入无限画布</Button>
        </DialogFooter>

        {/* 用自带关闭按钮的话无障碍名是英文的 Close，这里换成中文 */}
        <DialogClose
          aria-label="关闭"
          title="关闭"
          className="text-muted-foreground hover:bg-chrome-hover hover:text-foreground focus-visible:ring-ring absolute top-2.5 right-2.5 grid size-7 place-items-center rounded-full outline-none focus-visible:ring-2 [&_svg]:size-4"
        >
          <X aria-hidden />
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 进无限画布前说明一次：第一次点入口先拦下来弹说明，之后直达。
 * 窄屏不弹、直接跳——抽屉里再叠一层弹窗反而挡住入口，而且画布本身能返回。
 *
 * ```tsx
 * const { onNavigate, gate } = useProGate();
 * <Link to={INFINITE_CANVAS_PATH} onClick={onNavigate}>无限画布</Link>
 * {gate}
 * ```
 * @returns onNavigate 挂到入口的 onClick 上，该先说明时它会 preventDefault 拦下这次跳转；
 *        gate 说明弹窗，在侧栏里渲染一次
 */
export function useProGate(): {
  onNavigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  gate: ReactNode;
} {
  const navigate = useNavigate();
  const narrow = useIsMobile();
  const [open, setOpen] = useState(false);

  /** 关掉就算说明过了 */
  const dismiss = useCallback(() => {
    setOpen(false);
    markSeen();
  }, []);

  const enter = useCallback(() => {
    dismiss();
    navigate(INFINITE_CANVAS_PATH);
  }, [dismiss, navigate]);

  const onNavigate = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      // 已经说明过、或者窄屏：放行，链接自己跳
      if (narrow || hasSeen()) return;
      event.preventDefault();
      setOpen(true);
    },
    [narrow],
  );

  return {
    onNavigate,
    gate: <ProGateDialog open={open} onDismiss={dismiss} onEnter={enter} />,
  };
}
