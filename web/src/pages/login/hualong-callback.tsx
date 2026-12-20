import { useCallback, useEffect, useRef, useState } from "react";
import { KeyRound, LoaderCircle, RefreshCw, ShieldCheck, UserRound } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router";

import { completeHualongSelection, getHualongSelection, hualongCallback } from "@/api/auth";
import type {
  HualongApiKeyOption,
  HualongGroupOption,
  HualongKeyChoice,
  HualongLoginSession,
  HualongSelection,
} from "@/api/auth/type";
import type { CredentialUsage } from "@/api/credentials/type";
import { Logo } from "@/components/brand/logo";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { useHualongCredentialsStore } from "@/store/credentials";
import { useMeStore } from "@/store/me";
import { useModelsStore } from "@/store/models";
import { ApiError } from "@/utils/requests/request";
import { getToken, setToken } from "@/utils/storage/token";
import { consumeHualongReturnPath } from "@/utils/auth/hualong-return-path";

const USAGE_LABELS: Record<CredentialUsage, string> = {
  image: "图片",
  video: "视频",
  text: "文字",
};

type FinishSelectionDependencies = {
  /** 当前浏览器是否仍有未过期的画布会话 */
  hasValidSession: () => boolean;
  /** 向后端提交 Key 或分组选择 */
  complete: typeof completeHualongSelection;
  /** 普通登录或原会话过期时写入 completion 返回的新会话 */
  saveSession: (response: HualongLoginSession) => void;
  /** 重拉当前用户，同步华龙绑定状态和角色 */
  refreshMe: () => Promise<boolean>;
  /** 重拉凭据集合，让设置页和后续请求看到最新默认 Key */
  refreshCredentials: () => Promise<boolean>;
  /** 只刷新本次用途的模型清单 */
  refreshModels: (usage: CredentialUsage) => Promise<boolean>;
};

type RefreshSelectionDependencies = Pick<
  FinishSelectionDependencies,
  "refreshMe" | "refreshCredentials" | "refreshModels"
>;

/**
 * 并行刷新当前用户和模型缓存，并把失败折叠成布尔值。
 * 完成选择已经成功时，刷新失败不能让页面再次提交一次性待选数据。
 * @param usage 本次授权的创作用途
 * @param deps 刷新操作
 * @returns true 表示至少有一项刷新失败
 */
async function refreshSelectionState(usage: CredentialUsage, deps: RefreshSelectionDependencies) {
  const accountResults = await Promise.allSettled([deps.refreshMe(), deps.refreshCredentials()]);
  const modelResults = await Promise.allSettled([deps.refreshModels(usage)]);
  return [...accountResults, ...modelResults].some(
    (result) => result.status === "rejected" || result.value !== true,
  );
}

/**
 * 普通登录跳过 Key 后只要求用户资料刷新成功。
 * 凭据和模型清单属于后续创作准备，失败不能把已经完成的身份登录打回登录页。
 * @param deps 刷新操作
 * @returns true 表示当前用户资料刷新失败
 */
async function refreshSkippedSelectionState(
  deps: Pick<FinishSelectionDependencies, "refreshMe" | "refreshCredentials">,
) {
  const [me] = await Promise.allSettled([deps.refreshMe()]);
  void deps.refreshCredentials();
  return me.status !== "fulfilled" || me.value !== true;
}

/**
 * 仅重试完成选择后的本地刷新，不再次调用 provision/complete。
 * @param usage 本次授权的创作用途
 * @param overrides 测试时替换的刷新操作
 * @param skip 是否为跳过 Key 的普通登录
 * @returns true 表示当前用户和模型缓存都已刷新成功
 */
export async function refreshCompletedHualongSelection(
  usage: CredentialUsage = "video",
  overrides: Partial<RefreshSelectionDependencies> = {},
  skip = false,
) {
  const deps: RefreshSelectionDependencies = {
    refreshMe: () => useMeStore.getState().fetchMe(true),
    refreshCredentials: () => useHualongCredentialsStore.getState().fetch(true),
    refreshModels: (nextUsage) => useModelsStore.getState().reloadUsage(nextUsage),
    ...overrides,
  };
  return !(await (skip ? refreshSkippedSelectionState(deps) : refreshSelectionState(usage, deps)));
}

