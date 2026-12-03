import { useEffect, useMemo } from "react";
import NumberFlow from "@number-flow/react";
import { useNavigate } from "react-router";
import {
  ExternalLink,
  Keyboard,
  LogOut,
  Monitor,
  Moon,
  MoreHorizontal,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sparkle,
  Sun,
  User,
  Wallet,
} from "lucide-react";

import {
  ChromeButton,
  ChromePill,
  ChromeSeparator,
  ChromeTooltip,
} from "@/components/canvas/chrome/chrome";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { UserAvatar } from "@/components/user-avatar";
import type { ThemeSetting } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/store";
import { openPaymentStore } from "@/components/payment/payment-dialog";
import { Button } from "@/components/ui/button";
import { useBillingStore, type HualongBalanceErrorKind } from "@/store/billing";
import { useCreditsStore } from "@/store/credits";
import { useHasPendingOrder, usePaymentEnabled } from "@/store/payment";
import { useMeStore } from "@/store/me";
import { useWsStore, type ConnectionState } from "@/store/ws";
import { canEnterAdmin } from "@/utils/admin/role";
import { displayName } from "@/utils/profile/profile-rules";
import { logout } from "@/utils/storage/session";
import { getRole, getToken } from "@/utils/storage/token";

const THEMES: { value: ThemeSetting; label: string; icon: typeof Sun }[] = [
  { value: "system", label: "跟随系统", icon: Monitor },
  { value: "dark", label: "深色", icon: Moon },
  { value: "light", label: "浅色", icon: Sun },
];

const WS_TEXT: Record<ConnectionState, string> = {
  idle: "实时进度未连接",
  connecting: "正在连接实时进度",
  connected: "实时进度已连接",
  reconnecting: "实时进度已断开，正在重连",
  closed: "实时进度已断开",
};

/**
 * 从登录令牌里读出用户名，读不出就返回 null（令牌是不透明串时）。
 * 只在 /me 资料还没拉到时兜底，正常显示用 me.nickname || me.username
 */
export function useUsername() {
  return useMemo(() => {
    try {
      const payload = getToken()?.split(".")[1];
      if (!payload) return null;
      const json = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
      const name = json.username ?? json.name ?? json.sub;
      return typeof name === "string" && name ? name : null;
    } catch {
      return null;
    }
  }, []);
}

/** 当前账号能否进入管理后台：读登录时存下的角色，普通用户不显示入口 */
export function useCanEnterAdmin() {
  return useMemo(() => canEnterAdmin(getRole()), []);
}

/**
 * 积分模式的按钮内容，拆成纯展示便于验证两种计费模式。
 * @param credits 画布积分
 * @param connection 实时进度连接状态
 * @param showPendingDot 是否显示待支付订单圆点
 */
export function CreditsFaceView({
  credits,
  connection,
  showPendingDot,
}: {
  credits: { available: number } | null;
  connection: ConnectionState;
  showPendingDot: boolean;
}) {
  const down = connection === "reconnecting" || connection === "closed";
  const pending = connection === "connecting" || connection === "idle";
  return (
    <>
      <span
        title={WS_TEXT[connection]}
        className={cn(
          "size-1.5 rounded-full",
          down
            ? "bg-status-warning ring-status-warning/20 animate-pulse ring-3"
            : pending
              ? "bg-muted-foreground/50"
              : "bg-status-success ring-status-success/15 ring-3",
        )}
      />
      <Sparkle className="fill-credit text-credit size-4.5!" strokeWidth={0} />
      {credits ? (
        <NumberFlow value={credits.available} className="tabular-nums" />
      ) : (
        <span className="text-muted-foreground">—</span>
      )}
      {showPendingDot ? (
        <span
          title="有一笔待支付的充值订单"
          className="bg-status-warning border-background absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2"
        />
      ) : null}
    </>
  );
}

