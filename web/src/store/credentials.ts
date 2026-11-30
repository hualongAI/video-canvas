import { create } from "zustand";

import {
  deleteHualongCredential,
  getHualongCredentials,
  setHualongDefaultCredential,
} from "@/api/credentials";
import type {
  CredentialUsage,
  HualongCredential,
  HualongCredentialsView,
} from "@/api/credentials/type";
import { currentSessionScope } from "@/utils/storage/user-id";

/** 凭据集合的加载状态 */
export type HualongCredentialsStatus = "idle" | "loading" | "ready" | "error";

type HualongCredentialsApi = {
  /** GET /me/hualong/credentials */
  getCredentials: typeof getHualongCredentials;
  /** PUT /me/hualong/credentials/defaults */
  setDefaultCredential: typeof setHualongDefaultCredential;
  /** DELETE /me/hualong/credentials/:id */
  deleteCredential: typeof deleteHualongCredential;
};

type HualongCredentialsState = {
  /** 当前用户保存的凭据与用途默认值；刷新失败时保留上一次成功值 */
  view: HualongCredentialsView | null;
  /** 凭据集合的加载状态 */
  status: HualongCredentialsStatus;
  /** 当前凭据所属的登录态；用于防止换账号时沿用旧视图 */
  sessionKey: string | null;
  /** 拉取凭据；force 会开启新代际，旧请求不能覆盖新用户或新标签页的结果 */
  fetch: (force?: boolean) => Promise<boolean>;
  /** 设置某用途默认 Key；失败返回 false，全局请求层负责提示 */
  setDefault: (usage: CredentialUsage, credentialId: string) => Promise<boolean>;
  /** 仅移除画布引用；失败返回 false，全局请求层负责提示 */
  remove: (credentialId: string) => Promise<boolean>;
  /** 清空当前账号的单例数据并终止在途请求的代际 */
  clear: () => void;
};

/**
 * 创建华龙凭据 store。
 * @param overrides 测试时替换接口
 * @returns 独立的 Zustand store
 */
export function createHualongCredentialsStore(overrides: Partial<HualongCredentialsApi> = {}) {
  const api: HualongCredentialsApi = {
    getCredentials: getHualongCredentials,
    setDefaultCredential: setHualongDefaultCredential,
    deleteCredential: deleteHualongCredential,
    ...overrides,
  };
  let generation = 0;
  let inflight: { generation: number; promise: Promise<boolean> } | null = null;

  return create<HualongCredentialsState>((set) => ({
    view: null,
    status: "idle",
    sessionKey: null,
    fetch: (force = false) => {
      if (!force && inflight?.generation === generation) return inflight.promise;
      generation += 1;
      const requestGeneration = generation;
      const requestSessionKey = currentSessionScope();

      set((state) =>
        state.sessionKey === requestSessionKey
          ? { status: state.view ? state.status : "loading" }
          : { view: null, status: "loading", sessionKey: requestSessionKey },
      );
      const promise = api
        .getCredentials()
        .then((view) => {
          if (requestGeneration !== generation || requestSessionKey !== currentSessionScope()) {
            return false;
          }
          set({ view, status: "ready", sessionKey: requestSessionKey });
          return true;
        })
        .catch(() => {
          if (requestGeneration === generation) set({ status: "error" });
          return false;
        });
      const entry = { generation: requestGeneration, promise };
      inflight = entry;
      void promise.finally(() => {
        if (inflight === entry) inflight = null;
      });
      return promise;
    },
    setDefault: async (usage, credentialId) => {
      generation += 1;
      inflight = null;
      const requestGeneration = generation;
      const requestSessionKey = currentSessionScope();
      try {
        const view = await api.setDefaultCredential(usage, credentialId);
        if (requestGeneration !== generation || requestSessionKey !== currentSessionScope()) {
          return false;
        }
        set({ view, status: "ready", sessionKey: requestSessionKey });
        return true;
      } catch {
        return false;
      }
    },
    remove: async (credentialId) => {
      generation += 1;
      inflight = null;
      const requestGeneration = generation;
      const requestSessionKey = currentSessionScope();
      try {
        const view = await api.deleteCredential(credentialId);
        if (requestGeneration !== generation || requestSessionKey !== currentSessionScope()) {
          return false;
        }
        set({ view, status: "ready", sessionKey: requestSessionKey });
        return true;
      } catch {
        return false;
      }
    },
    clear: () => {
      generation += 1;
      inflight = null;
      set({ view: null, status: "idle", sessionKey: null });
    },
  }));
}

/** 全站共用的华龙凭据 store */
export const useHualongCredentialsStore = createHualongCredentialsStore();

/**
 * 查某用途当前默认凭据。
 * @param view 凭据视图；未加载时为 null
 * @param usage 创作用途
 * @returns 默认凭据；未配置或引用已失效时为 null
 */
export const defaultCredentialFor = (
  view: HualongCredentialsView | null,
  usage: CredentialUsage,
) => {
  const id = view?.defaults[usage] ?? null;
  return id ? (view?.credentials.find((item) => item.id === id) ?? null) : null;
};

/**
 * 判断凭据是否允许用于某用途。
 * @param credential 凭据引用
 * @param usage 创作用途
 * @returns 是否允许使用
 */
export const credentialSupportsUsage = (credential: HualongCredential, usage: CredentialUsage) =>
  credential.usages.includes(usage);
