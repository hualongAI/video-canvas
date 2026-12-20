import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { motion } from "motion/react";
import { ArrowUp, AtSign, ChevronDown, Loader2, SlidersHorizontal, Sparkle } from "lucide-react";
import { toast } from "sonner";

import type { SubmitTarget } from "@/api/conversation/type";
import { KeyInline } from "@/components/credentials/key-inline";
import { ComposerRefs } from "@/components/home/composer-refs";
import { ModelMenu } from "@/components/home/composer-model";
import { composerParamPlan, MoreParams, ParamChips } from "@/components/home/composer-params";
import { Segmented } from "@/components/home/segmented";
import { SoonTip } from "@/components/home/soon";
import { CREATION_MODES, composerPlaceholder, type CreationModeInfo } from "@/constants/creation";
import { addReferenceFiles, useComposerRefs } from "@/hooks/use-composer-refs";
import { useConversationSubmit } from "@/hooks/use-conversation-submit";
import { useRemoteModels } from "@/hooks/use-models";
import { TAP } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { useBillingStore } from "@/store/billing";
import { useComposerStore } from "@/store/composer";
import { useCreditsStore } from "@/store/credits";
import { restoreComposerAuthDraft } from "@/utils/auth/composer-draft";
import { evaluateSend } from "@/utils/conversation/submission";
import { selectModelByKey } from "@/utils/models/selection";

/** 输入框最多长到多高（px），再长就在框里滚动 */
const MAX_HEIGHT = 240;

/** 外部填充输入框后，描边闪一下的时长（毫秒） */
const FLASH_MS = 600;

/** 底栏里带描边的小按钮（更多参数、引用资产）：和参数胶囊同高同圆角 */
const BAR_BUTTON =
  "border-border bg-card text-foreground hover:bg-muted focus-visible:ring-ring/50 inline-flex h-[42px] items-center gap-1.5 rounded-xl border px-3.5 text-[15px] outline-none focus-visible:ring-3 disabled:opacity-60";

/** 创作模式现在只有图片和视频：音频不再是主模式，音频参考作为槽位出现在视频里 */
const MODE_TABS = CREATION_MODES.filter(
  (item): item is CreationModeInfo & { id: "image" | "video" } => item.id !== "audio",
);

/** 模式切换只显示短名，完整名字留给读屏 */
const MODE_SHORT = { image: "图片", video: "视频" } as const;

/**
 * 把某张参考图挪到图片队列的第 position 位（按图片计数，其它种类不动）：网关按 images[0] 当首帧、
 * 首尾帧时 images[1] 当尾帧，而 store 只有追加没有重排接口，这里用 zustand 的 setState 直接改顺序（只动顺序，不动内容）。
 * @param id 要挪动的参考图
 * @param position 在图片队列里的目标下标
 */
function putImageAt(id: string, position: number) {
  useComposerStore.setState((state) => {
    const images = state.refs.filter((ref) => ref.kind === "image");
    const from = images.findIndex((ref) => ref.id === id);
    if (from < 0 || from === position) return state;
    const [chosen] = images.slice(from, from + 1);
    const rest = images.filter((ref) => ref.id !== id);
    rest.splice(position, 0, chosen);
    // 按原来的整体顺序回填：图片位放新图片队列，其它种类原位不动
    let next = 0;
    return {
      refs: state.refs.map((ref) => (ref.kind === "image" ? rest[next++] : ref)),
    };
  });
}

/** 选中首帧：把这张图挪到图片队列最前（网关按 images[0] 当首帧） */
function putFirstImage(id: string) {
  putImageAt(id, 0);
}

/** 选中尾帧：把这张图挪到图片队列第 2 位（首尾帧时 images[1] 是尾帧；没有首帧时先占住第 1 位之外的下一格） */
function putSecondImage(id: string) {
  putImageAt(id, 1);
}

