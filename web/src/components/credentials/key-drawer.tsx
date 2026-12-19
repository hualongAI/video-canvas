import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Image as ImageIcon,
  KeyRound,
  LoaderCircle,
  Plus,
  RotateCcw,
  Trash2,
  TriangleAlert,
  Type,
  Video,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";

import type { HualongCredential } from "@/api/credentials/type";
import { bindHualong } from "@/api/me";
import { Button } from "@/components/ui/button";
import { useRemoteModels } from "@/hooks/use-models";
import { DURATION, EASE_OUT } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { useBillingStore } from "@/store/billing";
import { credentialSupportsUsage, useHualongCredentialsStore } from "@/store/credentials";
import { KEY_USAGE_LABELS, type KeyUsage, useKeyDrawerStore } from "@/store/key-drawer";
import { modelKindForUsage, useModelsStore } from "@/store/models";

/** 抽屉里三张用途卡：标题固定叫「图片 Key / 视频 Key / 文字 Key」 */
const USAGES: {
  usage: KeyUsage;
  title: string;
  hint: string;
  icon: typeof ImageIcon;
}[] = [
  { usage: "image", title: "图片 Key", hint: "生成、编辑与参考图任务", icon: ImageIcon },
  { usage: "video", title: "视频 Key", hint: "文生视频与图生视频", icon: Video },
  { usage: "text", title: "文字 Key", hint: "对话、提示词、剧本与 Agent", icon: Type },
];

/** 抽屉滑入滑出：进入用 240ms，退出约为它的七成 */
const PANEL_MOTION = {
  hidden: { x: "100%", opacity: 0.4, transition: { duration: DURATION.slowExit, ease: EASE_OUT } },
  visible: { x: 0, opacity: 1, transition: { duration: DURATION.slow, ease: EASE_OUT } },
};

