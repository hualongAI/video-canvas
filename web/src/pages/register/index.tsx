import { useEffect } from "react";
import { useNavigate } from "react-router";

import { getAuthConfig } from "@/api/auth";
import { Logo } from "@/components/brand/logo";

/**
 * 注册兼容入口：保留 /register 老链接，并把用户送到现有的登录页注册视图。
 * 本地登录关闭时只回到 /login。
 */
export default function RegisterPage() {
  const navigate = useNavigate();

  useEffect(() => {
    let alive = true;
    getAuthConfig()
      .then((config) => {
        if (!alive) return;
        const target = config.local_login_enabled === false ? "/login" : "/login?tab=register";
        navigate(target, { replace: true });
      })
      .catch(() => {
        if (alive) navigate("/login", { replace: true });
      });
    return () => {
      alive = false;
    };
  }, [navigate]);

  return (
    <main className="bg-stage text-on-stage flex min-h-svh items-center justify-center">
      <div className="flex items-center gap-2.5 text-lg font-semibold tracking-wide">
        <Logo size={32} bright />
        华龙
      </div>
    </main>
  );
}
