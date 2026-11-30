import { create } from "zustand";

import { getModels } from "@/api/model";
import type { ModelInfo } from "@/api/model/type";

export type ModelsEntry = {
  status: "idle" | "loading" | "ready" | "error";
  models: ModelInfo[];
  loadedAt: number;
};

const EMPTY: ModelsEntry = { status: "idle", models: [], loadedAt: 0 };

/** 清单缓存多久后允许后台刷新 */
export const MODELS_TTL = 5 * 60 * 1000;

type ModelsState = {
  /** 按模型类型缓存的清单 */
  byKind: Record<string, ModelsEntry>;
  /** 加载某种类的模型清单；缓存新鲜时不发请求，force 强制刷新 */
  load: (kind: string, force?: boolean) => Promise<void>;
  /** 强制刷新已经加载过的全部模型类型；返回是否全部成功，切换计费 Key 后使用 */
  reloadAll: () => Promise<boolean>;
};

type InflightEntry = {
  /** 请求所属的缓存代际 */
  generation: number;
  /** 当前代际下该类型的请求 */
  promise: Promise<void>;
};

const inflight = new Map<string, InflightEntry>();
let generation = 0;

export const useModelsStore = create<ModelsState>((set, get) => {
  const startLoad = (kind: string, force: boolean, replaceOnError: boolean) => {
    const current = get().byKind[kind] ?? EMPTY;
    const fresh = current.status === "ready" && Date.now() - current.loadedAt < MODELS_TTL;
    if (!force && fresh) return Promise.resolve();
    const pending = inflight.get(kind);
    if (pending?.generation === generation) return pending.promise;

    // 已有清单时后台刷新不切回 loading，免得节点闪一下「加载中」
    if (replaceOnError || current.status !== "ready") {
      set({
        byKind: {
          ...get().byKind,
          [kind]: { status: "loading", models: [], loadedAt: 0 },
        },
      });
    }
    const requestGeneration = generation;
    const entry = { generation: requestGeneration, promise: Promise.resolve() };
    const task = getModels(kind)
      .then((models) =>
        requestGeneration === generation
          ? set({
              byKind: {
                ...get().byKind,
                [kind]: { status: "ready", models, loadedAt: Date.now() },
              },
            })
          : undefined,
      )
      .catch(() => {
        if (requestGeneration !== generation) return;
        const latest = get().byKind[kind] ?? EMPTY;
        // 同 Key 的后台刷新失败保留旧清单；切换 Key 的替换刷新失败必须清空，
        // 否则旧 Key 有权限的模型会继续显示。
        set({
          byKind: {
            ...get().byKind,
            [kind]: {
              status: replaceOnError || latest.models.length === 0 ? "error" : "ready",
              models: replaceOnError ? [] : latest.models,
              loadedAt: replaceOnError ? 0 : latest.loadedAt,
            },
          },
        });
      })
      .finally(() => {
        if (inflight.get(kind) === entry) inflight.delete(kind);
      });
    entry.promise = task;
    inflight.set(kind, entry);
    return task;
  };

  return {
    byKind: {},

    load: (kind, force = false) => startLoad(kind, force, false),

    reloadAll: () => {
      const kinds = Object.keys(get().byKind);
      generation += 1;
      inflight.clear();
      set({
        byKind: Object.fromEntries(
          kinds.map((kind) => [kind, { status: "loading", models: [], loadedAt: 0 }]),
        ),
      });
      return Promise.all(kinds.map((kind) => startLoad(kind, true, true))).then(() =>
        kinds.every((kind) => get().byKind[kind]?.status === "ready"),
      );
    },
  };
});
