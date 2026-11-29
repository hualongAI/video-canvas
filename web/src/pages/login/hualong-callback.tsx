import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { Logo } from "@/components/brand/logo";
import { Button } from "@/components/ui/button";
import { hualongCallback, type LoginResponse } from "@/api/auth";
import { useMeStore } from "@/store/me";
import { ApiError } from "@/utils/requests/request";
import { logout } from "@/utils/storage/session";
import { getToken, setToken } from "@/utils/storage/token";

type ExchangeDependencies = {
  /** 回调开始前浏览器里是否已有画布会话 */
  hasSession: () => boolean;
  /** 向画布后端兑换华龙授权 */
  exchange: typeof hualongCallback;
  /** 写入新会话；绑定模式下不写 */
  saveSession: (response: LoginResponse) => void;
  /** 重拉当前用户，同步 hualong_bound */
  refreshMe: () => Promise<unknown>;
};

/**
 * 完成华龙回调。登录模式写入新会话；绑定模式必须保留当前画布会话。
 * @param data 回调中的一次性 code 与 state
 * @param overrides 测试时替换的会话操作
 * @returns 本次是否在为现有账号完成绑定
 */
export async function exchangeHualongCallback(
  data: { code: string; state: string },
  overrides: Partial<ExchangeDependencies> = {},
) {
  const deps: ExchangeDependencies = {
    hasSession: () => !!getToken(),
    exchange: hualongCallback,
    saveSession: (response) => setToken(response.token, response.expire_at, response.role),
    refreshMe: () => useMeStore.getState().fetchMe(),
    ...overrides,
  };
  const linkMode = deps.hasSession();
  const response = await deps.exchange(data);
  if (!linkMode) deps.saveSession(response);
  await deps.refreshMe();
  return { linkMode, response };
}

/**
 * 华龙账号登录回调页（/login/hualong?code=…&state=…）：
 * 网关授权页带着一次性 code 回跳到这里，页面把 code 交给画布后端，
 * 后端兑换身份、代开网关密钥并直接发画布会话；成功后进首页。
 */
export function HualongCallback() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const started = useRef(false);
  const [linkMode] = useState(() => !!getToken());

  const exchange = useCallback(async () => {
    const code = params.get("code") ?? "";
    const state = params.get("state") ?? "";
    if (!code || !state) {
      setError("缺少授权参数，请重新发起登录。");
      return;
    }
    try {
      await exchangeHualongCallback({ code, state });
      navigate("/", { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "华龙账号登录失败，请重试。");
    }
  }, [params, navigate]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void exchange();
  }, [exchange]);

  return (
    <main className="bg-stage text-on-stage flex min-h-svh flex-col items-center justify-center gap-6 px-4">
      <div className="flex items-center gap-2.5 text-lg font-semibold tracking-wide">
        <Logo size={32} bright />
        华龙
      </div>
      {!error ? (
        <p className="text-on-stage-muted text-sm">
          {linkMode ? "正在绑定华龙账号…" : "正在完成华龙账号登录…"}
        </p>
      ) : (
        <div className="flex flex-col items-center gap-4">
          <p className="text-sm text-red-400">{error}</p>
          <Button variant="outline" onClick={() => void logout()}>
            重新登录
          </Button>
        </div>
      )}
    </main>
  );
}