/**
 * 完成华龙 Key 选择。completion 响应的 link_mode 是唯一会话策略：
 * true 表示绑定/更换 Key，仅在当前画布 token 未过期时保留；false 或旧 token
 * 已过期时始终覆盖为 completion 返回的新 token。
 * @param choice 用户选择的已有 Key 或自动创建分组
 * @param usage 本次授权的创作用途
 * @param skip 是否先完成登录、稍后再设置 Key
 * @param overrides 测试时替换的会话与刷新操作
 * @returns 是否保留旧会话以及后端登录响应
 */
export async function finishHualongSelection(
  choice: HualongKeyChoice | null,
  usage: CredentialUsage,
  skip = false,
  overrides: Partial<FinishSelectionDependencies> = {},
) {
  const deps: FinishSelectionDependencies = {
    hasValidSession: () => !!getToken(),
    complete: completeHualongSelection,
    saveSession: (response) => setToken(response.token, response.expireAt, response.role),
    refreshMe: () => useMeStore.getState().fetchMe(true),
    refreshCredentials: () => useHualongCredentialsStore.getState().fetch(true),
    refreshModels: (nextUsage) => useModelsStore.getState().reloadUsage(nextUsage),
    ...overrides,
  };
  const response = await deps.complete(choice, usage, skip);
  const preserveSession = !skip && response.linkMode && deps.hasValidSession();
  if (!preserveSession) deps.saveSession(response);
  const refreshFailed = skip
    ? await refreshSkippedSelectionState(deps)
    : await refreshSelectionState(usage, deps);
  return { preserveSession, refreshFailed, response };
}

type HualongShellProps = {
  /** 页面主体 */
  children: React.ReactNode;
};

/** 华龙选择页共用的深色舞台和品牌头。 */
function HualongShell({ children }: HualongShellProps) {
  return (
    <main className="bg-stage text-on-stage relative flex min-h-svh items-center justify-center overflow-hidden px-4 py-10">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_18%,oklch(0.72_0.16_205/0.16),transparent_42%)]" />
      <div className="relative flex w-full max-w-[600px] flex-col items-center gap-5">
        <div className="flex items-center gap-2.5 text-lg font-semibold tracking-wide">
          <Logo size={34} bright />
          华龙
        </div>
        {children}
      </div>
    </main>
  );
}

type HualongSelectionPanelProps = {
  /** 后端建立的短期待选状态 */
  selection: HualongSelection;
  /** 用户确认已有 Key 或自动创建分组 */
  onConfirm: (choice: HualongKeyChoice | null, skip: boolean) => Promise<void> | void;
  /** 过期或空态时返回登录 */
  onRestart?: () => void;
  /** 测试可固定当前时间，单位毫秒 */
  now?: number;
};

/**
 * 华龙身份与 Key 选择面板。
 * 有 Key 时默认选择第一把；没有 Key 时自动聚焦“自动创建画布专用 Key”。
 */
