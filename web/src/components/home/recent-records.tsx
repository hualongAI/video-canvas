import { useMemo, useState } from "react";
import { Clapperboard, Image as ImageIcon, ImagePlus, Sparkles } from "lucide-react";
import { motion } from "motion/react";

import type { TaskOutput } from "@/api/generation-task/type";
import { MediaLightbox, type LightboxTarget } from "@/components/canvas/media-lightbox";
import { PreviewDialog } from "@/components/conversation/preview-dialog";
import { addResultAsReference, mergeRecordTasks } from "@/hooks/use-record-actions";
import { useRecentRecords } from "@/hooks/use-recent-records";
import { TAP } from "@/lib/motion";
import { useTasksStore } from "@/store/tasks";
import type { PreviewItem } from "@/utils/canvas/preview-items";
import { recordPreviewItems } from "@/utils/conversation/preview-items";

import { WorkCard, type WorkPreviewTarget } from "./work-card";

/** 音频结果的无障碍标题和播放内容 */
type AudioPreviewTarget = {
  /** 要播放的音频产出 */
  output: TaskOutput;
  /** 播放弹窗的无障碍标题 */
  title: string;
};

/** 作品墙网格：窄屏一列、平板两列、桌面四列，中间宽度三列 */
const GRID = "grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-4";

/** 首页作品墙的加载骨架：4 张卡保持网格稳定 */
function WorkWallSkeleton() {
  return (
    <>
      {Array.from({ length: 4 }, (_, index) => (
        <div
          key={index}
          data-slot="work-card-skeleton"
          aria-hidden
          className="bg-card border-border/70 overflow-hidden rounded-xl border"
        >
          <div className="bg-muted aspect-[16/10] animate-pulse motion-reduce:animate-none" />
          <div className="space-y-2 p-4">
            <div className="bg-muted h-4 w-5/6 animate-pulse rounded motion-reduce:animate-none" />
            <div className="bg-muted h-4 w-3/5 animate-pulse rounded motion-reduce:animate-none" />
            <div className="bg-muted mt-2 h-3 w-1/2 animate-pulse rounded motion-reduce:animate-none" />
          </div>
        </div>
      ))}
    </>
  );
}

/**
 * 作品墙空状态：按当前筛选给一句对应文案。
 * @param filter 当前筛选
 */
function WorkWallEmpty({ filter }: { filter: "all" | "video" | "image" }) {
  const Icon = filter === "video" ? Clapperboard : filter === "image" ? ImageIcon : Sparkles;
  const text =
    filter === "video"
      ? "还没有视频作品"
      : filter === "image"
        ? "还没有图片作品"
        : "还没有作品，在下方描述一个画面试试";
  return (
    <div
      data-slot="work-wall-empty"
      role="status"
      className="text-muted-foreground flex flex-col items-center justify-center gap-3 py-12 text-center text-sm"
    >
      <Icon className="size-8 opacity-50" aria-hidden />
      <p>{text}</p>
    </div>
  );
}

/**
 * 首页作品墙：把最近多段对话的记录按结果格铺成卡片墙，点开可连续翻看整面墙。
 * @param filter 作品种类筛选
 */
export function RecentRecords({ filter }: { filter: "all" | "video" | "image" }) {
  const { records, status } = useRecentRecords();
  const taskMap = useTasksStore((state) => state.tasks);
  const [lightbox, setLightbox] = useState<LightboxTarget | null>(null);
  const [audioPreview, setAudioPreview] = useState<AudioPreviewTarget | null>(null);

  const cards = useMemo(() => {
    return records
      .filter((record) => filter === "all" || record.kind === filter)
      .flatMap((record) => {
        const count = Number.isFinite(record.count) ? Math.max(0, Math.floor(record.count)) : 0;
        return Array.from({ length: count }, (_, index) => ({ record, index }));
      });
  }, [filter, records]);

  const { previewItems, previewOutputs } = useMemo(() => {
    const items: PreviewItem[] = [];
    const outputs = new Map<string, TaskOutput>();
    for (const card of cards) {
      const tasks = mergeRecordTasks(card.record, taskMap);
      const recordItems = recordPreviewItems(card.record, tasks);
      const initial = card.record.tasks[card.index];
      const task = initial ? (taskMap[String(initial.id)] ?? initial) : undefined;
      if (!task) continue;
      const item = recordItems.find((candidate) => candidate.id === String(task.id));
      if (!item) continue;
      const output = task.status === "succeeded" ? task.outputs?.[0] : undefined;
      if (!output) continue;
      items.push(item);
      outputs.set(item.id, output);
    }
    return { previewItems: items, previewOutputs: outputs };
  }, [cards, taskMap]);

  const openPreview = ({ record, output, id, origin }: WorkPreviewTarget) => {
    if (output.media_type === "audio") {
      setAudioPreview({ output, title: record.prompt || "音频结果" });
      return;
    }
    if (output.media_type === "image" || output.media_type === "video") {
      setLightbox({ id, origin });
    }
  };

  const renderLightboxAction = (item: PreviewItem) => {
    const output = previewOutputs.get(item.id);
    if (!output) return null;
    return (
      <motion.button
        type="button"
        whileTap={TAP}
        title="用作参考（图片、视频、音频都可以）"
        onClick={() => addResultAsReference(output)}
        className="bg-chrome ring-chrome-border text-foreground hover:bg-chrome-hover focus-visible:ring-node-ring flex h-7 items-center gap-1.5 rounded-full px-3 ring-1 transition-colors outline-none focus-visible:ring-2"
      >
        <ImagePlus className="size-3.5" />
        用作参考
      </motion.button>
    );
  };

  const loading = (status === "loading" || status === "idle") && cards.length === 0;

  return (
    <>
      {loading ? (
        <div data-slot="work-wall" aria-busy="true" className={GRID}>
          <WorkWallSkeleton />
        </div>
      ) : cards.length === 0 ? (
        <WorkWallEmpty filter={filter} />
      ) : (
        <div data-slot="work-wall" className={GRID}>
          {cards.map(({ record, index }) => (
            <WorkCard
              key={`${record.id}-${index}`}
              record={record}
              index={index}
              onPreview={openPreview}
            />
          ))}
        </div>
      )}

      <MediaLightbox
        items={previewItems}
        target={lightbox}
        onActiveChange={(id) => setLightbox((current) => (current ? { ...current, id } : current))}
        countLabel="作品墙"
        renderAction={renderLightboxAction}
        onClose={() => setLightbox(null)}
      />
      <PreviewDialog
        output={audioPreview?.output ?? null}
        title={audioPreview?.title ?? ""}
        onClose={() => setAudioPreview(null)}
      />
    </>
  );
}
