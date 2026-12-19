import { useId, useRef } from "react";
import { Loader2, Lock, Music, Play, Plus, RotateCw, X } from "lucide-react";

import type { Capabilities, GenerationOp, RefKind } from "@/api/model/type";
import { cn } from "@/lib/utils";
import type { ComposerRef } from "@/utils/conversation/submission";
import {
  acceptableRefKinds,
  refLabelForOp,
  refMax,
  refSpecForOp,
} from "@/utils/tasks/capabilities";

/** 模型清单的加载状态：决定槽位置灰时写「加载中」还是「暂无可用模型」 */
type ModelsStatus = "idle" | "loading" | "ready" | "error";

/** 输入卡片里的一个素材槽位 */
type Slot = {
  /** 槽位标识，用于 data-slot 与无障碍 id */
  key: "image" | "first" | "last" | "audio" | "video";
  /** 槽位名 */
  label: string;
  /** 这个槽收哪类素材 */
  kind: RefKind;
  /** 已经放进来的素材：多张的槽可能有多个 */
  items: ComposerRef[];
  /** 能不能放多个 */
  multiple: boolean;
  /** 放不了 / 放不下的原因；null 表示可以放 */
  reason: string | null;
  /** 可以放时的一句说明（数量上限、单个大小） */
  hint: string | null;
  /** 空槽里画什么图标：加号是还能加，锁是暂时不开放 */
  icon: "plus" | "lock";
};

/** 取第一条成立的原因 */
const firstReason = (...reasons: Array<string | null>) => reasons.find(Boolean) ?? null;

/** 槽位里素材文件的接受类型 */
const ACCEPT: Record<RefKind, string> = { image: "image/*", video: "video/*", audio: "audio/*" };

/** 单个素材缩略图的边长（px） */
const TILE = "size-14";

/**
 * 输入卡片的参考素材槽位：参考图（多张）、首帧、尾帧、参考音频；
 * 模型开了参考视频或有视频编辑 / 延展 / 超分方式时，再显示参考视频 / 源视频槽（源视频不受 refs.video 控制，固定 1 个）。
 * 能不能放完全由模型能力决定（caps.refs 的 on / max / max_mb），放不下的槽置灰，原因写在槽位下方。
 * 首帧只在图生视频、首尾帧时生效：网关按 images[0] 当首帧，选中首帧时由输入卡片把生成方式切到 i2v。
 * 尾帧只在首尾帧（flf）时生效：模型支持首尾帧才能放，选中尾帧时这张图放到图片队列第 2 位、生成方式切到 flf。
 * 上传中显示转圈，失败显示重试，每张都能单独移除；点空槽选文件，粘贴和拖入仍由输入卡片处理。
 * @param mode 当前创作模式：首帧、参考音频、参考视频只在视频下可用
 * @param refs 已经放进输入卡片的参考素材
 * @param caps 当前模型能力；没有可用模型时为空
 * @param status 模型清单的加载状态
 * @param op 当前生成方式：图生视频、首尾帧时图片队列的第一张就是首帧，首尾帧的第二张是尾帧
 * @param onFiles 往通用槽里加文件（参考图 / 参考音频 / 参考视频）
 * @param onFirstFrame 选中首帧
 * @param onLastFrame 选中尾帧（只有模型支持首尾帧时才会触发）
 * @param onRetry 重试上传失败的素材
 * @param onRemove 移除某个素材
 */