export function HualongSelectionPanel({
  selection,
  onConfirm,
  onRestart,
  now,
}: HualongSelectionPanelProps) {
  const apiKeys = selection.keyOptions.apiKeys;
  const groups = selection.keyOptions.groups;
  const [mode, setMode] = useState<"existing" | "create">(() =>
    apiKeys.length > 0 ? "existing" : "create",
  );
  const [selectedKeyId, setSelectedKeyId] = useState(apiKeys[0]?.id ?? "");
  const [selectedGroupId, setSelectedGroupId] = useState(groups[0]?.id ?? "");
  const [currentTime, setCurrentTime] = useState(() => now ?? Date.now());
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const usageLabel = USAGE_LABELS[selection.usage];

  useEffect(() => {
    if (now !== undefined) return;
    const timer = window.setInterval(() => setCurrentTime(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [now]);

  const expired = selection.expiresAt * 1000 <= (now ?? currentTime);
  const empty = apiKeys.length === 0 && groups.length === 0;
  const choice: HualongKeyChoice | null =
    mode === "existing" && selectedKeyId
      ? { apiKeyId: selectedKeyId }
      : mode === "create" && selectedGroupId
        ? { groupId: selectedGroupId }
        : null;

  const submit = async (skip = false) => {
    if ((!skip && !choice) || submitting || expired) return;
    setSubmitting(true);
    setSubmitError("");
    try {
      await onConfirm(skip ? null : choice, skip);
    } catch (error) {
      setSubmitError(error instanceof ApiError ? error.message : "未能完成 Key 选择，请重试。");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="dark text-foreground w-full rounded-[28px] bg-[oklch(0.17_0_0/0.8)] p-5 shadow-[0_28px_80px_-28px_oklch(0_0_0/0.9)] ring-1 ring-white/12 backdrop-blur-2xl backdrop-saturate-150 sm:p-6">
      <IdentityHeader selection={selection} />
      <div className="mt-4 flex items-center gap-2 text-sm">
        <span className="text-on-stage-muted">配置用途</span>
        <span className="rounded-full bg-white/8 px-2.5 py-1 font-medium ring-1 ring-white/10">
          {usageLabel}
        </span>
      </div>

      {expired ? (
        <ExpiredSelection onRestart={onRestart} />
      ) : empty ? (
        selection.linkMode ? (
          <EmptySelection onRestart={onRestart} />
        ) : (
          <SkipSelection submitting={submitting} onSkip={() => void submit(true)} />
        )
      ) : (
        <>
          <div
            role="tablist"
            aria-label="Key 选择方式"
            className="mt-5 grid grid-cols-2 gap-1 rounded-full bg-white/[0.06] p-1 ring-1 ring-white/8"
          >
            <SelectionTab
              selected={mode === "existing"}
              disabled={submitting || apiKeys.length === 0}
              onClick={() => setMode("existing")}
            >
              选择已有 Key
            </SelectionTab>
            <SelectionTab
              selected={mode === "create"}
              disabled={submitting}
              autoFocus={apiKeys.length === 0}
              onClick={() => setMode("create")}
            >
              自动创建
            </SelectionTab>
          </div>

          <div className="mt-4 min-h-[188px]">
            {mode === "existing" ? (
              <ExistingKeyList
                items={apiKeys}
                selectedId={selectedKeyId}
                onSelect={setSelectedKeyId}
                disabled={submitting}
              />
            ) : (
              <AutomaticKeyChoice
                groups={groups}
                selectedId={selectedGroupId}
                onSelect={setSelectedGroupId}
                disabled={submitting}
              />
            )}
          </div>

          {submitError && (
            <p role="alert" className="mt-3 text-sm text-red-300">
              {submitError}
            </p>
          )}
          <Button
            size="lg"
            className="mt-5 w-full rounded-full"
            disabled={!choice || submitting || expired}
            onClick={() => void submit(false)}
          >
            {submitting && <LoaderCircle className="animate-spin" />}
            {submitting ? "正在完成…" : submitError ? "重试完成" : "确认使用"}
          </Button>
          {!selection.linkMode && (
            <button
              type="button"
              disabled={submitting}
              className="text-on-stage-muted hover:text-foreground focus-visible:ring-on-stage/60 mt-3 w-full rounded-full py-2 text-sm transition-colors outline-none focus-visible:ring-2 disabled:opacity-40"
              onClick={() => void submit(true)}
            >
              稍后设置
            </button>
          )}
        </>
      )}
    </section>
  );
}

/** 华龙身份摘要。 */
function IdentityHeader({ selection }: { selection: HualongSelection }) {
  return (
    <div className="flex items-start gap-3 border-b border-white/8 pb-4">
      <span className="bg-on-stage/8 text-on-stage grid size-11 shrink-0 place-items-center rounded-full ring-1 ring-white/10">
        <UserRound className="size-5" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-on-stage-muted text-xs">当前华龙身份</p>
        <h1 className="mt-0.5 truncate text-lg font-semibold">
          {selection.user.username || selection.user.email}
        </h1>
        <p className="text-on-stage-muted mt-0.5 truncate text-xs">{selection.user.email}</p>
      </div>
      {selection.linkMode && (
        <span className="rounded-full bg-emerald-400/10 px-2.5 py-1 text-xs text-emerald-200 ring-1 ring-emerald-300/20">
          更新绑定
        </span>
      )}
    </div>
  );
}

type SelectionTabProps = {
  /** 当前是否选中 */
  selected: boolean;
  /** 是否禁用 */
  disabled?: boolean;
  /** 空态时自动聚焦 */
  autoFocus?: boolean;
  /** 切换选择方式 */
  onClick: () => void;
  /** 标签文字 */
  children: React.ReactNode;
};

/** 选择方式胶囊标签。 */
function SelectionTab({ selected, disabled, autoFocus, onClick, children }: SelectionTabProps) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      disabled={disabled}
      autoFocus={autoFocus}
      onClick={onClick}
      className={cn(
        "focus-visible:ring-on-stage/60 h-9 rounded-full px-3 text-sm font-medium outline-none transition-colors focus-visible:ring-2",
        selected
          ? "bg-white/12 text-foreground shadow-sm ring-1 ring-white/12"
          : "text-on-stage-muted hover:bg-white/8 hover:text-foreground",
        disabled && "cursor-not-allowed opacity-40",
      )}
    >
      {children}
    </button>
  );
}

type ExistingKeyListProps = {
  /** 已有 Key */
  items: HualongApiKeyOption[];
  /** 当前选择的 Key id */
  selectedId: string;
  /** 选择一把 Key */
  onSelect: (id: string) => void;
  /** 提交中选择锁定 */
  disabled: boolean;
};

/** 已有 Key 单选列表。 */
function ExistingKeyList({ items, selectedId, onSelect, disabled }: ExistingKeyListProps) {
  return (
    <div role="radiogroup" aria-label="选择已有 Key" className="grid gap-2">
      {items.map((item) => {
        const selected = item.id === selectedId;
        return (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => onSelect(item.id)}
            className={cn(
              "focus-visible:ring-on-stage/60 flex min-h-16 w-full items-center gap-3 rounded-2xl px-3.5 py-3 text-left ring-1 outline-none transition-colors focus-visible:ring-2",
              selected
                ? "bg-white/10 ring-white/18"
                : "bg-white/[0.035] ring-white/7 hover:bg-white/[0.07]",
            )}
          >
            <span
              className={cn(
                "grid size-8 shrink-0 place-items-center rounded-full ring-1",
                selected
                  ? "bg-credit/15 text-credit ring-credit/25"
                  : "text-on-stage-muted bg-white/5 ring-white/8",
              )}
            >
              <KeyRound className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                <span className="truncate text-sm font-medium">{item.name}</span>
                <span className="text-on-stage-muted truncate font-mono text-[11px]">
                  {item.maskedKey}
                </span>
              </span>
              <span className="text-on-stage-muted mt-1 block truncate text-xs">
                {item.groupNames.join("、") || "未分组"}
              </span>
            </span>
            <span
              aria-hidden="true"
              className={cn(
                "size-2.5 shrink-0 rounded-full",
                selected ? "bg-credit shadow-[0_0_0_4px_oklch(0.72_0.16_205/0.12)]" : "bg-white/20",
              )}
            />
          </button>
        );
      })}
    </div>
  );
}

type AutomaticKeyChoiceProps = {
  /** 允许自动创建 Key 的分组 */
  groups: HualongGroupOption[];
  /** 当前选择的分组 id */
  selectedId: string;
  /** 选择分组 */
  onSelect: (id: string) => void;
  /** 提交中选择锁定 */
  disabled: boolean;
};

/** 自动创建画布专用 Key 的分组选择。 */
function AutomaticKeyChoice({ groups, selectedId, onSelect, disabled }: AutomaticKeyChoiceProps) {
  return (
    <div className="rounded-2xl bg-white/[0.035] p-4 ring-1 ring-white/7">
      <div className="flex items-start gap-3">
        <span className="bg-credit/15 text-credit grid size-9 shrink-0 place-items-center rounded-full">
          <ShieldCheck className="size-4.5" />
        </span>
        <div>
          <p className="text-sm font-medium">自动创建画布专用 Key</p>
          <p className="text-on-stage-muted mt-1 text-xs leading-5">
            新 Key 仅用于画布调用，费用仍从当前华龙余额扣除。
          </p>
        </div>
      </div>
      <label htmlFor="hualong-group" className="text-on-stage-muted mt-4 block text-xs">
        分组
      </label>
      {groups.length > 0 ? (
        <Select
          value={selectedId || null}
          disabled={disabled}
          onValueChange={(value) => {
            if (typeof value === "string") onSelect(value);
          }}
        >
          <SelectTrigger
            id="hualong-group"
            className="mt-1.5 h-10 w-full rounded-full border-white/10 bg-white/[0.06] px-4"
          >
            <SelectValue placeholder="选择分组" />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false}>
            {groups.map((group) => (
              <SelectItem key={group.id} value={group.id}>
                {group.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <p className="text-on-stage-muted mt-2 text-sm">当前没有可自动创建 Key 的分组。</p>
      )}
    </div>
  );
}

/** 选择有效期已过。 */
function ExpiredSelection({ onRestart }: { onRestart?: () => void }) {
  return (
    <div role="alert" className="grid justify-items-start gap-4 pt-5">
      <div>
        <p className="font-medium">本次 Key 选择已过期</p>
        <p className="text-on-stage-muted mt-1 text-sm">请重新发起华龙账号登录。</p>
      </div>
      <Button variant="outline" onClick={onRestart}>
        重新登录
      </Button>
    </div>
  );
}

/** 主站既没有已有 Key，也没有自动创建分组。 */
function EmptySelection({ onRestart }: { onRestart?: () => void }) {
  return (
    <div className="grid justify-items-start gap-4 pt-5">
      <div>
        <p className="font-medium">没有可用的华龙 Key</p>
        <p className="text-on-stage-muted mt-1 text-sm">
          当前账号没有已有 Key，也没有可自动创建 Key 的分组。
        </p>
      </div>
      <Button variant="outline" onClick={onRestart}>
        返回登录
      </Button>
    </div>
  );
}

/** 普通登录可以先完成身份登录，等到真正创作时再设置 Key。 */
function SkipSelection({
  submitting,
  onSkip,
}: {
  /** 是否正在提交 */
  submitting: boolean;
  /** 跳过本次 Key 配置 */
  onSkip: () => void;
}) {
  return (
    <div className="grid justify-items-start gap-4 pt-5">
      <div>
        <p className="font-medium">暂不设置 Key</p>
        <p className="text-on-stage-muted mt-1 text-sm">
          可以稍后在「设置 → Key 与模型」中设置图片、视频和文字 Key。
        </p>
      </div>
      <Button disabled={submitting} onClick={onSkip}>
        {submitting && <LoaderCircle className="animate-spin" />}
        稍后设置
      </Button>
    </div>
  );
}

type LoadingSelectionProps = {
  /** true 表示本次是现有账号重新绑定 */
  linkMode: boolean;
};

/** 回调兑换中状态。 */
function LoadingSelection({ linkMode }: LoadingSelectionProps) {
  return (
    <section className="dark text-foreground flex w-full items-center gap-3 rounded-[28px] bg-[oklch(0.17_0_0/0.8)] p-5 ring-1 ring-white/12 backdrop-blur-2xl">
      <LoaderCircle className="text-credit size-5 animate-spin" />
      <p className="text-sm">{linkMode ? "正在读取要更换的 Key…" : "正在读取华龙 Key…"}</p>
    </section>
  );
}

type SelectionErrorProps = {
  /** 面向用户的错误消息 */
  message: string;
  /** 重新读取或重新兑换 */
  onRetry: () => void;
  /** 返回登录或个人中心 */
  onRestart: () => void;
};

/** 待选状态读取失败。 */
function SelectionError({ message, onRetry, onRestart }: SelectionErrorProps) {
  return (
    <section className="dark text-foreground w-full rounded-[28px] bg-[oklch(0.17_0_0/0.8)] p-5 ring-1 ring-white/12 backdrop-blur-2xl">
      <div role="alert" className="grid gap-4">
        <p className="text-sm text-red-300">{message}</p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={onRetry}>
            <RefreshCw />
            重试
          </Button>
          <Button variant="outline" onClick={onRestart}>
            返回登录
          </Button>
        </div>
      </div>
    </section>
  );
}

type CompletionRefreshErrorProps = {
  /** 完成后的标题 */
  title: string;
  /** 刷新失败说明 */
  description: string;
  /** 重试本地刷新 */
  onRetry: () => void;
  /** 是否正在重试 */
  retrying: boolean;
};

/** 选择已完成但本地资料或模型缓存刷新失败。 */
function CompletionRefreshError({
  title,
  description,
  onRetry,
  retrying,
}: CompletionRefreshErrorProps) {
  return (
    <section className="dark text-foreground w-full rounded-[28px] bg-[oklch(0.17_0_0/0.8)] p-5 ring-1 ring-white/12 backdrop-blur-2xl">
      <div role="alert" className="grid gap-4">
        <div>
          <p className="font-medium">{title}</p>
          <p className="text-on-stage-muted mt-1 text-sm">{description}</p>
        </div>
        <Button className="justify-self-start" disabled={retrying} onClick={onRetry}>
          {retrying ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
          {retrying ? "正在刷新…" : "重试刷新"}
        </Button>
      </div>
    </section>
  );
}

/**
 * 华龙账号登录回调页（/login/hualong）：
 * 一次性 code 建立短期待选状态；普通登录直接完成身份登录，绑定模式才确认 Key。
 */
export function HualongCallback() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const started = useRef(false);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [selection, setSelection] = useState<HualongSelection | null>(null);
  const [error, setError] = useState("");
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [completionMode, setCompletionMode] = useState<"skip" | "select" | null>(null);
  /** 由完成响应决定去向，刷新重试也复用，不能把普通登录误送到 Key 设置。 */
  const [completionTarget, setCompletionTarget] = useState("/");
  const [hadSession] = useState(() => !!getToken());

  const restart = useCallback(() => {
    const fallback = selection
      ? selection.linkMode
        ? "/profile?tab=keys"
        : "/login"
      : hadSession
        ? "/profile?tab=keys"
        : "/login";
    navigate(fallback, { replace: true });
  }, [hadSession, navigate, selection]);

  const load = useCallback(async () => {
    const code = params.get("code") ?? "";
    const state = params.get("state") ?? "";
    setStatus("loading");
    setError("");
    setRefreshFailed(false);
    setCompletionMode(null);
    try {
      const next =
        code && state ? await hualongCallback({ code, state }) : await getHualongSelection();
      setSelection(next);
      if (code && state) navigate("/login/hualong", { replace: true });
      if (!next.linkMode) {
        setCompletionMode("skip");
        const result = await finishHualongSelection(null, next.usage, true);
        const target = consumeHualongReturnPath("/");
        setCompletionTarget(target);
        if (result.refreshFailed) {
          setStatus("ready");
          setRefreshFailed(true);
          return;
        }
        navigate(target, { replace: true });
        return;
      }
      setStatus("ready");
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : "无法完成华龙登录，请重试。");
      setStatus("error");
    }
  }, [navigate, params]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void load();
  }, [load]);

  const confirm = async (choice: HualongKeyChoice | null, skip: boolean) => {
    if (!selection) return;
    const result = await finishHualongSelection(choice, selection.usage, skip);
    const next = result.response.linkMode
      ? consumeHualongReturnPath("/profile?tab=keys")
      : consumeHualongReturnPath("/");
    setCompletionTarget(next);
    setCompletionMode(skip ? "skip" : "select");
    if (result.refreshFailed) {
      setRefreshFailed(true);
      return;
    }
    navigate(next, { replace: true });
  };

  const retryRefresh = async () => {
    setRefreshing(true);
    try {
      if (
        await refreshCompletedHualongSelection(
          selection?.usage ?? "video",
          {},
          completionMode === "skip",
        )
      ) {
        navigate(completionTarget, { replace: true });
      }
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <HualongShell>
      {status === "loading" && <LoadingSelection linkMode={hadSession} />}
      {status === "error" && (
        <SelectionError message={error} onRetry={() => void load()} onRestart={restart} />
      )}
      {refreshFailed && (
        <CompletionRefreshError
          title={completionMode === "skip" ? "登录已完成" : "华龙 Key 已更新"}
          description={
            completionMode === "skip"
              ? "当前用户资料刷新失败，可直接重试刷新。"
              : "当前用户资料或模型清单刷新失败，可直接重试刷新。"
          }
          onRetry={() => void retryRefresh()}
          retrying={refreshing}
        />
      )}
      {!refreshFailed && status === "ready" && selection && (
        <HualongSelectionPanel selection={selection} onConfirm={confirm} onRestart={restart} />
      )}
    </HualongShell>
  );
}
