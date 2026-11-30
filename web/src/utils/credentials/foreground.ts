import type { CredentialUsage, HualongCredentialDefaults } from "@/api/credentials/type";
import { useHualongCredentialsStore } from "@/store/credentials";
import { useModelsStore } from "@/store/models";
import { currentSessionScope } from "@/utils/storage/user-id";

const USAGES: CredentialUsage[] = ["image", "video", "text"];

type RefreshChangedCredentialDependencies = {
  /** 刷新前该用户的三类默认 Key；第一次读取时可为空 */
  before: HualongCredentialDefaults | null;
  /** 是否已经确认登录用户发生变化 */
  sessionChanged?: boolean;
  /** 读取最新凭据 */
  refreshCredentials: () => Promise<{
    /** 凭据是否成功刷新 */
    ready: boolean;
    /** 刷新后的默认 Key */
    after: HualongCredentialDefaults | null;
  }>;
  /** 只重载一个用途的模型清单 */
  reloadUsage: (usage: CredentialUsage) => Promise<boolean>;
};

/**
 * 比较刷新前后的默认 Key，并且只让发生变化的用途重新加载模型。
 * @param deps 前后快照与刷新操作
 * @returns 实际触发模型刷新的用途
 */
export async function refreshChangedCredentialUsages(
  deps: RefreshChangedCredentialDependencies,
): Promise<CredentialUsage[]> {
  const result = await deps.refreshCredentials();
  if (!result.ready || !result.after) return [];

  const changed = deps.sessionChanged
    ? [...USAGES]
    : USAGES.filter((usage) => deps.before?.[usage] !== result.after?.[usage]);
  await Promise.all(changed.map((usage) => deps.reloadUsage(usage)));
  return changed;
}

/**
 * 切换登录用户时先把凭据和模型单例清干净，避免新账号短暂看到旧账号数据。
 * @returns 是否检测到并处理了用户变化
 */
export function resetRuntimeStoresIfSessionChanged() {
  const credentials = useHualongCredentialsStore.getState();
  if (!credentials.sessionKey || credentials.sessionKey === currentSessionScope()) {
    return false;
  }
  credentials.clear();
  useModelsStore.getState().clear();
  return true;
}

let foregroundRefresh: Promise<CredentialUsage[]> | null = null;

/**
 * 浏览器回到前台时刷新凭据。登录用户变化会先清空全部运行态；
 * 同一用户只刷新默认 Key 变化的用途。
 * @returns 本次触发模型刷新的用途
 */
export function refreshCredentialsOnForeground() {
  if (foregroundRefresh) return foregroundRefresh;

  const credentials = useHualongCredentialsStore.getState();
  const before = credentials.view?.defaults ?? null;
  const sessionChanged =
    resetRuntimeStoresIfSessionChanged() || credentials.sessionKey !== currentSessionScope();

  foregroundRefresh = refreshChangedCredentialUsages({
    before,
    sessionChanged,
    refreshCredentials: async () => {
      const ready = await useHualongCredentialsStore.getState().fetch(true);
      return {
        ready,
        after: useHualongCredentialsStore.getState().view?.defaults ?? null,
      };
    },
    reloadUsage: (usage) => useModelsStore.getState().reloadUsage(usage),
  })
    .catch(() => [])
    .finally(() => {
      foregroundRefresh = null;
    });

  return foregroundRefresh;
}
