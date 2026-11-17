import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Logo } from "@/components/brand/logo";
import { hualongCallback } from "@/api/auth";
import { ApiError } from "@/utils/requests/request";
import { setToken } from "@/utils/storage/token";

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

  const exchange = useCallback(async () => {
    const code = params.get("code") ?? "";
    const state = params.get("state") ?? "";
    if (!code || !state) {
      setError("缺少授权参数，请重新发起登录。");
      return;
    }
    try {
      const result = await hualongCallback({ code, state });
      setToken(result.token, result.expire_at, result.role);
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
        <p className="text-on-stage-muted text-sm">正在完成华龙账号登录…</p>
      ) : (
        <div className="flex flex-col items-center gap-4">
          <p className="text-sm text-red-400">{error}</p>
          <Link to="/login" className="text-on-stage-muted hover:text-on-stage text-sm underline-offset-4 hover:underline">
            返回登录
          </Link>
        </div>
      )}
    </main>
  );
}