/** 积分按钮里接 store 的一层 */
function CreditsFace({ showPendingDot }: { showPendingDot: boolean }) {
  const credits = useCreditsStore((state) => state.credits);
  const connection = useWsStore((state) => state.connection);
  return (
    <CreditsFaceView credits={credits} connection={connection} showPendingDot={showPendingDot} />
  );
}

/** 积分按钮的公共样式 */
const CREDITS_BUTTON_CLASS =
  "text-foreground relative h-9 gap-2 pr-3 pl-2.5 font-mono text-sm font-semibold";

const HUALONG_BUTTON_CLASS = "text-foreground relative h-9 gap-2 pr-3 pl-2.5 text-sm font-semibold";

const formatDollar = (value: number) =>
  `$${value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

/**
 * 华龙计费模式的余额按钮内容。
 * @param bound 当前画布账号是否已绑定华龙
 * @param balance 华龙美元余额
 * @param loading 余额是否正在加载
 */
export function HualongBalanceFaceView({
  bound,
  balance,
  loading,
}: {
  bound: boolean;
  balance: number | null;
  loading: boolean;
}) {
  const balanceText = balance === null ? "—" : formatDollar(balance);
  return (
    <>
      <Wallet className="text-credit size-4.5!" />
      <span>{bound ? "华龙余额" : "华龙账户未绑定"}</span>
      {bound && (
        <span className="font-mono tabular-nums">
          {loading && balance === null ? "…" : balanceText}
        </span>
      )}
    </>
  );
}

/** 华龙计费入口：余额、刷新、充值和绑定/重新登录状态都集中在这里 */
function HualongBalanceMenu() {
  const navigate = useNavigate();
  const enabled = useBillingStore((state) => state.hualongBillingEnabled);
  const bound = useBillingStore((state) => state.hualongBound);
  const siteUrl = useBillingStore((state) => state.hualongSiteUrl);
  const balance = useBillingStore((state) => state.balance);
  const status = useBillingStore((state) => state.balanceStatus);
  const error = useBillingStore((state) => state.balanceError);
  const errorKind = useBillingStore((state) => state.balanceErrorKind);
  const refreshBalance = useBillingStore((state) => state.refreshBalance);

  useEffect(() => {
    if (enabled && bound) void refreshBalance();
  }, [bound, enabled, refreshBalance]);

  if (!enabled) return null;

  const unavailable = !bound || status === "error";
  return (
    <>
      <Popover>
        <PopoverTrigger
          render={
            <ChromeButton
              aria-label={
                bound
                  ? `华龙余额，${balance === null ? "余额不可用" : formatDollar(balance)}`
                  : "华龙余额，尚未绑定"
              }
              className={HUALONG_BUTTON_CLASS}
            >
              <HualongBalanceFaceView
                bound={bound}
                balance={balance}
                loading={status === "loading"}
              />
            </ChromeButton>
          }
        />
        <PopoverContent align="end" sideOffset={10} className="w-72 gap-0 rounded-xl p-0">
          <div className="flex items-baseline gap-2 px-4 pt-4 pb-3">
            {bound ? (
              <>
                <span className="font-mono text-2xl font-semibold tabular-nums">
                  {balance === null ? "—" : <NumberFlow value={balance} />}
                </span>
                <span className="text-muted-foreground text-xs">华龙余额 · 美元</span>
              </>
            ) : (
              <span className="text-sm font-medium">绑定华龙账号后即可查询余额</span>
            )}
          </div>
          {unavailable && (
            <p className="border-border text-destructive border-t px-4 py-3 text-xs">
              {bound ? error || "华龙余额暂时不可用" : "当前画布账号尚未绑定华龙账号。"}
            </p>
          )}
          <div className="border-border flex flex-wrap gap-2 border-t px-4 py-3">
            {bound ? (
              <Button
                variant="outline"
                size="sm"
                disabled={status === "loading"}
                onClick={() => void refreshBalance()}
              >
                <RefreshCw className={status === "loading" ? "animate-spin" : undefined} />
                刷新
              </Button>
            ) : (
              <Button size="sm" onClick={() => navigate("/profile?tab=credits")}>
                绑定华龙账号
              </Button>
            )}
            {bound && status === "error" && (
              <HualongBalanceErrorActions
                kind={errorKind}
                onManageKeys={() => navigate("/profile?tab=keys")}
                onRelogin={() => void logout()}
              />
            )}
            {siteUrl && (
              <Button
                variant="outline"
                size="sm"
                nativeButton={false}
                render={<a href={siteUrl} target="_blank" rel="noreferrer noopener" />}
              >
                去华龙充值
                <ExternalLink />
              </Button>
            )}
          </div>
          {errorKind === "unknown" && <span className="sr-only">{error}</span>}
        </PopoverContent>
      </Popover>
      <ChromeTooltip label="刷新华龙余额" side="bottom">
        <ChromeButton
          aria-label="刷新华龙余额"
          className="size-9 min-w-9 px-0"
          disabled={!bound || status === "loading"}
          onClick={() => void refreshBalance()}
        >
          <RefreshCw className={cn("size-4", status === "loading" && "animate-spin")} />
        </ChromeButton>
      </ChromeTooltip>
      {siteUrl && (
        <Button
          variant="ghost"
          size="sm"
          nativeButton={false}
          title="去华龙充值"
          className="h-9 rounded-full px-2.5"
          render={<a href={siteUrl} target="_blank" rel="noreferrer noopener" />}
        >
          充值
          <ExternalLink />
        </Button>
      )}
    </>
  );
}

/**
 * 华龙余额错误在弹层中的恢复动作。
 * @param kind 余额错误分类
 * @param onManageKeys 打开统一 Key 管理页
 * @param onRelogin 退出当前会话并重新登录
 */
export function HualongBalanceErrorActions({
  kind,
  onManageKeys,
  onRelogin,
}: {
  kind: HualongBalanceErrorKind | null;
  onManageKeys: () => void;
  onRelogin: () => void;
}) {
  if (kind === "revoked") {
    return (
      <Button variant="outline" size="sm" onClick={onManageKeys}>
        管理 Key
      </Button>
    );
  }
  if (kind === "missing") {
    return (
      <Button variant="outline" size="sm" onClick={onRelogin}>
        重新用华龙账号登录
      </Button>
    );
  }
  return null;
}

/**
 * 积分菜单（不带胶囊）：放进任意 ChromePill 里用。
 * 支付功能开启时，点它直接打开积分商城（余额、冻结信息在商城顶部）；没开启时保持原来的余额小卡片。
 */
export function CreditsMenu() {
  const hualongBillingEnabled = useBillingStore((state) => state.hualongBillingEnabled);
  const payEnabled = usePaymentEnabled();
  const hasPending = useHasPendingOrder();
  const credits = useCreditsStore((state) => state.credits);
  const refresh = useCreditsStore((state) => state.refresh);
  const connection = useWsStore((state) => state.connection);
  const down = connection === "reconnecting" || connection === "closed";

  if (hualongBillingEnabled) return <HualongBalanceMenu />;

  if (payEnabled) {
    return (
      <ChromeButton
        aria-label={`积分，点击进入积分商城，${WS_TEXT[connection]}`}
        className={CREDITS_BUTTON_CLASS}
        onClick={() => openPaymentStore()}
      >
        <CreditsFace showPendingDot={hasPending} />
      </ChromeButton>
    );
  }

  return (
    <Popover onOpenChange={(open) => open && void refresh()}>
      <PopoverTrigger
        render={
          <ChromeButton
            aria-label={`积分，${WS_TEXT[connection]}`}
            className={CREDITS_BUTTON_CLASS}
          >
            <CreditsFace showPendingDot={false} />
          </ChromeButton>
        }
      />
      <PopoverContent align="end" sideOffset={10} className="w-64 gap-0 rounded-xl p-0">
        <div className="flex items-baseline gap-2 px-4 pt-4 pb-3">
          <span className="font-mono text-2xl font-semibold tabular-nums">
            {credits ? <NumberFlow value={credits.available} /> : "—"}
          </span>
          <span className="text-muted-foreground text-xs">可用积分</span>
        </div>
        <dl className="border-border grid grid-cols-[1fr_auto] gap-y-2 border-t px-4 py-3 text-xs">
          <dt className="text-muted-foreground">总余额</dt>
          <dd className="font-mono tabular-nums">{credits?.balance ?? "—"}</dd>
          <dt className="text-muted-foreground">生成中冻结</dt>
          <dd className="font-mono tabular-nums">{credits?.frozen ?? "—"}</dd>
        </dl>
        <p
          className={cn(
            "border-border flex items-center gap-2 border-t px-4 py-2.5 text-xs",
            down ? "text-status-warning" : "text-muted-foreground",
          )}
        >
          {WS_TEXT[connection]}
        </p>
      </PopoverContent>
    </Popover>
  );
}

/** 积分胶囊：只有积分一个按钮，首页顶栏用；画布右上角把积分和头像合在一个胶囊里 */
export function CreditsPill() {
  return (
    <ChromePill>
      <CreditsMenu />
    </ChromePill>
  );
}

/** 右上角：更多菜单、积分、账户 */
export function TopRightBar({
  onOpenSettings,
  onOpenShortcuts,
}: {
  onOpenSettings: () => void;
  onOpenShortcuts: () => void;
}) {
  const navigate = useNavigate();
  const theme = useSettingsStore((state) => state.theme);
  const updateSettings = useSettingsStore((state) => state.updateSettings);
  const tokenUsername = useUsername();
  const me = useMeStore((state) => state.me);
  const username = displayName(me) || tokenUsername;
  const showAdmin = useCanEnterAdmin();

  return (
    <>
      <ChromePill>
        <DropdownMenu modal={false}>
          <ChromeTooltip label="更多" side="bottom">
            <DropdownMenuTrigger render={<ChromeButton aria-label="更多" />}>
              <MoreHorizontal />
            </DropdownMenuTrigger>
          </ChromeTooltip>
          <DropdownMenuContent align="end" sideOffset={10} className="w-56">
            <DropdownMenuItem onClick={onOpenSettings}>
              <Settings />
              设置
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onOpenShortcuts}>
              <Keyboard />
              快捷键
              <DropdownMenuShortcut>?</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                {theme === "light" ? <Sun /> : theme === "dark" ? <Moon /> : <Monitor />}
                主题
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-40">
                <DropdownMenuRadioGroup
                  value={theme}
                  onValueChange={(value) => updateSettings("theme", value as ThemeSetting)}
                >
                  {THEMES.map((item) => (
                    <DropdownMenuRadioItem key={item.value} value={item.value}>
                      <item.icon />
                      {item.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>
      </ChromePill>

      {/* 积分和头像合在一个胶囊里，头像 32px，比原来的 40px 小一圈，不抢积分的视线（设计稿 6.15） */}
      <ChromePill>
        <CreditsMenu />
        <ChromeSeparator />
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger
            render={<ChromeButton aria-label="账户" className="size-9 min-w-9 px-0" />}
          >
            {me ? (
              <UserAvatar userId={me.id} name={username ?? ""} src={me.avatarUrl} size={32} />
            ) : (
              <span className="bg-muted-foreground grid size-8 place-items-center rounded-full text-sm font-semibold text-white uppercase">
                {username?.slice(0, 1) ?? "我"}
              </span>
            )}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={10} className="w-52">
            {username && (
              <DropdownMenuGroup>
                <DropdownMenuLabel className="truncate">{username}</DropdownMenuLabel>
              </DropdownMenuGroup>
            )}
            <DropdownMenuItem onClick={() => navigate("/profile")}>
              <User />
              个人中心
            </DropdownMenuItem>
            {showAdmin && (
              <DropdownMenuItem onClick={() => navigate("/admin/ai")}>
                <ShieldCheck />
                管理后台
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={logout}>
              <LogOut />
              退出登录
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </ChromePill>
    </>
  );
}