/**
 * 「Key 与模型」右侧抽屉：三张用途卡（点行展开候选、选中即切换默认 Key）、已保存的 Key 列表，
 * 底部是新建 Key 的出口。费用口径写在标题下面，用户不必猜 Key 和余额的关系。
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
 * 抽屉内容：读凭据集合、切换默认 Key、移除引用、发起主站授权，全部复用凭据 store 与 api，
 * 不另写一套请求。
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
  const siteUrl = useBillingStore((state) => state.hualongSiteUrl);
  const focused = useKeyDrawerStore((state) => state.usage);
  const [expanded, setExpanded] = useState<KeyUsage | null>(focused);
  const [pending, setPending] = useState<{ usage: KeyUsage; credentialId: string } | null>(null);
  const [bindingUsage, setBindingUsage] = useState<KeyUsage | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  /** 打开时拉一次最新列表；store 自己会去重，重复打开不会打架 */
  useEffect(() => {
    void fetchCredentials();
  }, [fetchCredentials]);

  /**
   * 从哪个入口打开就展开哪张卡：抽屉关着时整块会卸载，下次打开 `useState` 会拿到当时的 focused，
   * 所以这里不再用 effect 同步一次（那只会在打开瞬间多渲染一轮）。
   */

  /** 默认 Key 交给 models store 校验一次，失效的会在这里和顶栏一起标红 */
  useEffect(() => {
    if (!view) return;
    for (const item of USAGES) {
      const credentialId = view.defaults[item.usage];
      const credential = credentialId
        ? view.credentials.find((candidate) => candidate.id === credentialId)
        : null;
      if (credential) void checkCredentialValidity(item.usage, credential.id);
    }
  }, [checkCredentialValidity, view]);

  const credentials = view?.credentials ?? [];
  const loading = !view && (status === "idle" || status === "loading");
  const failed = !view && status === "error";
  const actionUsage = expanded ?? focused ?? "image";
  const busyUsage = pending?.usage ?? null;
  const currentOf = (usage: KeyUsage) => {
    const credentialId = view?.defaults[usage];
    if (!credentialId) return null;
    return view?.credentials.find((candidate) => candidate.id === credentialId) ?? null;
  };

  /**
   * 切换某用途的默认 Key：先让主站确认这把 Key 还有效，再写默认值并刷新该用途的模型清单。
   * @param usage 用途
   * @param credentialId 目标凭据
   */
  const applyDefault = async (usage: KeyUsage, credentialId: string) => {
    if (busyUsage || bindingUsage) return;
    setPending({ usage, credentialId });
    try {
      const valid = await checkCredentialValidity(usage, credentialId, {
        silent: false,
        force: true,
      });
      if (!valid) return;
      const saved = await storeSetDefault(usage, credentialId);
      if (saved) await reloadUsage(usage);
    } catch {
      /** 全局请求层已经提示，这里只负责恢复按钮 */
    } finally {
      setPending(null);
    }
  };

  /**
   * 新建一把 Key：现有通道是先拿主站授权地址，授权完成后主站那边建 Key（没有一步到位的接口）。
   * @param usage 这把 Key 将用于的用途
   */
  const authorize = async (usage: KeyUsage) => {
    if (bindingUsage) return;
    setBindingUsage(usage);
    try {
      const { authorize_url: url } = await bindHualong(usage);
      window.location.assign(url);
    } catch {
      /** 全局请求层已经提示，这里只负责恢复按钮 */
    } finally {
      setBindingUsage(null);
    }
  };

  /**
   * 从画布移除一条引用（不会撤销主站 Key）；先失效受影响用途的模型清单再刷新一次。
   * @param credential 要移除的凭据
   */
  const remove = async (credential: HualongCredential) => {
    if (removingId) return;
    const affected = USAGES.map((item) => item.usage).filter(
      (usage) => view?.defaults[usage] === credential.id,
    );
    setRemovingId(credential.id);
    try {
      const deleted = await storeRemove(credential.id);
      if (deleted) await Promise.all(affected.map((usage) => reloadUsage(usage)));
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
            Key 与模型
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

            <div className="grid gap-3">
              {USAGES.map((item) => (
                <UsageKeyCard
                  key={item.usage}
                  usage={item}
                  credential={currentOf(item.usage)}
                  candidates={credentials.filter((candidate) =>
                    credentialSupportsUsage(candidate, item.usage),
                  )}
                  invalidCredentials={invalidCredentials}
                  expanded={expanded === item.usage}
                  busy={busyUsage === item.usage}
                  busyCredentialId={pending?.usage === item.usage ? pending.credentialId : null}
                  binding={bindingUsage === item.usage}
                  disabled={pending !== null || bindingUsage !== null}
                  onToggle={() =>
                    setExpanded((current) => (current === item.usage ? null : item.usage))
                  }
                  onSelect={(credentialId) => void applyDefault(item.usage, credentialId)}
                  onAuthorize={() => void authorize(item.usage)}
                />
              ))}
            </div>

            <section className="mt-6">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-medium">已保存的 Key</h3>
                <span className="text-muted-foreground text-xs">{credentials.length}</span>
              </div>
              {credentials.length === 0 ? (
                <p className="text-muted-foreground mt-2 text-xs">
                  还没有保存任何 Key。上面任意一张卡里点「自动创建」开始。
                </p>
              ) : (
                <div className="mt-2 grid gap-1.5">
                  {credentials.map((credential) => (
                    <SavedKeyRow
                      key={credential.id}
                      credential={credential}
                      invalid={Boolean(invalidCredentials[credential.id])}
                      removing={removingId === credential.id}
                      disabled={pending !== null || bindingUsage !== null}
                      onRemove={() => void remove(credential)}
                    />
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>

      <footer className="border-border flex flex-wrap items-center gap-2 border-t px-5 py-3">
        <Button
          size="sm"
          disabled={bindingUsage !== null}
          onClick={() => void authorize(actionUsage)}
        >
          {bindingUsage ? <LoaderCircle className="animate-spin" /> : <Plus strokeWidth={1.7} />}
          自动创建{KEY_USAGE_LABELS[actionUsage]} Key
        </Button>
        {siteUrl && (
          <Button
            size="sm"
            variant="outline"
            nativeButton={false}
            render={<a href={siteUrl} target="_blank" rel="noreferrer noopener" />}
          >
            去主站授权
            <ArrowUpRight strokeWidth={1.7} />
          </Button>
        )}
        <span className="text-muted-foreground ml-auto text-xs">在主站建好 Key 就能在这里换</span>
      </footer>
    </>
  );
}

/** 三张卡的骨架：跟卡片同样高度，列表回来时不跳 */
function DrawerLoading() {
  return (
    <div className="grid gap-3" aria-busy>
      {USAGES.map((item) => (
        <div
          key={item.usage}
          className="border-border bg-muted/40 h-[86px] animate-pulse rounded-xl border"
        />
      ))}
    </div>
  );
}

/**
 * 读取失败时的整块提示；重试走凭据 store 的强制刷新。
 * @param props.onRetry 重试
 */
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

/**
 * 一张用途卡：收起时只显示当前 Key 与状态，展开后列出该用途可选的 Key、可用模型数和新建入口。
 */
function UsageKeyCard({
  usage,
  credential,
  candidates,
  invalidCredentials,
  expanded,
  busy,
  busyCredentialId,
  binding,
  disabled,
  onToggle,
  onSelect,
  onAuthorize,
}: {
  /** 用途与文案 */
  usage: (typeof USAGES)[number];
  /** 当前默认凭据；null 表示未配置 */
  credential: HualongCredential | null;
  /** 能用于该用途的全部凭据 */
  candidates: HualongCredential[];
  /** 主站已确认失效的凭据 */
  invalidCredentials: Record<string, true>;
  /** 是否展开 */
  expanded: boolean;
  /** 这张卡是否正在切换 */
  busy: boolean;
  /** 正在切换到的凭据；它的那一行转圈 */
  busyCredentialId: string | null;
  /** 这张卡是否正在发起授权 */
  binding: boolean;
  /** 其它卡在请求时锁住全部操作 */
  disabled: boolean;
  onToggle: () => void;
  onSelect: (credentialId: string) => void;
  onAuthorize: () => void;
}) {
  const Icon = usage.icon;
  const invalid = credential ? Boolean(invalidCredentials[credential.id]) : false;
  const groups = credential?.groupNames.join("、") || "未分组";

  return (
    <section className="border-border bg-card rounded-xl border" data-slot="key-usage-card">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={`key-usage-${usage.usage}`}
        onClick={onToggle}
        className="focus-visible:ring-ring/50 flex w-full items-start gap-3 rounded-xl p-3 text-left outline-none focus-visible:ring-3"
      >
        <span className="bg-muted text-muted-foreground grid size-8 shrink-0 place-items-center rounded-lg">
          <Icon className="size-4" strokeWidth={1.7} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="text-sm font-medium">{usage.title}</span>
            <StatusDot state={invalid ? "invalid" : credential ? "ready" : "missing"} />
            {!credential && <span className="text-destructive text-xs">未配置</span>}
            {invalid && <span className="text-destructive text-xs">已失效</span>}
          </span>
          <span className="mt-1 flex min-w-0 items-center gap-1.5 text-xs">
            {credential ? (
              <>
                <span className="text-foreground min-w-0 truncate font-medium">
                  {credential.name}
                </span>
                <span className="text-muted-foreground shrink-0 font-mono">
                  {credential.maskedKey}
                </span>
              </>
            ) : (
              <span className="text-muted-foreground">{usage.hint}</span>
            )}
          </span>
          <span className="text-muted-foreground mt-0.5 block truncate text-xs">
            {credential ? groups : "生成时会因为没有 Key 失败"}
          </span>
        </span>
        {busy && (
          <LoaderCircle
            aria-label="正在切换"
            className="text-muted-foreground mt-1 size-4 shrink-0 animate-spin"
          />
        )}
        <ChevronDown
          strokeWidth={1.7}
          className={cn(
            "text-muted-foreground mt-0.5 size-4 shrink-0 transition-transform duration-150",
            expanded && "rotate-180",
          )}
        />
      </button>

      {expanded && (
        <div id={`key-usage-${usage.usage}`} className="border-border border-t px-3 pt-2.5 pb-3">
          <div className="mb-1.5 flex items-center gap-2">
            <span className="text-muted-foreground text-xs">默认 Key</span>
            <Button
              size="xs"
              variant="ghost"
              className="ml-auto"
              disabled={disabled}
              onClick={onAuthorize}
            >
              {binding ? <LoaderCircle className="animate-spin" /> : <Plus strokeWidth={1.7} />}
              添加 Key
            </Button>
          </div>

          {candidates.length === 0 ? (
            <div className="bg-destructive/10 text-destructive flex flex-wrap items-center gap-2 rounded-lg px-2.5 py-2 text-xs">
              <TriangleAlert className="size-3.5 shrink-0" strokeWidth={1.7} />
              <span className="min-w-0 flex-1">
                没有可用的{usage.title}，配好之后才能继续生成。
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={disabled}
                onClick={onAuthorize}
                className="border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                {binding ? <LoaderCircle className="animate-spin" /> : <Plus strokeWidth={1.7} />}
                自动创建
              </Button>
            </div>
          ) : (
            <div className="grid gap-0.5">
              {candidates.map((candidate) => (
                <CandidateRow
                  key={candidate.id}
                  credential={candidate}
                  selected={candidate.id === credential?.id}
                  invalid={Boolean(invalidCredentials[candidate.id])}
                  busy={busyCredentialId === candidate.id}
                  disabled={disabled}
                  onSelect={() => onSelect(candidate.id)}
                />
              ))}
            </div>
          )}

          {credential && <ModelAvailability usage={usage.usage} />}
        </div>
      )}
    </section>
  );
}

/**
 * 候选 Key 的一行：选中打勾、失效置灰；点一下就是切换默认 Key。
 */
function CandidateRow({
  credential,
  selected,
  invalid,
  busy,
  disabled,
  onSelect,
}: {
  credential: HualongCredential;
  selected: boolean;
  invalid: boolean;
  busy: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled || invalid}
      onClick={onSelect}
      className={cn(
        "flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors",
        selected ? "bg-primary/10 text-foreground" : "text-muted-foreground hover:bg-muted",
        (disabled || invalid) && "cursor-not-allowed opacity-60",
      )}
    >
      <span className="grid size-3.5 shrink-0 place-items-center">
        {busy ? (
          <LoaderCircle className="size-3.5 animate-spin" />
        ) : (
          selected && <Check className="text-primary size-3.5" strokeWidth={1.7} />
        )}
      </span>
      <span className="text-foreground min-w-0 truncate font-medium">{credential.name}</span>
      <span className="shrink-0 font-mono">{credential.maskedKey}</span>
      <span className="ml-auto min-w-0 truncate">
        {credential.groupNames.join("、") || "未分组"}
      </span>
      {invalid && <span className="text-destructive shrink-0 font-medium">已失效</span>}
    </button>
  );
}

/**
 * 当前 Key 能看到多少模型：读取中、失败可重试、一个都没有。
 * 一个都没有通常是 Key 绑定的分组里没有发布模型，也就是「无可用分组」。
 */
function ModelAvailability({ usage }: { usage: KeyUsage }) {
  const { status, models, reload } = useRemoteModels(modelKindForUsage(usage));
  const busy = status === "idle" || status === "loading";
  return (
    <p className="text-muted-foreground mt-2 flex flex-wrap items-center gap-1.5 text-xs">
      {busy ? (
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

/**
 * 已保存的一行：名称、掩码、分组和用途；移除是行内二次确认，不叠一层弹窗。
 */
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

/** 卡片标题旁的状态点：已配置绿、已失效红、未配置灰 */
function StatusDot({ state }: { state: "ready" | "invalid" | "missing" }) {
  return (
    <span
      aria-hidden
      className={cn(
        "size-1.5 shrink-0 rounded-full ring-3",
        state === "ready" && "bg-status-success ring-status-success/15",
        state === "invalid" && "bg-destructive ring-destructive/15",
        state === "missing" && "bg-muted-foreground/40 ring-muted-foreground/10",
      )}
    />
  );
}
