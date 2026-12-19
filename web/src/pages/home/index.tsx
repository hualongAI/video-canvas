import { useEffect, useState, type ComponentType, type SVGProps } from "react";
import { Image as ImageIcon, Video } from "lucide-react";

import { KeyGuide } from "@/components/credentials/key-guide";
import { Composer } from "@/components/home/composer";
import { RecentRecords } from "@/components/home/recent-records";
import { cn } from "@/lib/utils";
import { useComposerStore } from "@/store/composer";
import { takeCarry } from "@/utils/home/carry";

/** 作品墙的筛选：全部 / 只看视频 / 只看图片 */
type WorkFilter = "all" | "video" | "image";

/** 筛选胶囊，顺序即排列顺序；「全部」不带图标 */
const FILTERS: Array<{
  /** 筛选值 */
  value: WorkFilter;
  /** 文字 */
  label: string;
  /** 图标；没有就不画 */
  icon: ComponentType<SVGProps<SVGSVGElement>> | null;
}> = [
  { value: "all", label: "全部", icon: null },
  { value: "video", label: "视频", icon: Video },
  { value: "image", label: "图片", icon: ImageIcon },
];

/**
 * 工作台（设计稿 docs/design/工作台首页）：左上「工作台」标题在顶栏里（窄屏改到这里），
 * 下面一排筛选胶囊和作品墙，输入台停靠在内容区底部、浮在作品墙上面。
 * 内容区自己是滚动容器：作品墙从头往下滚，输入台始终在底部；底部留出输入台的高度，
 * 最后一行作品能滚到输入台上方。点「生成」留在这一页，新作品以「生成中」出现在墙上（见 Composer 的 stay）。
 * 登录页「做同款」带来的提示词照旧填进输入台。
 */
export default function Home() {
  const [filter, setFilter] = useState<WorkFilter>("all");
  const fill = useComposerStore((state) => state.fill);
  const mode = useComposerStore((state) => state.mode);
  /** 引导条跟着输入台的模式走：切到视频而视频 Key 没配时，提示也跟着换 */
  const usage = mode === "video" ? "video" : "image";

  /** 登录页「做同款」带来的提示词：只取一次，填进输入台并聚焦，不自动提交，由用户确认后再发 */
  useEffect(() => {
    const carried = takeCarry();
    if (carried) fill(carried);
  }, [fill]);

  /* 根容器的高度就是「视口减顶栏」，而且不能用 flex-1：它是上一层（页面转场容器）的 flex 子项，
     而那一层自己没有定高，flex-basis 0% 会退化成按内容算高度，作品墙一多就把根容器撑高，
     停靠的输入台跟着跑到视口外面；shrink-0 + 固定高度才能让作品墙在自己的滚动区里滚 */
  return (
    <div className="relative flex h-[calc(100svh_-_3.5rem)] min-h-0 shrink-0 flex-col md:h-[calc(100svh_-_4.5rem)]">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-[27rem] md:px-9 md:pt-5">
        <h1 className="font-display text-[28px] leading-tight font-bold tracking-tight md:hidden">
          工作台
        </h1>

        <div
          role="tablist"
          aria-label="筛选作品"
          className={cn("flex items-center gap-2.5", "mt-4 md:mt-0")}
        >
          {FILTERS.map((item) => {
            const active = item.value === filter;
            return (
              <button
                key={item.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(item.value)}
                className={cn(
                  "focus-visible:ring-ring/50 inline-flex h-11 items-center gap-2 rounded-full border px-[18px] text-[15px] font-medium outline-none transition-colors duration-150 focus-visible:ring-3",
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-card text-foreground hover:bg-muted",
                )}
              >
                {item.icon && <item.icon className="size-4" strokeWidth={1.75} aria-hidden />}
                {item.label}
              </button>
            );
          })}
        </div>

        <div className="mt-5">
          <RecentRecords filter={filter} />
        </div>
      </div>

      {/* 停靠的输入台：外层不吃点击，作品墙在它两侧照常可点；内层恢复 */}
      <div
        data-slot="composer-dock"
        className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center px-4 pb-10 md:px-9"
      >
        <div className="pointer-events-auto w-full min-w-0 max-w-240">
          <KeyGuide usage={usage} />
          <Composer target="new" docked stay />
        </div>
      </div>
    </div>
  );
}
