import { create } from "zustand";

import { deleteAvatar, getMe, patchMe, uploadAvatar } from "@/api/me";
import type { MeDto } from "@/api/me/type";
import { useBillingStore } from "@/store/billing";

/** 当前用户资料的加载状态 */
export type MeStatus = "idle" | "loading" | "ready" | "error";

/** store 依赖的接口，测试里可替换 */
type MeApi = {
  /** GET /me */
  getMe: typeof getMe;
  /** PATCH /me */
  patchMe: typeof patchMe;
  /** POST /me/avatar */
  uploadAvatar: typeof uploadAvatar;
  /** DELETE /me/avatar */
  deleteAvatar: typeof deleteAvatar;
};

type MeState = {
  /** 当前用户资料；未加载时为 null */
  me: MeDto | null;
  /** 加载状态；失败时保留上一次成功的 me */
  status: MeStatus;
  /**
   * 拉最新资料：登录后进入应用和启动时各拉一次；普通调用复用同代际请求，
   * force 会开启新代际，避免登录切换账号时复用旧用户的在途请求。
   */
  fetchMe: (force?: boolean) => Promise<boolean>;
  /** 用接口返回的新资料替换，侧栏、画布右上角、身份卡同步刷新 */
  setMe: (me: MeDto) => void;
  /** 改昵称；失败抛 ApiError，全局 toast 已由拦截器弹出 */
  updateNickname: (nickname: string) => Promise<void>;
  /** 上传裁剪好的头像 */
  updateAvatar: (file: Blob, fileName: string) => Promise<void>;
  /** 移除头像，恢复首字母头像 */
  removeAvatar: () => Promise<void>;
};

/**
 * 创建当前用户 store。改密码不需要重新拉取：资料没变，令牌由 setToken 续上
 * @param overrides 替换部分接口（测试用）
 */
export function createMeStore(overrides: Partial<MeApi> = {}) {
  const api: MeApi = { getMe, patchMe, uploadAvatar, deleteAvatar, ...overrides };
  let generation = 0;
  let inflight: { generation: number; promise: Promise<boolean> } | null = null;

  return create<MeState>((set) => ({
    me: null,
    status: "idle",
    fetchMe: (force = false) => {
      if (force) generation += 1;
      const requestGeneration = generation;
      if (!force && inflight?.generation === requestGeneration) return inflight.promise;

      const promise = (async () => {
        set((state) => ({ status: state.me ? state.status : "loading" }));
        try {
          const me = await api.getMe();
          if (requestGeneration !== generation) return false;
          set({ me, status: "ready" });
          useBillingStore.getState().setHualongBound(me.hualongBound);
          return true;
        } catch {
          if (requestGeneration === generation) set({ status: "error" });
          return false;
        }
      })();
      const entry = { generation: requestGeneration, promise };
      inflight = entry;
      void promise.finally(() => {
        if (inflight === entry) inflight = null;
      });
      return promise;
    },
    setMe: (me) => {
      set({ me, status: "ready" });
      useBillingStore.getState().setHualongBound(me.hualongBound);
    },
    updateNickname: async (nickname) => {
      set({ me: await api.patchMe({ nickname }), status: "ready" });
    },
    updateAvatar: async (file, fileName) => {
      set({ me: await api.uploadAvatar(file, fileName), status: "ready" });
    },
    removeAvatar: async () => {
      set({ me: await api.deleteAvatar(), status: "ready" });
    },
  }));
}

/** 全站共用的当前用户 store */
export const useMeStore = createMeStore();
