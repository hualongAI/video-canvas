import { useEffect } from "react";

import { refreshCredentialsOnForeground } from "@/utils/credentials/foreground";

const MIN_REFRESH_INTERVAL = 500;

/**
 * 页面重新获得焦点或从后台恢复时刷新凭据。
 * @param refresh 测试可替换的前台刷新操作
 */
export function useForegroundCredentialRefresh(
  refresh: () => Promise<unknown> = refreshCredentialsOnForeground,
) {
  useEffect(() => {
    let lastRefresh = 0;
    const onForeground = () => {
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - lastRefresh < MIN_REFRESH_INTERVAL) return;
      lastRefresh = now;
      void refresh();
    };

    window.addEventListener("focus", onForeground);
    document.addEventListener("visibilitychange", onForeground);
    return () => {
      window.removeEventListener("focus", onForeground);
      document.removeEventListener("visibilitychange", onForeground);
    };
  }, [refresh]);
}
