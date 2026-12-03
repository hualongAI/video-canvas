import { create } from "zustand";

import { getAuthConfig } from "@/api/auth";
import { getHualongBalance } from "@/api/me";
import { registerErrorAction, registerMessageErrorAction } from "@/utils/requests/error-actions";
import { ApiError } from "@/utils/requests/request";
import { logout } from "@/utils/storage/session";

/** 华龙余额请求的状态 */
export type HualongBalanceStatus = "idle" | "loading" | "ready" | "error";

/** 华龙余额请求失败的类型 */
export type HualongBalanceErrorKind = "missing" | "revoked" | "unknown";

type BillingApi = {
  /** 公开登录与计费配置 */
  getAuthConfig: typeof getAuthConfig;
  /** 当前绑定账号的华龙余额 */
  getHualongBalance: typeof getHualongBalance;
};

type BillingState = {
  /** 配置读取状态 */
  configStatus: "idle" | "loading" | "ready" | "error";
  /** 是否使用华龙账户计费 */
  hualongBillingEnabled: boolean;
  /** 是否允许用华龙账号登录 */
  hualongAuthEnabled: boolean;
  /** 是否允许画布本地密码登录与注册 */
  localLoginEnabled: boolean;
  /** 华龙主站地址 */
  hualongSiteUrl: string;
  /** 当前画布账号是否已绑定华龙 */
  hualongBound: boolean;
  /** 华龙美元余额；未加载或不可用时为 null */
  balance: number | null;
  /** 余额加载状态 */
  balanceStatus: HualongBalanceStatus;
  /** 余额错误的后端原文 */
  balanceError: string | null;
  /** 余额错误分类 */
  balanceErrorKind: HualongBalanceErrorKind | null;
  /** 读取公开计费配置 */
  refreshConfig: () => Promise<void>;
  /** 同步 GET /me 返回的绑定状态 */
  setHualongBound: (bound: boolean) => void;
  /** 刷新华龙余额；未启用或未绑定时清空旧余额 */
  refreshBalance: () => Promise<void>;
};

const balanceErrorText = (error: unknown) =>
  error instanceof ApiError
    ? error.message
    : error instanceof Error
      ? error.message
      : "华龙余额加载失败";

const balanceErrorKind = (message: string): HualongBalanceErrorKind => {
  if (message.includes("尚未绑定华龙账号")) return "missing";
  if (message.includes("华龙密钥已失效") || message.includes("重新用华龙账号登录"))
    return "revoked";
  return "unknown";
};

/**
 * 创建华龙计费状态。接口可替换，便于验证配置、绑定和余额状态机。
 * @param overrides 测试时替换的接口
 * @returns 独立的 Zustand store
 */
export function createBillingStore(overrides: Partial<BillingApi> = {}) {
  const api: BillingApi = { getAuthConfig, getHualongBalance, ...overrides };
  let balanceInflight: Promise<void> | null = null;

  return create<BillingState>((set, get) => ({
    configStatus: "idle",
    hualongBillingEnabled: false,
    hualongAuthEnabled: false,
    localLoginEnabled: true,
    hualongSiteUrl: "",
    hualongBound: false,
    balance: null,
    balanceStatus: "idle",
    balanceError: null,
    balanceErrorKind: null,
    refreshConfig: async () => {
      set((state) => ({
        configStatus: state.configStatus === "ready" ? state.configStatus : "loading",
      }));
      try {
        const config = await api.getAuthConfig();
        const enabled = config.hualong_billing_enabled === true;
        set({
          configStatus: "ready",
          hualongBillingEnabled: enabled,
          hualongAuthEnabled: config.hualong_auth_enabled === true,
          localLoginEnabled: config.local_login_enabled !== false,
          hualongSiteUrl: config.hualong_site_url ?? "",
          ...(enabled
            ? {}
            : {
                balance: null,
                balanceStatus: "idle" as const,
                balanceError: null,
                balanceErrorKind: null,
              }),
        });
        if (get().hualongBillingEnabled && get().hualongBound) {
          void get().refreshBalance();
        }
      } catch {
        set({ configStatus: "error" });
      }
    },
    setHualongBound: (bound) => {
      set(
        bound
          ? { hualongBound: true }
          : {
              hualongBound: false,
              balance: null,
              balanceStatus: "idle",
              balanceError: null,
              balanceErrorKind: null,
            },
      );
      if (bound && get().hualongBillingEnabled) void get().refreshBalance();
    },
    refreshBalance: () => {
      if (!get().hualongBillingEnabled || !get().hualongBound) {
        set({
          balance: null,
          balanceStatus: "idle",
          balanceError: null,
          balanceErrorKind: null,
        });
        return Promise.resolve();
      }
      set({ balanceStatus: "loading" });
      balanceInflight ??= api
        .getHualongBalance()
        .then(({ balance }) => {
          set({
            balance,
            balanceStatus: "ready",
            balanceError: null,
            balanceErrorKind: null,
          });
        })
        .catch((error: unknown) => {
          const message = balanceErrorText(error);
          set({
            balance: null,
            balanceStatus: "error",
            balanceError: message,
            balanceErrorKind: balanceErrorKind(message),
          });
        })
        .finally(() => {
          balanceInflight = null;
        });
      return balanceInflight;
    },
  }));
}

/** 全站共用的计费模式 store */
export const useBillingStore = createBillingStore();

/** 后端错误码：华龙业务 Key 已失效（53011） */
const ERR_USER_GATEWAY_KEY_INVALID = 53011;

const manageHualongKeysAction = () => {
  if (!useBillingStore.getState().hualongBillingEnabled) return null;
  return {
    label: "管理 Key",
    onClick: () => window.location.assign("/profile?tab=keys"),
  };
};

registerErrorAction(ERR_USER_GATEWAY_KEY_INVALID, manageHualongKeysAction);

registerMessageErrorAction(
  (message) => message.includes("尚未绑定华龙账号"),
  () => {
    if (!useBillingStore.getState().hualongBillingEnabled) return null;
    return {
      label: "重新用华龙账号登录",
      onClick: () => void logout(),
    };
  },
);

registerMessageErrorAction(
  (message) => message.includes("华龙密钥已失效") || message.includes("重新用华龙账号登录"),
  manageHualongKeysAction,
);
