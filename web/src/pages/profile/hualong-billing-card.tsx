import { useEffect, useState } from "react";
import { Link } from "react-router";
import NumberFlow from "@number-flow/react";
import { ExternalLink, KeyRound, RefreshCw, Wallet } from "lucide-react";

import { bindHualong } from "@/api/me";
import { Button } from "@/components/ui/button";
import { useBillingStore } from "@/store/billing";
import { logout } from "@/utils/storage/session";

/** 华龙计费卡的纯展示状态 */
export interface HualongBillingCardState {
  /** 是否处于华龙计费模式 */
  enabled: boolean;
  /** 当前画布账号是否已绑定 */
  bound: boolean;
  /** 华龙主站地址 */
  siteUrl: string;
  /** 美元余额 */
  balance: number | null;
  /** 余额状态 */
  balanceStatus: "idle" | "loading" | "ready" | "error";
  /** 余额错误原文 */
  error: string | null;
}

/**
 * 个人中心的华龙余额与绑定入口。
 * @param props 展示状态、刷新函数与授权页跳转函数
 */
export function HualongBillingCard({
  state,
  onRefresh,
  onAuthorize = (url) => window.location.assign(url),
}: {
  /** 不传时直接订阅全站计费 store */
  state?: HualongBillingCardState;
  /** 刷新华龙余额 */
  onRefresh?: () => void;
  /** 打开华龙授权页；测试可替换 */
  onAuthorize?: (url: string) => void;
}) {
  if (state)
    return <HualongBillingCardView state={state} onRefresh={onRefresh} onAuthorize={onAuthorize} />;
  return <ConnectedHualongBillingCard onAuthorize={onAuthorize} />;
}

function ConnectedHualongBillingCard({ onAuthorize }: { onAuthorize: (url: string) => void }) {
  const enabled = useBillingStore((store) => store.hualongBillingEnabled);
  const bound = useBillingStore((store) => store.hualongBound);
  const siteUrl = useBillingStore((store) => store.hualongSiteUrl);
  const balance = useBillingStore((store) => store.balance);
  const balanceStatus = useBillingStore((store) => store.balanceStatus);
  const error = useBillingStore((store) => store.balanceError);
  const refreshBalance = useBillingStore((store) => store.refreshBalance);
  useEffect(() => {
    if (enabled && bound) void refreshBalance();
  }, [bound, enabled, refreshBalance]);
  return (
    <HualongBillingCardView
      state={{ enabled, bound, siteUrl, balance, balanceStatus, error }}
      onRefresh={() => void refreshBalance()}
      onAuthorize={onAuthorize}
    />
  );
}

function HualongBillingCardView({
  state,
  onRefresh,
  onAuthorize,
}: {
  state: HualongBillingCardState;
  onRefresh?: () => void;
  onAuthorize: (url: string) => void;
}) {
  const [binding, setBinding] = useState(false);
  if (!state.enabled) return null;
  const missingHualongAccount = state.error?.includes("尚未绑定华龙账号") === true;

  const bind = async () => {
    if (binding) return;
    setBinding(true);
    try {
      const { authorize_url: url } = await bindHualong("video");
      onAuthorize(url);
    } finally {
      setBinding(false);
    }
  };

  return (
    <section className="bg-card ring-foreground/10 grid gap-4 rounded-xl p-5 ring-1">
      <div className="flex items-start gap-3">
        <span className="bg-credit/10 text-credit grid size-10 shrink-0 place-items-center rounded-full">
          <Wallet className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold">由华龙账户计费</h2>
          <p className="text-muted-foreground mt-0.5 text-xs">生成费用直接从华龙余额划扣</p>
        </div>
        {state.bound && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="刷新华龙余额"
            title="刷新华龙余额"
            disabled={state.balanceStatus === "loading"}
            onClick={onRefresh}
          >
            <RefreshCw className={state.balanceStatus === "loading" ? "animate-spin" : undefined} />
          </Button>
        )}
      </div>

      {state.bound ? (
        <>
          <div>
            <span className="text-muted-foreground text-xs">华龙余额</span>
            <div className="mt-1 font-mono text-3xl font-semibold tracking-tight tabular-nums">
              {state.balance === null ? (
                "—"
              ) : (
                <NumberFlow
                  value={state.balance}
                  format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
                />
              )}
            </div>
            <p className="text-muted-foreground mt-1 text-xs">美元额度</p>
          </div>
          {state.balanceStatus === "error" && state.error && (
            <p className="text-destructive text-sm">{state.error}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" nativeButton={false} render={<Link to="/profile?tab=keys" />}>
              <KeyRound />
              管理 Key
            </Button>
            {state.siteUrl && (
              <Button
                nativeButton={false}
                render={<a href={state.siteUrl} target="_blank" rel="noreferrer noopener" />}
              >
                去华龙充值
                <ExternalLink />
              </Button>
            )}
            {state.balanceStatus === "error" && missingHualongAccount && (
              <Button variant="outline" onClick={() => void logout()}>
                重新用华龙账号登录
              </Button>
            )}
          </div>
        </>
      ) : (
        <>
          <p className="text-muted-foreground text-sm">
            当前画布账号尚未绑定华龙账号，绑定后才能读取余额并通过华龙余额生成。
          </p>
          <Button className="justify-self-start" disabled={binding} onClick={() => void bind()}>
            <Wallet />
            {binding ? "正在前往华龙…" : "绑定华龙账号"}
          </Button>
        </>
      )}
    </section>
  );
}