export function ComposerRefs({
  mode,
  refs,
  caps,
  status,
  op,
  onFiles,
  onFirstFrame,
  onLastFrame,
  onRetry,
  onRemove,
}: {
  mode: "image" | "video";
  refs: ComposerRef[];
  caps: Capabilities | undefined;
  status: ModelsStatus;
  op: GenerationOp | undefined;
  onFiles: (files: File[]) => void;
  onFirstFrame: (file: File) => void;
  onLastFrame: (file: File) => void;
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const base = useId();
  const isVideo = mode === "video";
  const ops = caps?.ops ?? [];
  const accepted = caps ? acceptableRefKinds(caps) : [];
  const imageMax = refMax(caps, "image");
  const audioMax = refMax(caps, "audio");
  const videoSpec = refSpecForOp(caps, "video", op);
  const videoMax = videoSpec?.on ? videoSpec.max : 0;
  const imageMb = caps?.refs.image.max_mb ?? 0;
  const audioMb = caps?.refs.audio.max_mb ?? 0;
  const videoMb = videoSpec?.max_mb ?? 0;
  const videoLabel = refLabelForOp(caps, "video", op);
  const showVideoSlot = accepted.includes("video");

  const images = refs.filter((ref) => ref.kind === "image");
  const audios = refs.filter((ref) => ref.kind === "audio");
  const videos = refs.filter((ref) => ref.kind === "video");
  /** 图生视频、首尾帧时图片队列的第一张就是首帧；首尾帧的第二张是尾帧；其余仍是参考图 */
  const isFrames = isVideo && op === "flf";
  const firstFrame = isVideo && (op === "i2v" || isFrames) ? (images[0] ?? null) : null;
  const lastFrame = isFrames ? (images[1] ?? null) : null;
  const references = firstFrame ? images.slice(lastFrame ? 2 : 1) : images;

  /** 没有可用模型时四种槽位共用的原因 */
  const noModel =
    caps === undefined
      ? status === "error"
        ? "模型加载失败，点模型按钮重试"
        : status === "ready"
          ? "暂无可用模型"
          : "模型加载中…"
      : null;

  const slots: Slot[] = [
    {
      key: "image",
      label: "参考图",
      kind: "image",
      items: references,
      multiple: true,
      reason: firstReason(
        noModel,
        caps && !accepted.includes("image") ? "当前模型不支持参考图片" : null,
        !caps?.refs.image.on ? "当前模型不收参考图" : null,
        references.length >= imageMax ? `参考图已满（最多 ${imageMax} 张）` : null,
      ),
      hint: imageMb > 0 ? `最多 ${imageMax} 张 · 单张 ≤ ${imageMb} MB` : `最多 ${imageMax} 张`,
      icon: "plus",
    },
    {
      key: "first",
      label: "首帧",
      kind: "image",
      items: firstFrame ? [firstFrame] : [],
      multiple: false,
      reason: firstReason(
        noModel,
        isVideo ? null : "图片生成没有首帧",
        !caps?.refs.image.on ? "当前模型不收首帧" : null,
        ops.includes("i2v") ? null : "当前模型不支持图生视频",
      ),
      hint: "选中后生成方式切到图生视频",
      icon: "plus",
    },
    {
      key: "last",
      label: "尾帧",
      kind: "image",
      items: lastFrame ? [lastFrame] : [],
      multiple: false,
      reason: firstReason(
        noModel,
        isVideo ? null : "图片生成没有尾帧",
        !caps?.refs.image.on ? "当前模型不收尾帧" : null,
        ops.includes("flf") ? null : "当前模型不支持首尾帧",
        images.length >= imageMax && !lastFrame ? `参考图已满（最多 ${imageMax} 张）` : null,
      ),
      hint: "选中后生成方式切到首尾帧：第 1 张首帧、第 2 张尾帧",
      icon: "plus",
    },
    {
      key: "audio",
      label: "参考音频",
      kind: "audio",
      items: audios,
      multiple: true,
      reason: firstReason(
        noModel,
        isVideo ? null : "图片生成不收参考音频",
        caps && !accepted.includes("audio") ? "当前模型不支持参考音频" : null,
        !caps?.refs.audio.on ? "当前模型不收音频" : null,
        audios.length >= audioMax ? `参考音频已满（最多 ${audioMax} 个）` : null,
      ),
      hint: audioMb > 0 ? `最多 ${audioMax} 个 · 单个 ≤ ${audioMb} MB` : `最多 ${audioMax} 个`,
      icon: "plus",
    },
  ];

  /**
   * 参考视频与视频编辑 / 延展 / 超分共用一个素材槽：模型开了参考视频，或支持源视频方式时都要显示；
   * 源视频不受 refs.video 开关控制，固定只收 1 个。
   */
  if (showVideoSlot) {
    slots.push({
      key: "video",
      label: videoLabel,
      kind: "video",
      items: videos,
      multiple: videoMax > 1,
      reason: firstReason(
        noModel,
        isVideo ? null : `图片生成不收${videoLabel}`,
        videos.length >= videoMax ? `${videoLabel}已满（最多 ${videoMax} 个）` : null,
      ),
      hint: videoMb > 0 ? `最多 ${videoMax} 个 · 单个 ≤ ${videoMb} MB` : `最多 ${videoMax} 个`,
      icon: "plus",
    });
  }

  /**
   * 还没选到模型时只留「参考图」一格：四种槽位一起堆着，用户只会猜哪个能用。
   * 图片生成只用得到参考图，首帧、尾帧、参考音频、参考视频四格不画（画出来也只能置灰）。
   * 选到视频模型后按能力决定显示哪几格、哪几格置灰。
   */
  const visible =
    caps === undefined || !isVideo ? slots.filter((slot) => slot.key === "image") : slots;

  return (
    <div
      data-slot="composer-refs"
      className="flex flex-wrap items-start gap-x-3 gap-y-2 px-3.5 pb-3.5"
      aria-label="参考素材"
    >
      {visible.map((slot) => {
        const labelId = `${base}-${slot.key}-label`;
        const reasonId = `${base}-${slot.key}-reason`;
        /** 单张的槽已经有内容时不再画加号；多张的槽画不下时加号置灰 */
        const showAdd = slot.multiple || slot.items.length === 0;
        return (
          <div
            key={slot.key}
            data-slot={`composer-slot-${slot.key}`}
            className="grid min-w-0 gap-2"
          >
            <div
              role="group"
              aria-labelledby={labelId}
              className="flex flex-wrap items-center gap-2"
            >
              {slot.items.map((item) => (
                <RefTile key={item.id} item={item} onRetry={onRetry} onRemove={onRemove} />
              ))}
              {showAdd && (
                <AddTile
                  label={slot.label}
                  accept={ACCEPT[slot.kind]}
                  multiple={slot.multiple}
                  reason={slot.reason}
                  reasonId={reasonId}
                  icon={slot.icon}
                  onPick={
                    slot.key === "first"
                      ? (files) => files[0] && onFirstFrame(files[0])
                      : slot.key === "last"
                        ? (files) => files[0] && onLastFrame(files[0])
                        : onFiles
                  }
                />
              )}
            </div>
            <div className="grid gap-0.5">
              <span
                id={labelId}
                title={slot.hint ?? undefined}
                className="text-muted-foreground text-xs leading-4"
              >
                {slot.label}
              </span>
              {slot.reason ? (
                <span
                  id={reasonId}
                  className="text-muted-foreground/80 max-w-40 text-[11px] leading-4"
                >
                  {slot.reason}
                </span>
              ) : (
                /** 没有原因时也让 aria-describedby 有落点：加号按钮只在置灰时才指它，所以这里留一个空的 */
                <span id={reasonId} className="sr-only">
                  {slot.hint ?? ""}
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * 一个空槽：虚线方块，点开选文件；放不了时置灰，原因由 aria-describedby 指到槽位下方那行字。
 * @param label 槽位名，用在无障碍名字里
 * @param accept 接受的文件类型
 * @param multiple 能不能一次选多个
 * @param reason 放不了的原因；null 表示能放
 * @param reasonId 原因那行字的 id
 * @param icon 空槽里的图标
 * @param onPick 选好文件
 */
function AddTile({
  label,
  accept,
  multiple,
  reason,
  reasonId,
  icon,
  onPick,
}: {
  label: string;
  accept: string;
  multiple: boolean;
  reason: string | null;
  reasonId: string;
  icon: "plus" | "lock";
  onPick: (files: File[]) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const disabled = reason !== null;
  return (
    <>
      <button
        type="button"
        disabled={disabled}
        aria-label={`添加${label}`}
        aria-describedby={disabled ? reasonId : undefined}
        title={reason ?? `添加${label}`}
        onClick={() => inputRef.current?.click()}
        className={cn(
          TILE,
          "focus-visible:ring-ring/50 grid shrink-0 place-items-center rounded-xl border border-dashed outline-none transition-colors duration-150 focus-visible:ring-3",
          disabled
            ? "border-border/70 text-muted-foreground/50 cursor-not-allowed"
            : "border-foreground/20 text-muted-foreground hover:border-foreground/35 hover:text-foreground hover:bg-muted/60 cursor-pointer",
        )}
      >
        {icon === "lock" ? (
          <Lock className="size-4" aria-hidden />
        ) : (
          <Plus className="size-4.5" aria-hidden />
        )}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple={multiple}
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (files.length > 0) onPick(files);
        }}
      />
    </>
  );
}

/**
 * 一张已放好的素材：图片画缩略图，视频取首帧叠播放标，音频是音符；
 * 上传中转圈，失败盖一层「重试」，右上角随时可以移除。
 * @param item 素材
 * @param onRetry 重试上传
 * @param onRemove 移除
 */
function RefTile({
  item,
  onRetry,
  onRemove,
}: {
  item: ComposerRef;
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  return (
    <div className={cn("relative shrink-0", TILE)} title={item.name}>
      <div className="bg-muted ring-foreground/10 size-full overflow-hidden rounded-xl ring-1">
        <RefMedia item={item} />
      </div>
      {item.status === "uploading" && (
        <span className="absolute inset-0 grid place-items-center rounded-xl bg-black/45 text-white">
          <Loader2 className="size-4 animate-spin" aria-label="上传中" />
        </span>
      )}
      {item.status === "error" && (
        <button
          type="button"
          aria-label={`重试上传 ${item.name}`}
          onClick={() => onRetry(item.id)}
          className="focus-visible:ring-ring/50 absolute inset-0 grid place-items-center rounded-xl bg-black/55 text-white outline-none focus-visible:ring-3"
        >
          <span className="grid justify-items-center gap-0.5 text-xs">
            <RotateCw className="size-3.5" aria-hidden />
            重试
          </span>
        </button>
      )}
      <button
        type="button"
        aria-label={`移除 ${item.name}`}
        onClick={() => onRemove(item.id)}
        className="bg-foreground text-background focus-visible:ring-ring/50 absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full outline-none focus-visible:ring-3"
      >
        <X className="size-3" aria-hidden />
      </button>
    </div>
  );
}

/** 一份素材的缩略内容：图片画图，视频取首帧并叠播放标，音频是音符（文件名放在 title 里） */
function RefMedia({ item }: { item: ComposerRef }) {
  if (item.kind === "audio") {
    return (
      <span className="text-muted-foreground grid size-full place-items-center rounded-xl">
        <Music className="size-5" aria-hidden />
        <span className="sr-only">{item.name}</span>
      </span>
    );
  }
  if (!item.url) return null;
  if (item.kind === "video") {
    return (
      <>
        <video
          src={item.url}
          muted
          preload="metadata"
          playsInline
          className="size-full rounded-xl object-cover"
        />
        <span className="absolute inset-0 m-auto grid size-6 place-items-center rounded-full bg-black/50 text-white">
          <Play className="size-3 fill-current" aria-hidden />
        </span>
      </>
    );
  }
  return (
    <img
      src={item.url}
      alt={item.name}
      draggable={false}
      className="size-full rounded-xl object-cover"
    />
  );
}
