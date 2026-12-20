/** 华龙授权返回地址在 sessionStorage 中的键 */
export const HUALONG_RETURN_PATH_STORAGE_KEY = "video-canvas:hualong-return-path";

/**
 * 只接受当前站内的绝对路径，拒绝外链、协议相对地址和登录回调页，
 * 避免授权完成后被带到站外或再次进入登录循环。
 * @param value 待校验的返回地址
 * @returns 安全的站内路径；不安全时返回 null
 */
export function safeHualongReturnPath(value: string | null | undefined): string | null {
  if (!value || value.length > 2048 || !value.startsWith("/")) return null;
  if (value.startsWith("//") || value.startsWith("/\\")) return null;
  if (value.includes("\\")) return null;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return null;
  }
  try {
    const origin = globalThis.location?.origin ?? "http://localhost";
    const url = new URL(value, origin);
    if (url.origin !== origin) return null;
    if (url.pathname === "/login" || url.pathname.startsWith("/login/")) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

/**
 * 记录华龙授权完成后的站内返回地址。
 * @param value 登录前的目标页或当前页
 * @returns 是否成功写入
 */
export function saveHualongReturnPath(value: string): boolean {
  const safe = safeHualongReturnPath(value);
  if (!safe) return false;
  try {
    globalThis.sessionStorage?.setItem(HUALONG_RETURN_PATH_STORAGE_KEY, safe);
    return true;
  } catch {
    return false;
  }
}

/**
 * 记录当前页面，供 Key 授权整页跳转后回到原处。
 * @returns 是否成功写入
 */
export function saveCurrentHualongReturnPath(): boolean {
  const location = globalThis.window?.location ?? globalThis.location;
  if (!location) return false;
  return saveHualongReturnPath(`${location.pathname}${location.search}${location.hash}`);
}

/**
 * 读取并清除授权返回地址。
 * @param fallback 没有记录或记录不安全时的回落地址
 * @returns 可安全导航的站内路径
 */
export function consumeHualongReturnPath(fallback = "/"): string {
  let stored: string | null = null;
  try {
    stored = globalThis.sessionStorage?.getItem(HUALONG_RETURN_PATH_STORAGE_KEY) ?? null;
    globalThis.sessionStorage?.removeItem(HUALONG_RETURN_PATH_STORAGE_KEY);
  } catch {
    /** 隐私模式下读不到时使用回落地址 */
  }
  return safeHualongReturnPath(stored) ?? safeHualongReturnPath(fallback) ?? "/";
}

/**
 * 从登录页查询参数读取登录后的目标页。
 * @param search 登录页 location.search
 * @returns 安全的站内路径；没有或无效时回首页
 */
export function getHualongDestination(search: string): string {
  const next = new URLSearchParams(search).get("next");
  return safeHualongReturnPath(next) ?? "/";
}
