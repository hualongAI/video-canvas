import { useEffect } from "react";
import { KeyRound } from "lucide-react";

import { credentialForActiveSession } from "@/components/credentials/generation-credential-badge";
import { cn } from "@/lib/utils";
import { useBillingStore } from "@/store/billing";
import { useHualongCredentialsStore } from "@/store/credentials";
import {
  KEY_USAGE_LABELS,
  useCurrentKeyUsage,
  useKeyDrawerStore,
} from "@/store/key-drawer";
import { useModelsStore } from "@/store/models";
import { currentSessionScope } from "@/utils/storage/user-id";

/** 金额统一两位小数，够看余额的变化；真正的额度以主站为准 */
const money = (value: number) => `$${value.toFixed(2)}`;

/**
 * 侧栏底部的计费卡：这一页在用的 Key、它的分组、华龙余额，右下角一个「管理」。
 * 和顶栏胶囊是同一份数据、同一个抽屉，区别只在这里一直看得见——
 * 用户不用先点开什么，就知道自己在花谁的钱。
 * 侧栏收起成图标栏时整块隐藏（塞不下），顶栏胶囊仍在。
 */
export function SidebarKeyCard() {
  const enabled = useBillingStore((state) => state.hualongBillingEnabled);
  const balance = useBillingStore((state) => state.balance);
  const balanceStatus = useBillingStore((state) => state.balanceStatus);
  const refreshBalance = useBillingStore((state) => state.refreshBalance);
  const view = useHualongCredentialsStore((state) => state.view);
  const status = useHualongCredentialsStore((state) => state.status);
  const sessionKey = useHualongCredentialsStore((state) => state.sessionKey);
  const invalidCredentials = useModelsStore((state) => state.invalidCredentials);
  const usage = useCurrentKeyUsage();
  const openDrawer = useKeyDrawerStore((state) => state.openDrawer);

  /** 进站时先把余额拉一次；失败就在卡上显示「—」，不阻塞任何操作 */
  useEffect(() => {
    if (enabled && balanceStatus === "idle") void refreshBalance();
  }, [enabled, balanceStatus, refreshBalance]);

  if (!enabled) return null;

  const label = KEY_USAGE_LABELS[usage];
  const credential =
    view && sessionKey
      ? credentialForActiveSession(view, sessionKey, currentSessionScope(), usage)
      : null;
  const loading = !credential && (status === "idle" || status === "loading");
  const invalid = credential ? Boolean(invalidCredentials[credential.id]) : false;
  const groups = credential?.groupNames.join("、") || "未分组";

  return (
    <div
      data-slot="sidebar-key-card"
      className="bg-card ring-chrome-border mb-2 hidden rounded-xl px-2.5 py-2 ring-1 group-data-[collapsible=icon]:hidden md:block"
    >
      <div className="flex items-center gap-1.5">
        <span className="text-muted-foreground font-mono text-xs tracking-[0.12em] uppercase">
          计费 Key
        </span>
        <span
          aria-hidden
          className={cn(
            "ml-auto size-1.5 shrink-0 rounded-full",
            invalid && "bg-destructive",
            !invalid && credential && "bg-status-success",
            !credential && "bg-muted-foreground/40",
          )}
        />
      </div>

      <button
        type="button"
        onClick={() => openDrawer(usage)}
        className="focus-visible:ring-ring/50 mt-1.5 block w-full min-w-0 rounded text-left outline-none focus-visible:ring-2"
      >
        <span className="flex items-center gap-1.5">
          <KeyRound className="text-muted-foreground size-3.5 shrink-0" strokeWidth={1.7} />
          <span className="truncate text-xs font-medium">
            {loading ? "正在读取…" : (credential?.name ?? `未配置${label} Key`)}
          </span>
        </span>
        <span className="text-muted-foreground mt-0.5 block truncate text-xs">
          {loading
            ? " "
            : credential
              ? `${groups} · ${label}`
              : "生成前需要先配置 Key"}
        </span>
      </button>

      <div className="mt-1.5 flex items-baseline justify-between gap-2">
        <span className="font-mono text-xs font-medium tabular-nums">
          {balance === null ? "—" : money(balance)}
        </span>
        <button
          type="button"
          onClick={() => openDrawer(usage)}
          className="text-primary focus-visible:ring-ring/50 rounded text-xs font-medium outline-none hover:underline focus-visible:ring-2"
        >
          管理
        </button>
      </div>
    </div>
  );
}