/**
 * 工作台和对话页共用的输入台（设计稿 docs/design/工作台首页）：自上而下是顶行、提示词框、底栏和「更多参数」。
 * - 顶行：模式分段（图片 / 视频）、模型（必选，不自动）。
 * - 提示词框：输入框，下面一排直接摆出来的素材槽位——参考图（多张）/ 首帧 / 尾帧 / 参考音频 / 参考视频，
 *   不藏进「+」菜单；能不能放由模型能力决定，放不了就置灰并在槽位下写明原因。
 *   首帧只看图生视频：选中后把这张图放到图片队列最前，生成方式切到 i2v。
 * - 底栏：最常用的参数胶囊（比例 / 时长 / 分辨率 / 数量）、「更多参数」（生成方式 + 其余参数）、Key 状态、预估积分、生成。
 * - 参数全部按 capabilities.params 里 open 为真、visible_when 命中的字段渲染，没开放的不出现。
 * 模式、模型、参数、草稿和参考素材都在 useComposerStore 里，两个页面各渲一份也不会丢。
 * 发送一次提交一条生成记录（见 hooks/use-conversation-submit.ts）：
 * 余额不足、参考素材没传完、提示词不合法时禁用并写明原因。
 * 引用资产（@）要等素材列表接口，先禁用；Agent 只在画布里，这里没有。
 * @param placement page 是工作台里的大输入台；dock 是对话页贴在底部的那一份，输入框矮一点
 * @param docked 输入台是否停靠在视口底部（工作台）：菜单一律向上弹，免得被视口裁掉
 * @param stay 提交后留在当前页看作品墙上的进度（工作台）；对话页提交后本来就在对话里，不需要
 * @param target 记录提交到哪里：首页是 new（新建一段对话），对话页是当前对话
 */
