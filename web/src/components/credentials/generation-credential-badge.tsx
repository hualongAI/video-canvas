import { KeyRound } from "lucide-react";

import type {
  CredentialUsage,
  HualongCredential,
  HualongCredentialsView,
} from "@/api/credentials/type";
import { cn } from "@/lib/utils";
import { useBillingStore } from "@/store/billing";
import { defaultCredentialFor, useHualongCredentialsStore } from "@/store/credentials";
import { currentSessionScope } from "@/utils/storage/user-id";

const USAGE_LABELS: Record<CredentialUsage, string> = {
  image: "图片",
  video: "视频",
  text: "文字",
};

/**
 * 只返回当前登录作用域的默认凭据；换用户后旧视图尚未刷新时当作未配置。
 * @param view 凭据视图
 * @param sessionKey 视图所属登录作用域
 * @param currentKey 当前登录作用域
 * @param usage 本次用途
 * @returns 当前账号的默认凭据或 null
 */
export const credentialForActiveSession = (
  view: HualongCredentialsView,
  sessionKey: string | null,
  currentKey: string,
  usage: CredentialUsage,
) => (sessionKey === currentKey ? defaultCredentialFor(view, usage) : null);

type GenerationCredentialBadgeViewProps = {
  /** 本次生成使用的凭据用途 */
  usage: CredentialUsage;
  /** 该用途当前默认凭据；null 表示未配置 */
  credential: HualongCredential | null;
  /** 是否正在读取凭据 */
  loading?: boolean;
  /** 外层附加样式 */
  className?: string;
};

/**
 * 生成按钮附近的凭据摘要纯展示。
 * @param props 用途与当前凭据
 */
export function GenerationCredentialBadgeView({
  usage,
  credential,
  loading,
  className,
}: GenerationCredentialBadgeViewProps) {
  const usageLabel = USAGE_LABELS[usage];
  if (!credential) {
    return (
      <span
        data-slot="generation-credential-badge"
        className={cn(
          "text-muted-foreground bg-chrome-hover ring-chrome-border inline-flex h-8 min-w-0 max-w-56 items-center gap-1.5 rounded-md px-2 text-[12px] ring-1",
          className,
        )}
      >
        <KeyRound className="size-3.5 shrink-0" />
        <span className="truncate">
          {loading ? `读取${usageLabel} Key…` : `未配置${usageLabel} Key`}
        </span>
      </span>
    );
  }

  const groups = credential.groupNames.join("、") || "未分组";
  return (
    <span
      data-slot="generation-credential-badge"
      title={`${usageLabel} Key：${credential.name} · ${credential.maskedKey} · ${groups}`}
      className={cn(
        "bg-chrome-hover ring-chrome-border text-muted-foreground inline-flex h-8 min-w-0 max-w-72 items-center gap-1.5 rounded-md px-2 text-[12px] ring-1",
        className,
      )}
    >
      <KeyRound className="size-3.5 shrink-0" />
      <span className="shrink-0 font-medium text-foreground">{usageLabel} Key</span>
      <span className="min-w-0 truncate">
        {credential.name} · {credential.maskedKey} · {groups}
      </span>
    </span>
  );
}

/**
 * 订阅当前用户凭据的生成摘要；未启用华龙计费时不占位置。
 * @param props.usage 本次生成使用的凭据用途
 * @param props.className 外层附加样式
 */
export function GenerationCredentialBadge({
  usage,
  className,
}: {
  /** 本次生成使用的凭据用途 */
  usage: CredentialUsage;
  /** 外层附加样式 */
  className?: string;
}) {
  const enabled = useBillingStore((state) => state.hualongBillingEnabled);
  const view = useHualongCredentialsStore((state) => state.view);
  const status = useHualongCredentialsStore((state) => state.status);
  const sessionKey = useHualongCredentialsStore((state) => state.sessionKey);
  if (!enabled) return null;
  const currentView = view;
  const credential =
    currentView && sessionKey
      ? credentialForActiveSession(currentView, sessionKey, currentSessionScope(), usage)
      : null;
  return (
    <GenerationCredentialBadgeView
      usage={usage}
      credential={credential}
      loading={!credential && (status === "idle" || status === "loading")}
      className={className}
    />
  );
}
