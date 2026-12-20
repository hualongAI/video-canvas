import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  Info,
  KeyRound,
  LoaderCircle,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { toast } from "sonner";

import type { HualongCredential } from "@/api/credentials/type";
import { bindHualong } from "@/api/me";
import { Button } from "@/components/ui/button";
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
import { DialogSession } from "@/components/dialog-session";
import { useRemoteModels } from "@/hooks/use-models";
import { DURATION, EASE_OUT } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { saveComposerAuthDraft } from "@/utils/auth/composer-draft";
import { saveCurrentHualongReturnPath } from "@/utils/auth/hualong-return-path";
import { useBillingStore } from "@/store/billing";
import { credentialSupportsUsage, useHualongCredentialsStore } from "@/store/credentials";
import {
  KEY_USAGE_LABELS,
  type KeyUsage,
  useCurrentKeyUsage,
  useKeyDrawerStore,
} from "@/store/key-drawer";
import { modelKindForUsage, useModelsStore } from "@/store/models";

/** 默认只露出三个候选，其余通过搜索查看 */
const VISIBLE_CANDIDATES = 3;

/** 抽屉滑入滑出：进入用 240ms，退出约为它的七成 */
const PANEL_MOTION = {
  hidden: { x: "100%", opacity: 0.4, transition: { duration: DURATION.slowExit, ease: EASE_OUT } },
  visible: { x: 0, opacity: 1, transition: { duration: DURATION.slow, ease: EASE_OUT } },
};

/**
 * 「{用途} Key」右侧抽屉：只处理当前创作用途，先暂存选择，点击继续才写入默认值。
 * 由首页外壳挂载一次；自己读 store 判断开关，不接 props。
 * 遮罩点击和 Esc 都能关，窄屏铺满整屏（宽屏 480px）。
 */
