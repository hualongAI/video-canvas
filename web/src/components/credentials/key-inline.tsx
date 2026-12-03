import { KeyRound } from "lucide-react";

import { credentialForActiveSession } from "@/components/credentials/generation-credential-badge";
import { cn } from "@/lib/utils";
import { useBillingStore } from "@/store/billing";
import { useHualongCredentialsStore } from "@/store/credentials";
import { KEY_USAGE_LABELS, useKeyDrawerStore, type KeyUsage } from "@/store/key-drawer";
import { useModelsStore } from "@/store/models";
import { currentSessionScope } from "@/utils/storage/user-id";

/**
 * 输入卡片里的 Key 状态：只在「没有可用的 Key」时出现——没配、或者配了但已失效。
 * 正常有 Key 时这里不占地方：顶栏胶囊和侧栏计费卡已经说明了这一次花的是哪把 Key，
 * 同一屏里再写一遍只会变成噪音。真正需要动手的时候（缺 Key / 失效）才把入口放到生成按钮旁边。
 * @param usage 这次生成用的用途；输入卡片的音频模式按文字 Key 计
 */
export function KeyInline({ usage }: { usage: KeyUsage | "audio" }) {
  const resolved: KeyUsage = usage === "audio" ? "text" : usage;
  const enabled = useBillingStore((state) => state.hualongBillingEnabled);
  const view = useHualongCredentialsStore((state) => state.view);
  const status = useHualongCredentialsStore((state) => state.status);
  const sessionKey = useHualongCredentialsStore((state) => state.sessionKey);
  const invalidCredentials = useModelsStore((state) => state.invalidCredentials);
  const openDrawer = useKeyDrawerStore((state) => state.openDrawer);

  /** 没开华龙计费时 Key 不参与计费，这一行没有意义 */
  if (!enabled) return null;
  /** 读完之前不闪：加载中交给顶栏胶囊的灰点表示 */
  if (!view || status === "idle" || status === "loading") return null;

  const label = KEY_USAGE_LABELS[resolved];
  const credential =
    view && sessionKey
      ? credentialForActiveSession(view, sessionKey, currentSessionScope(), resolved)
      : null;
  const invalid = credential ? Boolean(invalidCredentials[credential.id]) : false;

  /** 有可用的 Key 就不占位 */
  if (credential && !invalid) return null;

  return (
    <button
      type="button"
      data-slot="key-inline"
      data-usage={resolved}
      data-state={invalid ? "invalid" : "missing"}
      onClick={() => openDrawer(resolved)}
      title={credential ? `${credential.name} · ${credential.maskedKey}` : `配置${label} Key`}
      className={cn(
        "focus-visible:ring-ring/50 inline-flex min-w-0 items-center gap-1.5 rounded text-xs outline-none focus-visible:ring-2",
        invalid ? "text-destructive" : "text-muted-foreground hover:text-foreground",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          invalid ? "bg-destructive" : "bg-muted-foreground/40",
        )}
      />
      <KeyRound className="size-3.5 shrink-0" strokeWidth={1.7} />
      {credential ? (
        <>
          <span className="shrink-0">{label} Key 已失效</span>
          <span className="text-foreground ml-0.5 shrink-0 font-medium underline decoration-dotted underline-offset-2">
            更换
          </span>
        </>
      ) : (
        <>
          <span>未配置{label} Key</span>
          <span className="text-foreground ml-0.5 shrink-0 font-medium underline decoration-dotted underline-offset-2">
            去配置
          </span>
        </>
      )}
    </button>
  );
}
