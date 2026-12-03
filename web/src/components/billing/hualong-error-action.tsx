import { Link } from "react-router";
import { ExternalLink, KeyRound, LogIn } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useBillingStore } from "@/store/billing";
import { isHualongAuthError, isHualongLowBalanceError } from "@/utils/billing/errors";
import { logout } from "@/utils/storage/session";

/**
 * 华龙计费错误后的恢复动作：余额不足去充值，未绑定则重新登录，Key 失效则管理 Key。
 * @param message 后端返回的原始错误
 * @param className 外层附加样式
 */
export function HualongErrorAction({
  message,
  className,
}: {
  message: string;
  className?: string;
}) {
  const enabled = useBillingStore((state) => state.hualongBillingEnabled);
  const siteUrl = useBillingStore((state) => state.hualongSiteUrl);
  if (!enabled) return null;
  if (isHualongAuthError(message)) {
    if (!message.includes("尚未绑定华龙账号")) {
      return (
        <Button
          variant="outline"
          size="xs"
          className={className}
          nativeButton={false}
          render={<Link to="/profile?tab=keys" />}
        >
          <KeyRound />
          管理 Key
        </Button>
      );
    }
    return (
      <Button variant="outline" size="xs" className={className} onClick={() => void logout()}>
        <LogIn />
        重新用华龙账号登录
      </Button>
    );
  }
  if (isHualongLowBalanceError(message) && siteUrl) {
    return (
      <Button
        variant="outline"
        size="xs"
        className={className}
        nativeButton={false}
        render={<a href={siteUrl} target="_blank" rel="noreferrer noopener" />}
      >
        <ExternalLink />
        去华龙充值
      </Button>
    );
  }
  return null;
}