export function KeyDrawer() {
  const open = useKeyDrawerStore((state) => state.open);
  const closeDrawer = useKeyDrawerStore((state) => state.closeDrawer);
  const enabled = useBillingStore((state) => state.hualongBillingEnabled);
  const panelRef = useRef<HTMLDivElement>(null);

  /** 打开时锁滚动、接 Esc、把焦点移进面板；关闭后原样还回去 */
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeDrawer();
    };
    document.addEventListener("keydown", onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const timer = window.setTimeout(() => panelRef.current?.focus(), 0);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      window.clearTimeout(timer);
    };
  }, [closeDrawer, open]);

  if (!enabled || typeof document === "undefined") return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key="key-drawer-backdrop"
          aria-hidden
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: DURATION.base, ease: EASE_OUT }}
          onClick={closeDrawer}
          className="bg-foreground/25 fixed inset-0 z-50 backdrop-blur-[2px]"
        />
      )}
      {open && (
        <motion.div
          key="key-drawer-panel"
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="key-drawer-title"
          tabIndex={-1}
          variants={PANEL_MOTION}
          initial="hidden"
          animate="visible"
          exit="hidden"
          data-slot="key-drawer"
          className="home-theme-portal bg-card border-border fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l shadow-2xl outline-none sm:w-[480px]"
        >
          <KeyDrawerBody onClose={closeDrawer} />
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/**
 * 抽屉内容：读取凭据、暂存候选、应用默认 Key、移除引用和发起主站授权。
 * @param props.onClose 关闭抽屉
 */
function KeyDrawerBody({ onClose }: { onClose: () => void }) {
  const view = useHualongCredentialsStore((state) => state.view);
  const status = useHualongCredentialsStore((state) => state.status);
  const fetchCredentials = useHualongCredentialsStore((state) => state.fetch);
  const storeSetDefault = useHualongCredentialsStore((state) => state.setDefault);
  const storeRemove = useHualongCredentialsStore((state) => state.remove);
  const invalidCredentials = useModelsStore((state) => state.invalidCredentials);
  const checkCredentialValidity = useModelsStore((state) => state.checkCredentialValidity);
  const reloadUsage = useModelsStore((state) => state.reloadUsage);
  const focused = useKeyDrawerStore((state) => state.usage);
  const currentUsage = useCurrentKeyUsage();
  const usage = focused ?? currentUsage;
  const label = KEY_USAGE_LABELS[usage];
  const [search, setSearch] = useState<{ usage: KeyUsage; value: string } | null>(null);
  const [selection, setSelection] = useState<{ usage: KeyUsage; id: string } | null>(null);
  const [pending, setPending] = useState<{ usage: KeyUsage; credentialId: string } | null>(null);
  const [binding, setBinding] = useState(false);
  const [confirmCreate, setConfirmCreate] = useState<KeyUsage | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const query = search?.usage === usage ? search.value : "";
  const setQuery = (value: string) => setSearch({ usage, value });

  /** 打开时拉一次最新列表；store 自己会去重，重复打开不会打架 */
  useEffect(() => {
    void fetchCredentials();
  }, [fetchCredentials]);

  /** 默认 Key 交给 models store 校验一次，失效的会在这里和顶栏一起标红 */
  useEffect(() => {
    if (!view) return;
    const credentialId = view.defaults[usage];
    const credential = view.credentials.find((candidate) => candidate.id === credentialId);
    if (credential) void checkCredentialValidity(usage, credential.id);
  }, [checkCredentialValidity, usage, view]);

  const credentials = view?.credentials ?? [];
  const candidates = credentials.filter((candidate) => credentialSupportsUsage(candidate, usage));
  const normalizedQuery = query.trim().toLowerCase();
  const matches = candidates.filter((candidate) => {
    if (!normalizedQuery) return true;
    return `${candidate.name} ${candidate.maskedKey} ${candidate.groupNames.join(" ")}`
      .toLowerCase()
      .includes(normalizedQuery);
  });
  const visibleCandidates = normalizedQuery ? matches : matches.slice(0, VISIBLE_CANDIDATES);
  const selectedId =
    selection?.usage === usage && candidates.some((candidate) => candidate.id === selection.id)
      ? selection.id
      : view?.defaults[usage] &&
          candidates.some((candidate) => candidate.id === view.defaults[usage])
        ? view.defaults[usage]
        : (candidates[0]?.id ?? "");
  const selected = candidates.find((candidate) => candidate.id === selectedId) ?? null;
  const selectedInvalid = selected ? Boolean(invalidCredentials[selected.id]) : false;
  const selectedIsCurrent = Boolean(selected && view?.defaults[usage] === selected.id);
  const loading = !view && (status === "idle" || status === "loading");
  const failed = !view && status === "error";
  const busy = pending !== null || binding;
  const createOpen = confirmCreate === usage;

  /** 应用暂存选择：先校验，再持久化并刷新模型，最后回到创作 */
  const applySelected = async () => {
    if (!selected || selectedInvalid || busy) return;
    setPending({ usage, credentialId: selected.id });
    try {
      const valid = await checkCredentialValidity(usage, selected.id, {
        silent: false,
        force: true,
      });
      if (!valid) return;
      const saved = await storeSetDefault(usage, selected.id);
      if (saved) {
        await reloadUsage(usage);
        onClose();
      }
    } catch {
      /** 全局请求层已经提示，这里只负责恢复按钮 */
    } finally {
      setPending(null);
    }
  };

  /** 自动创建前先保存当前页面与输入卡片，授权回来后继续原来的创作 */
  const authorize = async () => {
    if (binding) return;
    if (!saveComposerAuthDraft()) {
      toast.warning("请等待参考素材上传完成，或移除上传失败的素材后再设置 Key");
      return;
    }
    saveCurrentHualongReturnPath();
    setBinding(true);
    try {
      const { authorize_url: url } = await bindHualong(usage);
      window.location.assign(url);
    } catch {
      /** 全局请求层已经提示，这里只负责恢复按钮 */
    } finally {
      setBinding(false);
    }
  };

  /** 从画布移除一条引用；不会撤销主站 Key */
  const remove = async (credential: HualongCredential) => {
    if (removingId) return;
    const affected = (["image", "video", "text"] as KeyUsage[]).filter(
      (item) => view?.defaults[item] === credential.id,
    );
    setRemovingId(credential.id);
    try {
      const deleted = await storeRemove(credential.id);
      if (deleted) await Promise.all(affected.map((item) => reloadUsage(item)));
    } catch {
      /** 全局请求层已经提示，这里保留这一行让用户重试 */
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <>
      <header className="border-border flex items-start gap-3 border-b px-5 py-4">
        <span className="bg-muted text-foreground grid size-9 shrink-0 place-items-center rounded-xl">
          <KeyRound className="size-4.5" strokeWidth={1.7} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id="key-drawer-title" className="text-sm font-semibold">
            {label} Key
          </h2>
          <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
            费用始终从华龙余额扣除。Key 只决定请求走哪个分组、用哪套模型。
          </p>
        </div>
        <Button variant="ghost" size="icon-sm" aria-label="关闭" title="关闭" onClick={onClose}>
          <X strokeWidth={1.7} />
        </Button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
        {loading ? (
          <DrawerLoading />
        ) : failed ? (
          <DrawerError onRetry={() => void fetchCredentials(true)} />
        ) : (
          <>
            {status === "error" && (
              <div className="bg-destructive/10 text-destructive mb-3 flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs">
                <TriangleAlert className="size-3.5 shrink-0" strokeWidth={1.7} />
                <span className="min-w-0 flex-1">刚才没取到最新的 Key，列表可能不是最新的。</span>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => void fetchCredentials(true)}
                  className="text-destructive hover:text-destructive"
                >
                  重试
                </Button>
              </div>
            )}

            <section aria-label="当前推荐">
              <h3 className="text-muted-foreground text-sm font-medium">当前推荐</h3>
              <div className="mt-3">
                {selected ? (
                  <RecommendationCard
                    credential={selected}
                    current={selectedIsCurrent}
                    invalid={selectedInvalid}
                  />
                ) : (
                  <EmptyRecommendation label={label} />
                )}
              </div>
              {selected && <ModelAvailability usage={usage} active={selectedIsCurrent} />}
            </section>

            <section className="mt-6" aria-label="可用 Key">
              <div className="flex items-center gap-2">
                <h3 className="text-muted-foreground text-sm font-medium">可用 Key</h3>
                {normalizedQuery && (
                  <Button
                    size="xs"
                    variant="ghost"
                    className="text-muted-foreground ml-auto"
                    onClick={() => setQuery("")}
                  >
                    清除搜索
                    <X strokeWidth={1.7} />
                  </Button>
                )}
              </div>

              <label className="bg-chrome-hover border-chrome-border focus-within:ring-ring/50 mt-3 flex h-10 items-center gap-2 rounded-full border px-3 text-sm outline-none focus-within:ring-2">
                <Search className="text-muted-foreground size-4 shrink-0" strokeWidth={1.7} />
                <span className="sr-only">搜索 Key 名称或分组</span>
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索名称或分组"
                  className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="清除搜索"
                    className="text-muted-foreground hover:text-foreground rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setQuery("")}
                  >
                    <X className="size-3.5" strokeWidth={1.7} />
                  </button>
                )}
              </label>

              <div
                role="radiogroup"
                aria-label={`选择${label} Key`}
                className="border-border bg-muted/20 mt-3 overflow-hidden rounded-xl border"
              >
                {visibleCandidates.map((candidate) => (
                  <CandidateRow
                    key={candidate.id}
                    credential={candidate}
                    selected={candidate.id === selectedId}
                    invalid={Boolean(invalidCredentials[candidate.id])}
                    disabled={busy}
                    onSelect={() => setSelection({ usage, id: candidate.id })}
                  />
                ))}
                {visibleCandidates.length === 0 && (
                  <NoKeyResults onReset={() => setQuery("")} searching={Boolean(normalizedQuery)} />
                )}
              </div>

              {!normalizedQuery && candidates.length > VISIBLE_CANDIDATES && (
                <p className="text-muted-foreground mt-2 text-xs">
                  还有 {candidates.length - VISIBLE_CANDIDATES} 个 Key 未展示
                </p>
              )}
            </section>

            <details className="group mt-6">
              <summary className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex cursor-pointer list-none items-center gap-2 rounded-lg text-sm outline-none focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
                <ChevronDown
                  strokeWidth={1.7}
                  className="size-4 transition-transform duration-150 group-open:rotate-180"
                />
                管理已保存的 Key
                <span className="text-xs">{credentials.length}</span>
              </summary>
              <div className="mt-3 grid gap-1.5">
                {credentials.length === 0 ? (
                  <p className="text-muted-foreground text-xs">还没有保存任何 Key。</p>
                ) : (
                  credentials.map((credential) => (
                    <SavedKeyRow
                      key={credential.id}
                      credential={credential}
                      invalid={Boolean(invalidCredentials[credential.id])}
                      removing={removingId === credential.id}
                      disabled={busy}
                      onRemove={() => void remove(credential)}
                    />
                  ))
                )}
              </div>
            </details>
          </>
        )}
      </div>

      <footer className="border-border grid gap-2 border-t px-5 py-4">
        <p className="text-muted-foreground flex items-center gap-1.5 text-xs leading-relaxed">
          <Info className="size-3.5 shrink-0" strokeWidth={1.7} />
          费用从华龙余额扣除，返回后保留提示词和素材。
        </p>
        <Button
          size="lg"
          className="w-full rounded-full"
          disabled={!selected || selectedInvalid || busy}
          onClick={() => void applySelected()}
        >
          {pending && <LoaderCircle className="animate-spin" />}
          使用此 Key 并继续
        </Button>
        <Button
          size="lg"
          variant="outline"
          className="w-full rounded-full"
          disabled={busy}
          onClick={() => setConfirmCreate(usage)}
        >
          <Plus strokeWidth={1.7} />
          自动创建{label}专用 Key
        </Button>
      </footer>

      <AlertDialog
        open={createOpen}
        onOpenChange={(open) => !binding && setConfirmCreate(open ? usage : null)}
      >
        <AlertDialogContent>
          <DialogSession open={createOpen}>
            <AlertDialogHeader>
              <AlertDialogTitle>自动创建{label}专用 Key？</AlertDialogTitle>
              <AlertDialogDescription>
                将跳转华龙授权，完成后返回当前创作。新 Key 仅用于{label}生成，不会更改已有 Key。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={binding}>取消</AlertDialogCancel>
              <AlertDialogAction
                disabled={binding}
                onClick={() => {
                  setConfirmCreate(null);
                  void authorize();
                }}
              >
                {binding && <LoaderCircle className="animate-spin" />}
                确认创建
              </AlertDialogAction>
            </AlertDialogFooter>
          </DialogSession>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** 推荐摘要：当前暂存选择，只有它已经是默认值时才显示“当前绑定” */
function RecommendationCard({
  credential,
  current,
  invalid,
}: {
  /** 当前暂存的 Key */
  credential: HualongCredential;
  /** 是否已经是当前用途的默认 Key */
  current: boolean;
  /** 是否已被主站确认失效 */
  invalid: boolean;
}) {
  return (
    <div className="border-border bg-muted/35 flex min-h-20 items-center gap-3 rounded-xl border p-3.5">
      <span className="bg-credit/10 text-credit grid size-10 shrink-0 place-items-center rounded-full">
        <KeyRound className="size-4.5" strokeWidth={1.7} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">{credential.name}</span>
          {current && (
            <span className="bg-credit/10 text-credit shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium">
              当前绑定
            </span>
          )}
          {invalid && <span className="text-destructive shrink-0 text-xs">已失效</span>}
        </div>
        <p className="text-muted-foreground mt-1 flex min-w-0 items-center gap-2 text-xs">
          <span className="shrink-0 font-mono">{credential.maskedKey}</span>
          <span aria-hidden className="bg-border h-3 w-px shrink-0" />
          <span className="truncate">{credential.groupNames.join("、") || "未分组"}</span>
        </p>
      </div>
    </div>
  );
}

/** 没有候选时的推荐区，只保留状态和创建入口 */
function EmptyRecommendation({ label }: { label: string }) {
  return (
    <div className="border-border bg-muted/25 grid min-h-20 place-items-center gap-1 rounded-xl border p-4 text-center">
      <KeyRound className="text-muted-foreground size-5" strokeWidth={1.7} />
      <p className="text-sm font-medium">未设置{label} Key</p>
    </div>
  );
}

/** 候选行：点击只暂存，真正写入默认值由底部按钮完成 */
function CandidateRow({
  credential,
  selected,
  invalid,
  disabled,
  onSelect,
}: {
  credential: HualongCredential;
  selected: boolean;
  invalid: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      data-slot="key-candidate"
      disabled={disabled || invalid}
      onClick={onSelect}
      className={cn(
        "focus-visible:ring-ring/50 flex min-h-16 w-full min-w-0 items-center gap-3 border-b border-white/5 px-3.5 py-3 text-left outline-none transition-colors last:border-b-0 focus-visible:ring-2",
        selected ? "bg-primary/10" : "hover:bg-muted/60",
        (disabled || invalid) && "cursor-not-allowed opacity-60",
      )}
    >
      <span className="bg-credit/10 text-credit grid size-9 shrink-0 place-items-center rounded-full">
        <KeyRound className="size-4" strokeWidth={1.7} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{credential.name}</span>
        <span className="text-muted-foreground mt-1 flex min-w-0 items-center gap-2 text-xs">
          <span className="shrink-0 font-mono">{credential.maskedKey}</span>
          <span className="truncate">{credential.groupNames.join("、") || "未分组"}</span>
        </span>
      </span>
      {invalid ? (
        <span className="text-destructive shrink-0 text-xs font-medium">已失效</span>
      ) : (
        <span
          className={cn(
            "grid size-5 shrink-0 place-items-center rounded-full ring-1",
            selected ? "bg-primary text-primary-foreground ring-primary" : "ring-border",
          )}
        >
          {selected && <Check className="size-3.5" strokeWidth={2} />}
        </span>
      )}
    </button>
  );
}

/** 搜索无结果 */
function NoKeyResults({ onReset, searching }: { onReset: () => void; searching: boolean }) {
  return (
    <div className="grid justify-items-center gap-1 px-5 py-8 text-center">
      <KeyRound className="text-muted-foreground size-6" strokeWidth={1.7} />
      <p className="text-sm font-medium">{searching ? "没有匹配的 Key" : "暂无可用 Key"}</p>
      {searching && (
        <button
          type="button"
          onClick={onReset}
          className="text-primary mt-1 rounded text-xs outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          查看全部可用 Key
        </button>
      )}
    </div>
  );
}

/**
 * 当前默认 Key 能看到多少模型：读取中、失败可重试、一个都没有。
 * 暂存了其他候选时，模型数要等应用后才准确。
 */
function ModelAvailability({ usage, active }: { usage: KeyUsage; active: boolean }) {
  const { status, models, reload } = useRemoteModels(modelKindForUsage(usage));
  const busy = status === "idle" || status === "loading";
  return (
    <p className="text-muted-foreground mt-2 flex flex-wrap items-center gap-1.5 text-xs">
      {!active ? (
        <span>应用后显示该 Key 的可用模型</span>
      ) : busy ? (
        <>
          <LoaderCircle className="size-3.5 animate-spin" />
          正在读取可用模型…
        </>
      ) : status === "error" ? (
        <>
          <span className="text-destructive">模型清单读取失败</span>
          <button
            type="button"
            onClick={() => void reload()}
            className="text-primary focus-visible:ring-ring/50 rounded outline-none hover:underline focus-visible:ring-2"
          >
            重试
          </button>
        </>
      ) : models.length === 0 ? (
        <span>该 Key 的分组暂无可用模型</span>
      ) : (
        <span>可用模型 {models.length} 个</span>
      )}
    </p>
  );
}

/** 已保存的一行：名称、掩码、分组和用途；移除是行内二次确认 */
function SavedKeyRow({
  credential,
  invalid,
  removing,
  disabled,
  onRemove,
}: {
  credential: HualongCredential;
  invalid: boolean;
  removing: boolean;
  disabled: boolean;
  onRemove: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const groups = credential.groupNames.join("、") || "未分组";
  const usages = credential.usages.map((usage) => KEY_USAGE_LABELS[usage]).join("、") || "无用途";

  return (
    <div className="border-border bg-card flex min-w-0 items-center gap-2 rounded-xl border px-3 py-2">
      <span className="bg-muted text-muted-foreground grid size-7 shrink-0 place-items-center rounded-lg">
        <KeyRound className="size-3.5" strokeWidth={1.7} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">{credential.name}</span>
          <span className="text-muted-foreground shrink-0 font-mono text-xs">
            {credential.maskedKey}
          </span>
          {invalid && <span className="text-destructive shrink-0 text-xs font-medium">已失效</span>}
        </div>
        <p className="text-muted-foreground mt-0.5 truncate text-xs">
          {groups} · {usages}
        </p>
      </div>
      {confirming ? (
        <div className="flex shrink-0 items-center gap-1">
          <span className="text-destructive text-xs">移出画布？</span>
          <Button
            size="xs"
            variant="ghost"
            disabled={removing}
            onClick={() => setConfirming(false)}
          >
            取消
          </Button>
          <Button
            size="xs"
            variant="destructive"
            disabled={removing}
            onClick={() => {
              onRemove();
              setConfirming(false);
            }}
          >
            {removing && <LoaderCircle className="animate-spin" />}
            移除
          </Button>
        </div>
      ) : (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`从画布移除 ${credential.name}`}
          title="从画布移除（不会撤销主站 Key）"
          disabled={disabled}
          onClick={() => setConfirming(true)}
          className="shrink-0"
        >
          <Trash2 strokeWidth={1.7} />
        </Button>
      )}
    </div>
  );
}

/** 推荐区和候选列表的骨架 */
function DrawerLoading() {
  return (
    <div className="grid gap-3" aria-busy>
      <div className="border-border bg-muted/40 h-20 animate-pulse rounded-xl border" />
      <div className="border-border bg-muted/40 h-40 animate-pulse rounded-xl border" />
      <div className="border-border bg-muted/40 h-24 animate-pulse rounded-xl border" />
    </div>
  );
}

/** 读取失败时的整块提示；重试走凭据 store 的强制刷新 */
function DrawerError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="border-border bg-card grid gap-2 rounded-xl border p-4">
      <span className="text-destructive flex items-center gap-1.5 text-sm font-medium">
        <TriangleAlert className="size-4" strokeWidth={1.7} />
        Key 列表读取失败
      </span>
      <p className="text-muted-foreground text-xs">检查网络后重试；已生效的 Key 不受影响。</p>
      <Button size="sm" variant="outline" className="justify-self-start" onClick={onRetry}>
        <RotateCcw strokeWidth={1.7} />
        重试
      </Button>
    </div>
  );
}
