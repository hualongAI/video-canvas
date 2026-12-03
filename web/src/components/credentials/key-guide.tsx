import { useState } from "react";
import { KeyRound, X } from "lucide-react";

import { credentialForActiveSession } from "@/components/credentials/generation-credential-badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useBillingStore } from "@/store/billing";
import { useHualongCredentialsStore } from "@/store/credentials";
import { KEY_USAGE_LABELS, useKeyDrawerStore, type KeyUsage } from "@/store/key-drawer";
import { currentSessionScope } from "@/utils/storage/user-id";

/** 关掉后只在本次会话有效：下次打开还是不知道要配 Key，就该再提醒一次 */
const DISMISS_KEY = "hl.keyGuideDismissed";

/** 本次会话里关过没有；隐私模式下读不到就当没关过 */
function readDismissed(usage: KeyUsage) {
  try {
    const raw = globalThis.sessionStorage?.getItem(DISMISS_KEY);
    return raw === usage;
  } catch {
    return false;
  }
}

function markDismissed(usage: KeyUsage) {
  try {
    globalThis.sessionStorage?.setItem(DISMISS_KEY, usage);
  } catch {
    /** 存不进去：关掉这一下还是会消失，只是下次刷新又出现 */
  }
}

/**
 * 首次登录的 Key 引导条：只在该用途一把 Key 都没有时出现。
 * 不弹窗、不遮界面——用户可以先看看工作台长什么样，要走的时候再配。
 * 已配置、正在读、或本次会话里关过，都不渲染。
 * @param usage 当前用途；切到视频而视频没配时，提示文案跟着变
 */
export function KeyGuide({ usage }: { usage: KeyUsage }) {
  const enabled = useBillingStore((state) => state.hualongBillingEnabled);
  const view = useHualongCredentialsStore((state) => state.view);
  const status = useHualongCredentialsStore((state) => state.status);
  const sessionKey = useHualongCredentialsStore((state) => state.sessionKey);
  const openDrawer = useKeyDrawerStore((state) => state.openDrawer);
  const [dismissed, setDismissed] = useState(() => readDismissed(usage));

  if (!enabled) return null;
  /** 读完之前不闪一下再出现 */
  if (status === "idle" || status === "loading") return null;
  if (dismissed) return null;

  const credential =
    view && sessionKey
      ? credentialForActiveSession(view, sessionKey, currentSessionScope(), usage)
      : null;
  if (credential) return null;

  const label = KEY_USAGE_LABELS[usage];
  return (
    <div
      data-slot="key-guide"
      data-usage={usage}
      role="status"
      className={cn(
        "border-primary/25 from-primary/[0.07] to-card mb-3 flex items-center gap-3 rounded-xl border bg-gradient-to-b px-3.5 py-2.5",
      )}
    >
      <span className="bg-primary text-primary-foreground grid size-8 shrink-0 place-items-center rounded-lg">
        <KeyRound className="size-4" strokeWidth={1.8} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">
          还差一步：选一把{label} Key 就能开始生成
        </span>
        <span className="text-muted-foreground block text-xs">
          已有 Key 直接选，没有的话在抽屉里自动创建一把；费用仍从华龙余额扣除。
        </span>
      </span>
      <Button size="sm" onClick={() => openDrawer(usage)} className="shrink-0">
        配置 Key
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="今天先不配置"
        title="今天先不配置"
        className="text-muted-foreground shrink-0"
        onClick={() => {
          markDismissed(usage);
          setDismissed(true);
        }}
      >
        <X strokeWidth={1.7} />
      </Button>
    </div>
  );
}