export function Composer({
  placement = "page",
  docked = false,
  stay = false,
  target = "new",
}: {
  placement?: "page" | "dock";
  docked?: boolean;
  stay?: boolean;
  target?: SubmitTarget;
}) {
  const mode = useComposerStore((state) => state.mode);
  const text = useComposerStore((state) => state.text);
  const refs = useComposerStore((state) => state.refs);
  const sending = useComposerStore((state) => state.sending);
  const fillSeq = useComposerStore((state) => state.fillSeq);
  const modelKey = useComposerStore((state) => state.modelByMode[state.mode]);
  const paramsByModel = useComposerStore((state) => state.paramsByModel);
  const setMode = useComposerStore((state) => state.setMode);
  const setModel = useComposerStore((state) => state.setModel);
  const setParam = useComposerStore((state) => state.setParam);
  const setText = useComposerStore((state) => state.setText);
  const available = useCreditsStore((state) => state.credits?.available ?? null);
  const refreshCredits = useCreditsStore((state) => state.refresh);
  const hualongBillingEnabled = useBillingStore((state) => state.hualongBillingEnabled);

  const { models, status, reload } = useRemoteModels(mode);
  /** 只有没记过模型时才取清单第一个；记住的模型失效时保持为空并提示 */
  const model = selectModelByKey(models, modelKey, (item) => item.key);
  const modelUnavailable = status === "ready" && !!modelKey && !model;
  const params = useMemo(
    () => (model ? (paramsByModel[model.key] ?? {}) : {}),
    [model, paramsByModel],
  );
  const plan = useMemo(() => composerParamPlan(model, params, refs), [model, params, refs]);
  const refTools = useComposerRefs(model);
  const { submit } = useConversationSubmit(target, { navigate: !stay });

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [flash, setFlash] = useState(false);
  /** 「更多参数」默认收起：底栏只留最常用的几项 */
  const [moreOpen, setMoreOpen] = useState(false);
  const moreId = useId();
  /** 挂载时已有的填充次数：之前的填充不该让新挂上的输入卡片再聚焦、闪一次 */
  const seenFill = useRef(fillSeq);
  /** 现在只有图片和视频两种模式，Audio 是以前记住的：回到图片 */
  const usage = mode === "video" ? "video" : "image";

  /** 华龙 Key 授权是整页跳转，回来后恢复跳转前的提示词和已上传素材 */
  useEffect(() => {
    restoreComposerAuthDraft();
  }, []);

  useEffect(() => {
    if (mode !== "image" && mode !== "video") setMode("image");
  }, [mode, setMode]);

  const state = useMemo(
    () =>
      evaluateSend({
        model,
        text,
        params,
        refs,
        available,
        sending,
        ignoreBalance: hualongBillingEnabled,
      }),
    [model, text, params, refs, available, sending, hualongBillingEnabled],
  );
  const showCredits = !hualongBillingEnabled && model && state.creditsTotal > 0;

  /** 余额没拿到时拉一次：发送前要知道够不够 */
  useEffect(() => {
    if (!hualongBillingEnabled && available === null) void refreshCredits();
  }, [available, hualongBillingEnabled, refreshCredits]);

  /** 输入框随内容长高，到 MAX_HEIGHT 为止 */
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
  }, [text]);

  /** 被外部填充：聚焦、光标放到末尾、描边闪一下 */
  useEffect(() => {
    if (fillSeq === seenFill.current) return;
    seenFill.current = fillSeq;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    setFlash(true);
    const timer = window.setTimeout(() => setFlash(false), FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [fillSeq]);

  const handleParamChange = useCallback(
    (name: string, value: unknown) => {
      if (!model) return;
      setParam(model.key, name, value);
    },
    [model, setParam],
  );

  /** 上传一张图并返回新加进输入卡片的那张；被校验拦下（种类、数量、大小）时返回 undefined，原因已由请求层提示 */
  const addFrameImage = (current: NonNullable<typeof model>, file: File, what: string) => {
    if (!file.type.startsWith("image/")) {
      toast.error(`${what}只收图片`);
      return undefined;
    }
    const before = new Set(useComposerStore.getState().refs.map((ref) => ref.id));
    addReferenceFiles(current, [file]);
    return useComposerStore
      .getState()
      .refs.find((ref) => !before.has(ref.id) && ref.kind === "image");
  };

  /**
   * 选中首帧：先按参考图那套规则校验并上传（会按种类自动切生成方式），
   * 再把这张图挪到图片队列最前（网关按 images[0] 当首帧），最后把生成方式切到图生视频。
   * @param file 选中的图片
   */
  const handleFirstFrame = useCallback(
    (file: File) => {
      if (!model) return;
      const added = addFrameImage(model, file, "首帧");
      if (!added) return;
      putFirstImage(added.id);
      if (model.capabilities.ops?.includes("i2v")) setParam(model.key, "op", "i2v");
    },
    [model, setParam],
  );

  /**
   * 选中尾帧：上传后把这张图放到图片队列第 2 位（第 1 位仍是首帧），生成方式切到首尾帧；
   * 只有一张图时提交前会提示还缺首帧，不会悄悄当成图生视频。
   * @param file 选中的图片
   */
  const handleLastFrame = useCallback(
    (file: File) => {
      if (!model) return;
      const added = addFrameImage(model, file, "尾帧");
      if (!added) return;
      putSecondImage(added.id);
      if (model.capabilities.ops?.includes("flf")) setParam(model.key, "op", "flf");
    },
    [model, setParam],
  );

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!state.canSend || !model) return;
    void submit({ kind: mode, modelId: model.key, prompt: text.trim(), send: state });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };

  /** 粘贴里有图片就当参考图，文字照常粘贴 */
  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (files.length === 0) return;
    event.preventDefault();
    refTools.addFiles(files);
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    event.preventDefault();
    refTools.addFiles(files);
  };

  const menuSide = docked || placement === "dock" ? "top" : "bottom";

  return (
    <form
      data-slot="composer"
      data-placement={placement}
      data-docked={docked || undefined}
      autoComplete="off"
      onSubmit={handleSubmit}
      onDragOver={(event) => event.dataTransfer.types.includes("Files") && event.preventDefault()}
      onDrop={handleDrop}
      className={cn(
        "group/composer bg-card border-border relative grid gap-3 rounded-[18px] border p-4 shadow-[0_1px_2px_oklch(0_0_0/0.04),0_18px_48px_-20px_oklch(0_0_0/0.28)] transition-[border-color,box-shadow] duration-180",
        placement === "dock" && "gap-2.5 rounded-2xl p-3",
        flash && "ring-primary/25 ring-4",
      )}
    >
      {/* 顶行：模式与模型决定「能生成什么」；参数、素材、Key 决定「怎么生成」，留在下面 */}
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          variant="soft"
          options={MODE_TABS.map((item) => ({
            value: item.id,
            label: (
              <span title={item.desc} className="inline-flex items-center gap-1.5">
                <item.icon aria-hidden />
                {MODE_SHORT[item.id]}
              </span>
            ),
            ariaLabel: item.label,
          }))}
          value={usage}
          onChange={setMode}
          label="创作模式"
        />

        <span aria-hidden className="bg-border h-5 w-px shrink-0 max-sm:hidden" />

        <ModelMenu
          models={models}
          status={status}
          value={model}
          unavailableLabel={modelUnavailable ? "原模型已不可用" : undefined}
          onChange={(key) => setModel(mode, key)}
          side={menuSide}
          onOpen={() => void reload()}
        />
      </div>

      {/* 提示词框：输入框 + 直接摆出来的素材槽位；聚焦时描边换主色 */}
      <div className="border-border focus-within:border-primary/40 focus-within:ring-primary/10 relative min-w-0 rounded-xl border transition-[border-color,box-shadow] duration-150 focus-within:ring-3">
        <textarea
          ref={textareaRef}
          value={text}
          rows={placement === "dock" ? 2 : 3}
          maxLength={model?.capabilities.prompt.max_length || 4000}
          readOnly={sending}
          aria-label="输入想法、剧本或上传参考"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          className={cn(
            "block w-full resize-none bg-transparent px-3.5 pt-3.5 pb-1 text-base leading-[1.5] outline-none",
            placement === "dock" ? "min-h-14" : "min-h-[108px]",
          )}
        />
        {text.length === 0 && (
          <div
            aria-hidden
            className="text-muted-foreground pointer-events-none absolute inset-x-0 top-0 px-3.5 pt-3.5 text-base leading-[1.5]"
          >
            {composerPlaceholder(mode)}
          </div>
        )}

        <ComposerRefs
          mode={usage}
          refs={refs}
          caps={model?.capabilities}
          status={status}
          op={plan.op}
          onFiles={refTools.addFiles}
          onFirstFrame={handleFirstFrame}
          onLastFrame={handleLastFrame}
          onRetry={refTools.retry}
          onRemove={refTools.remove}
        />
      </div>

      {/* 底栏：常用参数胶囊、更多参数；右边是 Key 状态、预估积分和生成 */}
      <div className="flex flex-wrap items-center gap-2.5">
        <ParamChips
          caps={model?.capabilities}
          chips={plan.chips}
          params={params}
          op={plan.op}
          onChange={handleParamChange}
          side={menuSide}
        />

        {plan.hasMore && (
          <button
            type="button"
            aria-expanded={moreOpen}
            aria-controls={moreId}
            aria-label={moreOpen ? "收起更多参数" : "展开更多参数"}
            onClick={() => setMoreOpen((open) => !open)}
            className={cn(BAR_BUTTON, "text-foreground")}
          >
            <SlidersHorizontal className="text-muted-foreground size-4" aria-hidden />
            <span>更多参数</span>
            <ChevronDown
              className={cn(
                "text-muted-foreground size-3.5 transition-transform duration-150",
                moreOpen && "rotate-180",
              )}
              aria-hidden
            />
          </button>
        )}

        <SoonTip side={menuSide}>
          <button
            type="button"
            disabled
            aria-label="引用资产，即将上线"
            className={cn(BAR_BUTTON, "w-[42px] justify-center px-0")}
          >
            <AtSign className="text-muted-foreground size-4" />
          </button>
        </SoonTip>

        <div className="flex-1" />
        <KeyInline usage={usage} />
        {showCredits && (
          <span
            title={`预估积分，以实际扣费为准${available === null ? "" : `；可用 ${available}`}`}
            className={cn(
              "mr-1 inline-flex items-center gap-1 text-[13px] tabular-nums",
              state.tone === "bad" && state.hint?.startsWith("余额")
                ? "text-destructive font-medium"
                : "text-muted-foreground",
            )}
          >
            <Sparkle className="size-3.5" aria-hidden />
            {state.creditsTotal}
          </span>
        )}
        <motion.button
          type="submit"
          whileTap={TAP}
          disabled={!state.canSend}
          aria-label="生成"
          title={state.hint ?? "生成（Enter，Shift+Enter 换行）"}
          className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:ring-ring/50 disabled:bg-muted disabled:text-muted-foreground inline-flex h-[46px] shrink-0 items-center gap-2 rounded-xl px-5 text-[15px] font-semibold outline-none transition-colors duration-120 focus-visible:ring-3 disabled:opacity-100 max-sm:h-[42px] max-sm:w-full max-sm:justify-center"
        >
          {sending ? (
            <>
              <Loader2 className="size-4 animate-spin" />
              <span>生成中</span>
            </>
          ) : (
            <>
              <span>生成</span>
              <ArrowUp className="size-4.5" strokeWidth={2.2} />
            </>
          )}
        </motion.button>
      </div>

      {moreOpen && plan.hasMore && (
        <div
          id={moreId}
          data-slot="composer-more-params"
          className="border-border bg-muted/30 grid gap-3 rounded-xl border p-3.5"
          /** 参数控件里的 Enter 不该把整张卡片提交出去（提示词框有自己的 Enter 处理） */
          onKeyDown={(event) => {
            if (event.key === "Enter" && !(event.target instanceof HTMLTextAreaElement))
              event.preventDefault();
          }}
        >
          <MoreParams
            caps={model?.capabilities}
            plan={plan}
            params={params}
            hasRefs={refs.length > 0}
            onChange={handleParamChange}
          />
        </div>
      )}

      <p
        role="status"
        aria-live="polite"
        className={cn(
          "min-h-4 px-1 text-xs",
          state.hint
            ? state.tone === "bad"
              ? "text-destructive"
              : "text-amber-600 dark:text-amber-400"
            : "sr-only",
        )}
      >
        {state.hint ?? ""}
      </p>
    </form>
  );
}
