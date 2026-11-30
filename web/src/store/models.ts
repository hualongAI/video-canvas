import { create } from "zustand";

import type { CredentialUsage } from "@/api/credentials/type";
import { getModels } from "@/api/model";
import type { ModelInfo } from "@/api/model/type";
import {
  credentialSupportsUsage,
  defaultCredentialFor,
  useHualongCredentialsStore,
} from "@/store/credentials";
import { currentSessionScope } from "@/utils/storage/user-id";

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
  /** 按当前用途 Key 强制刷新单个模型种类；失败时清空旧清单 */
  reloadKind: (kind: string) => Promise<boolean>;
  /** 读取当前模型缓存实际绑定的凭据；未加载时回落到该用途默认值 */
  credentialForKind: (kind: string) => string | null;
  /** 清空所有模型缓存和请求代际 */
  clear: () => void;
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
const activeCredentialIds = new Map<string, string | null>();

/** 凭据用途对应后端模型类型 */
export const modelKindForUsage = (usage: CredentialUsage) =>
  usage === "image" ? "image" : usage === "video" ? "video" : "text";

/** 后端模型类型对应凭据用途；音频等旧类型没有用途 */
export const usageForModelKind = (kind: string): CredentialUsage | null =>
  kind === "image"
    ? "image"
    : kind === "video"
      ? "video"
      : kind === "text" || kind === "agent"
        ? "text"
        : null;

/**
 * 一个凭据用途对应的后端模型类型。文字 Key 同时服务 text 与 agent；
 * text 是必要默认，agent 只在已经加载过时一起替换。
 * @param usage 凭据用途
 * @param loadedKinds 当前已有缓存或请求的类型
 * @returns 需要一起切换凭据的模型类型
 */
export const modelKindsForUsage = (usage: CredentialUsage, loadedKinds: ReadonlySet<string>) =>
  usage === "text"
    ? ["text", ...(loadedKinds.has("agent") ? ["agent"] : [])]
    : [modelKindForUsage(usage)];

const generationOf = (kind: string) => generations.get(kind) ?? 0;
const scopeOf = (kind: string, credentialId: string | null, sessionKey = currentSessionScope()) =>
  `${sessionKey}:${kind}:${credentialId ?? "default"}`;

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
    const requestSessionKey = currentSessionScope();
    const scope = scopeOf(kind, credentialId, requestSessionKey);
    if (usage) activeCredentialIds.set(kind, credentialId);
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
      requestGeneration === generationOf(kind) &&
      activeScopes.get(kind) === scope &&
      requestSessionKey === currentSessionScope();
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
      const kinds = modelKindsForUsage(usage, new Set(Object.keys(get().byKind)));
      for (const kind of kinds) {
        generations.set(kind, generationOf(kind) + 1);
        inflight.delete(kind);
        activeScopes.set(kind, scopeOf(kind, credentialId));
        activeCredentialIds.set(kind, credentialId);
      }
      set((state) => ({
        byKind: {
          ...state.byKind,
          ...Object.fromEntries(
            kinds.map((kind) => [
              kind,
              { status: "loading", models: [], loadedAt: 0 } as ModelsEntry,
            ]),
          ),
        },
      }));
      return Promise.all(kinds.map((kind) => startLoad(kind, true, true, credentialId))).then(
        (results) => results.every(Boolean),
      );
    },
    reloadUsage: (usage) => {
      const credentialId = useHualongCredentialsStore.getState().view?.defaults[usage] ?? null;
      return get().replaceUsageCredential(usage, credentialId);
    },
    reloadKind: (kind) => startLoad(kind, true, true),
    credentialForKind: (kind) => {
      if (activeCredentialIds.has(kind)) return activeCredentialIds.get(kind) ?? null;
      const usage = usageForModelKind(kind);
      return usage ? credentialIdForUsage(usage) : null;
    },
    clear: () => {
      for (const kind of Object.keys(get().byKind)) {
        generations.set(kind, generationOf(kind) + 1);
      }
      inflight.clear();
      activeScopes.clear();
      activeCredentialIds.clear();
      set({ byKind: {} });
    },
  };
});

/**
 * 读取某用途当前默认且仍支持该用途的凭据。
 * @param usage 创作用途
 * @returns 凭据字符串 ID；未加载、未配置或用途不匹配时返回 null
 */
export function credentialIdForUsage(usage: CredentialUsage): string | null {
  const credential = defaultCredentialFor(useHualongCredentialsStore.getState().view, usage);
  return credential && credentialSupportsUsage(credential, usage) ? credential.id : null;
}

/**
 * 读取某模型种类应随生成请求冻结的凭据。
 * @param kind 模型种类
 * @returns 已加载模型的实际凭据，或默认凭据；没有用途时返回 null
 */
export function credentialIdForModelKind(kind: string): string | null {
  return useModelsStore.getState().credentialForKind(kind);
}
