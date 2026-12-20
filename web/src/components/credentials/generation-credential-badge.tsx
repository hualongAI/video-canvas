import { KeyRound } from "lucide-react";
import { useInRouterContext, useNavigate } from "react-router";

import type {
  CredentialUsage,
  HualongCredential,
  HualongCredentialsView,
} from "@/api/credentials/type";
import { cn } from "@/lib/utils";
import { useBillingStore } from "@/store/billing";
import { defaultCredentialFor, useHualongCredentialsStore } from "@/store/credentials";
import { useModelsStore } from "@/store/models";
import { currentSessionScope } from "@/utils/storage/user-id";

const USAGE_LABELS: Record<CredentialUsage, string> = {
  image: "图片",
  video: "视频",
  text: "文字",
};

/**
 * 只返回当前登录作用域的默认凭据；换用户后旧视图尚未刷新时当作未设置。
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
  /** 该用途当前默认凭据；null 表示未设置 */
  credential: HualongCredential | null;
  /** 是否正在读取凭据 */
  loading?: boolean;
  /** 当前默认凭据是否已失效 */
  invalid?: boolean;
  /** 点击去管理 Key */
  onConfigure?: () => void;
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
  invalid,
  onConfigure,
  className,
}: GenerationCredentialBadgeViewProps) {
  const usageLabel = USAGE_LABELS[usage];
  const badgeClass = cn(
    "text-muted-foreground bg-chrome-hover ring-chrome-border inline-flex h-8 min-w-0 items-center gap-1.5 rounded-md px-2 text-[12px] ring-1",
    className,
  );
  if (!credential) {
    if (!loading && onConfigure) {
      return (
        <button
          type="button"
          data-slot="generation-credential-badge"
          title={`设置${usageLabel} Key`}
          onClick={onConfigure}
          className={cn(
            badgeClass,
            "focus-visible:ring-ring/50 cursor-pointer transition-colors outline-none hover:text-foreground focus-visible:ring-3",
          )}
        >
          <KeyRound className="size-3.5 shrink-0" />
          <span className="truncate">未设置{usageLabel} Key · 去设置</span>
        </button>
      );
    }
    return (
      <span data-slot="generation-credential-badge" className={cn(badgeClass, "max-w-56")}>
        <KeyRound className="size-3.5 shrink-0" />
        <span className="truncate">
          {loading ? `读取${usageLabel} Key…` : `未设置${usageLabel} Key`}
        </span>
      </span>
    );
  }

  const groups = credential.groupNames.join("、") || "未分组";
  const content = (
    <>
      <KeyRound className="size-3.5 shrink-0" />
      <span className="shrink-0 font-medium text-foreground">{usageLabel} Key</span>
      <span className="min-w-0 truncate">
        {credential.name} · {credential.maskedKey} · {groups}
      </span>
      {invalid && <span className="text-destructive shrink-0 font-medium">已失效 · 管理 Key</span>}
    </>
  );
  const title = `${usageLabel} Key：${credential.name} · ${credential.maskedKey} · ${groups}${invalid ? " · 已失效，点击管理 Key" : ""}`;
  if (invalid && onConfigure) {
    return (
      <button
        type="button"
        data-slot="generation-credential-badge"
        title={title}
        onClick={onConfigure}
        className={cn(
          badgeClass,
          "max-w-72 focus-visible:ring-ring/50 cursor-pointer transition-colors outline-none hover:text-foreground focus-visible:ring-3",
        )}
      >
        {content}
      </button>
    );
  }
  return (
    <span
      data-slot="generation-credential-badge"
      title={title}
      className={cn(badgeClass, "max-w-72")}
    >
      {content}
    </span>
  );
}

/**
 * 在路由里时给未设置提示接上去个人中心的跳转。
 * @param props 与纯展示组件相同
 */
function ConfigureCredentialBadge(props: GenerationCredentialBadgeViewProps) {
  const navigate = useNavigate();
  return (
    <GenerationCredentialBadgeView {...props} onConfigure={() => navigate("/profile?tab=keys")} />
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
  const inRouter = useInRouterContext();
  const enabled = useBillingStore((state) => state.hualongBillingEnabled);
  const view = useHualongCredentialsStore((state) => state.view);
  const status = useHualongCredentialsStore((state) => state.status);
  const sessionKey = useHualongCredentialsStore((state) => state.sessionKey);
  const invalidCredentials = useModelsStore((state) => state.invalidCredentials);
  if (!enabled) return null;
  const currentView = view;
  const credential =
    currentView && sessionKey
      ? credentialForActiveSession(currentView, sessionKey, currentSessionScope(), usage)
      : null;
  const props = {
    usage,
    credential,
    loading: !credential && (status === "idle" || status === "loading"),
    invalid: credential ? Boolean(invalidCredentials[credential.id]) : false,
    className,
  };
  return inRouter ? (
    <ConfigureCredentialBadge {...props} />
  ) : (
    <GenerationCredentialBadgeView {...props} />
  );
}
