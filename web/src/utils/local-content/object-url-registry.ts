/** 当前页面为一个本地文件维护的对象 URL 状态。 */
interface ManagedObjectUrl {
  /** 创建状态时固定的用户作用域。 */
  scope: string;
  /** 创建状态时对应的本地文件标识。 */
  assetId: string;
  /** 最近一次确认的持久化版本；删除或未知时为空。 */
  fingerprint?: string;
  /** 是否禁止再为这个文件创建展示地址。 */
  blocked: boolean;
  /** 当前页面生命周期内有效的展示地址。 */
  url?: string;
  /** 释放当前地址时使用的浏览器函数。 */
  revoke?: (url: string) => void;
}

const managedByScopedAssetId = new Map<string, ManagedObjectUrl>();
const assetIdsByUrl = new Map<string, string>();
let lifecycleGeneration = 0;

/**
 * 生成用户与文件组合的缓存键。
 * @param scope 固定用户作用域
 * @param assetId 本地文件标识
 * @returns 不会跨用户冲突的缓存键
 */
function scopedAssetKey(scope: string, assetId: string): string {
  return JSON.stringify([scope, assetId]);
}

/**
 * 释放状态里当前持有的对象 URL。
 * @param managed 文件对象 URL 状态
 */
function releaseManagedUrl(managed: ManagedObjectUrl): void {
  if (!managed.url) return;
  assetIdsByUrl.delete(managed.url);
  const url = managed.url;
  const revoke = managed.revoke;
  managed.url = undefined;
  managed.revoke = undefined;
  try {
    revoke?.(url);
  } catch {
    return;
  }
}

/**
 * 为本地文件创建或复用当前版本的对象 URL。
 * @param scope 固定用户作用域
 * @param assetId 本地文件标识
 * @param blob 文件内容
 * @param fingerprint 文件持久化版本
 * @param create 创建对象 URL 的函数
 * @param revoke 释放对象 URL 的函数
 * @returns 当前版本可展示的对象 URL；读取到的版本已过期时为 undefined
 */
export function getManagedObjectUrl(
  scope: string,
  assetId: string,
  blob: Blob,
  fingerprint: string,
  create: (blob: Blob) => string,
  revoke: (url: string) => void,
): string | undefined {
  const key = scopedAssetKey(scope, assetId);
  const existing = managedByScopedAssetId.get(key);
  if (existing?.blocked) return undefined;
  if (existing?.fingerprint && existing.fingerprint !== fingerprint) return undefined;
  if (existing?.url && existing.fingerprint === fingerprint) return existing.url;

  if (existing) releaseManagedUrl(existing);
  const url = create(blob);
  managedByScopedAssetId.set(key, {
    scope,
    assetId,
    fingerprint,
    blocked: false,
    url,
    revoke,
  });
  assetIdsByUrl.set(url, assetId);
  return url;
}

/**
 * 使本地文件旧版本的展示地址失效。
 * @param scope 固定用户作用域
 * @param assetId 本地文件标识
 * @param nextFingerprint 成功复写后的新版本；不传表示当前文件已被删除
 */
export function invalidateLocalAssetObjectUrl(
  scope: string,
  assetId: string,
  nextFingerprint?: string,
): void {
  const key = scopedAssetKey(scope, assetId);
  const existing = managedByScopedAssetId.get(key);
  if (existing) releaseManagedUrl(existing);
  managedByScopedAssetId.set(key, {
    scope,
    assetId,
    fingerprint: nextFingerprint,
    blocked: nextFingerprint === undefined,
  });
}

/**
 * 查找对象 URL 是否由本地内容存储为同一用户创建。
 * @param url 待检查的地址
 * @param scope 调用方固定用户作用域
 * @returns 对应且属于该用户的本地文件标识，否则为 undefined
 */
export function assetIdForObjectUrl(url: string, scope?: string): string | undefined {
  const assetId = assetIdsByUrl.get(url);
  if (!assetId || scope === undefined) return assetId;
  const managed = managedByScopedAssetId.get(scopedAssetKey(scope, assetId));
  return managed?.url === url ? assetId : undefined;
}

/**
 * 释放一个本地文件的对象 URL 和版本状态。
 * @param scope 固定用户作用域
 * @param assetId 本地文件标识
 */
export function releaseLocalAssetObjectUrl(scope: string, assetId: string): void {
  const key = scopedAssetKey(scope, assetId);
  const managed = managedByScopedAssetId.get(key);
  if (!managed) return;
  releaseManagedUrl(managed);
  managedByScopedAssetId.delete(key);
}

/**
 * 读取当前页面本地文件地址的生命周期代次。
 * @returns 单调递增的地址生命周期代次
 */
export function getLocalFileUrlGeneration(): number {
  return lifecycleGeneration;
}

/**
 * 判断异步文件读取期间是否发生过全量对象 URL 释放。
 * @param generation 操作开始时读取的代次
 * @returns 代次仍然有效时为 true
 */
export function isLocalFileUrlGenerationCurrent(generation: number): boolean {
  return lifecycleGeneration === generation;
}

/** 释放当前页面创建的全部本地文件对象 URL 和版本状态。 */
export function releaseLocalFileUrls(): void {
  for (const managed of [...managedByScopedAssetId.values()]) {
    releaseLocalAssetObjectUrl(managed.scope, managed.assetId);
  }
  lifecycleGeneration += 1;
}
