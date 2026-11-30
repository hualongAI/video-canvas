import { create } from "zustand";

import type { CredentialUsage } from "@/api/credentials/type";
import { getModels } from "@/api/model";
import type { ModelInfo } from "@/api/model/type";
import { useHualongCredentialsStore } from "@/store/credentials";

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
  /** 切换某用途凭据，只替换该用途的模型清单 */
  replaceUsageCredential: (usage: CredentialUsage, credentialId: string | null) => Promise<boolean>;
  /** 凭据刷新完成后，按当前默认值重新加载该用途的模型清单 */
  reloadUsage: (usage: CredentialUsage) => Promise<boolean>;
};

type InflightEntry = {
  /** 请求所属的缓存代际 */
  generation: number;
  /** 当前代际下该类型的请求 */
  promise: Promise<boolean>;
};

const inflight = new Map<string, InflightEntry>();
const generations = new Map<string, number>();
const activeScopes = new Map<string, string>();

/** 凭据用途对应后端模型类型 */
export const modelKindForUsage = (usage: CredentialUsage) =>
  usage === "image" ? "image" : usage === "video" ? "video" : "text";

/** 后端模型类型对应凭据用途；音频等旧类型没有用途 */
export const usageForModelKind = (kind: string): CredentialUsage | null =>
  kind === "image" ? "image" : kind === "video" ? "video" : kind === "text" ? "text" : null;

const generationOf = (kind: string) => generations.get(kind) ?? 0;
const scopeOf = (kind: string, credentialId: string | null) =>
  `${kind}:${credentialId ?? "default"}`;

export const useModelsStore = create<ModelsState>((set, get) => {
  const startLoad = (
    kind: string,
    force: boolean,
    replaceOnError: boolean,
    credentialOverride?: string | null,
  ): Promise<boolean> => {
    const usage = usageForModelKind(kind);
    const credentialId =
      credentialOverride !== undefined
        ? credentialOverride
        : usage
          ? (useHualongCredentialsStore.getState().view?.defaults[usage] ?? null)
          : null;
    const scope = scopeOf(kind, credentialId);
    const scopeChanged = (activeScopes.get(kind) ?? scope) !== scope;
    if (scopeChanged) {
      generations.set(kind, generationOf(kind) + 1);
      inflight.delete(kind);
    }
    activeScopes.set(kind, scope);
    const current = get().byKind[kind] ?? EMPTY;
    const fresh = current.status === "ready" && Date.now() - current.loadedAt < MODELS_TTL;
    if (!force && !scopeChanged && fresh) return Promise.resolve(true);
    const pending = inflight.get(kind);
    if (pending?.generation === generationOf(kind)) return pending.promise;

    // 已有清单时后台刷新不切回 loading，免得节点闪一下「加载中」
    if (replaceOnError || scopeChanged || current.status !== "ready") {
      set({
        byKind: {
          ...get().byKind,
          [kind]: { status: "loading", models: [], loadedAt: 0 },
        },
      });
    }
    const requestGeneration = generationOf(kind);
    const entry = { generation: requestGeneration, promise: Promise.resolve(false) };
    const currentRequestIsActive = () =>
      requestGeneration === generationOf(kind) && activeScopes.get(kind) === scope;
    const task = getModels(kind, credentialId ?? undefined)
      .then((models) =>
        currentRequestIsActive()
          ? set({
              byKind: {
                ...get().byKind,
                [kind]: { status: "ready", models, loadedAt: Date.now() },
              },
            })
          : undefined,
      )
      .catch(() => {
        if (!currentRequestIsActive()) return;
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
      })
      .then(() => currentRequestIsActive() && get().byKind[kind]?.status === "ready");
    entry.promise = task;
    inflight.set(kind, entry);
    return task;
  };

  return {
    byKind: {},

    load: (kind, force = false) => startLoad(kind, force, false).then(() => undefined),

    reloadAll: () => {
      const kinds = Object.keys(get().byKind);
      for (const kind of kinds) {
        generations.set(kind, generationOf(kind) + 1);
        inflight.delete(kind);
      }
      set({
        byKind: Object.fromEntries(
          kinds.map((kind) => [kind, { status: "loading", models: [], loadedAt: 0 }]),
        ),
      });
      return Promise.all(kinds.map((kind) => startLoad(kind, true, true))).then(() =>
        kinds.every((kind) => get().byKind[kind]?.status === "ready"),
      );
    },
    replaceUsageCredential: (usage, credentialId) => {
      const kind = modelKindForUsage(usage);
      generations.set(kind, generationOf(kind) + 1);
      inflight.delete(kind);
      activeScopes.set(kind, scopeOf(kind, credentialId));
      set({
        byKind: {
          ...get().byKind,
          [kind]: { status: "loading", models: [], loadedAt: 0 },
        },
      });
      return startLoad(kind, true, true, credentialId);
    },
    reloadUsage: (usage) => {
      const credentialId = useHualongCredentialsStore.getState().view?.defaults[usage] ?? null;
      return get().replaceUsageCredential(usage, credentialId);
    },
  };
});
