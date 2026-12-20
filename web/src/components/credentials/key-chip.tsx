import { KeyRound } from "lucide-react";

import { credentialForActiveSession } from "@/components/credentials/generation-credential-badge";
import { cn } from "@/lib/utils";
import { useBillingStore } from "@/store/billing";
import { useHualongCredentialsStore } from "@/store/credentials";
import { KEY_USAGE_LABELS, useCurrentKeyUsage, useKeyDrawerStore } from "@/store/key-drawer";
import { useModelsStore } from "@/store/models";
import { currentSessionScope } from "@/utils/storage/user-id";

/** 状态点：已连接是绿点、已失效是红点、未设置和读取中是灰点 */
function StatusDot({ state }: { state: "ready" | "invalid" | "missing" | "loading" }) {
  return (
    <span
      data-slot="key-chip-dot"
      data-state={state}
      aria-hidden
      className={cn(
        "size-1.5 shrink-0 rounded-full ring-3",
        state === "ready" && "bg-status-success ring-status-success/15",
        state === "invalid" && "bg-destructive ring-destructive/15",
        state === "missing" && "bg-muted-foreground/40 ring-muted-foreground/10",
        state === "loading" && "bg-muted-foreground/40 ring-muted-foreground/10 animate-pulse",
      )}
    />
  );
}

/**
 * 顶栏常驻的 Key 胶囊：「用途 · Key 名 · 掩码 · 状态点」，点开「Key 与模型」抽屉。
 * 用途跟着当前页面走（创作页跟着输入卡片的模式），所以同一颗按钮在首页是图片 Key、
 * 到短剧页就是视频 Key。窄屏逐级收起：先收起掩码，再收起 Key 名和用途，只留图标与状态点。
 * 没开华龙计费时这颗按钮没有意义，整颗不渲染。
 */
export function KeyChip() {
  const enabled = useBillingStore((state) => state.hualongBillingEnabled);
  const view = useHualongCredentialsStore((state) => state.view);
  const status = useHualongCredentialsStore((state) => state.status);
  const sessionKey = useHualongCredentialsStore((state) => state.sessionKey);
  const invalidCredentials = useModelsStore((state) => state.invalidCredentials);
  const usage = useCurrentKeyUsage();
  const openDrawer = useKeyDrawerStore((state) => state.openDrawer);

  if (!enabled) return null;

  const credential =
    view && sessionKey
      ? credentialForActiveSession(view, sessionKey, currentSessionScope(), usage)
      : null;
  const loading = !credential && (status === "idle" || status === "loading");
  const invalid = credential ? Boolean(invalidCredentials[credential.id]) : false;
  const label = KEY_USAGE_LABELS[usage];
  const groups = credential?.groupNames.join("、") || "未分组";
  const stateLabel = invalid ? "已失效" : credential ? "已连接" : "未设置";
  const title = credential
    ? `${label} Key：${credential.name} · ${credential.maskedKey} · ${groups} · ${stateLabel}${invalid ? "，点击更换" : ""}`
    : loading
      ? `正在读取${label} Key…`
      : `设置${label} Key`;

  return (
    <button
      type="button"
      data-slot="key-chip"
      data-usage={usage}
      data-state={invalid ? "invalid" : credential ? "ready" : loading ? "loading" : "missing"}
      aria-label={title}
      title={title}
      onClick={() => openDrawer(usage)}
      className={cn(
        "bg-chrome ring-chrome-border hover:bg-chrome-hover focus-visible:ring-ring/50 inline-flex h-9 min-w-0 shrink items-center gap-1.5 rounded-full px-3 text-xs backdrop-blur-xl backdrop-saturate-150 ring-1 transition-colors outline-none focus-visible:ring-3 max-sm:h-8 max-sm:px-2",
        invalid ? "text-destructive" : "text-muted-foreground hover:text-foreground",
      )}
    >
      <KeyRound className="size-4 shrink-0" strokeWidth={1.7} />
      <span className="text-foreground hidden shrink-0 font-medium lg:inline">{label}</span>
      {credential && (
        <span className="hidden min-w-0 max-w-28 truncate xl:inline">
          <span aria-hidden className="text-muted-foreground/40 pr-1">
            ·
          </span>
          {credential.name}
        </span>
      )}
      {credential && (
        <span className="text-muted-foreground hidden shrink-0 font-mono 2xl:inline">
          <span aria-hidden className="text-muted-foreground/40 pr-1">
            ·
          </span>
          {credential.maskedKey}
        </span>
      )}
      {!loading && (
        <span
          className={cn(
            "hidden shrink-0 lg:inline",
            invalid ? "text-destructive" : credential ? "text-status-success" : "",
          )}
        >
          <span aria-hidden className="text-muted-foreground/40 pr-1">
            ·
          </span>
          {stateLabel}
        </span>
      )}
      <StatusDot
        state={invalid ? "invalid" : credential ? "ready" : loading ? "loading" : "missing"}
      />
    </button>
  );
}
