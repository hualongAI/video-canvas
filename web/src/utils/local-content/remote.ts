import instance from "@/utils/requests/request";
import type { LocalContentRequest } from "./routes-types";

/**
 * 只调用无创作内容持久化的计算通道，避免意外使用旧云端写接口。
 * @param request 计算请求
 * @returns 服务器返回的业务数据
 */
export async function requestLocalRuntime<T>(request: LocalContentRequest): Promise<T> {
  if (!request.url.startsWith("/local-runtime/")) {
    throw new Error("计算请求必须使用本地内容计算通道");
  }
  return (await instance.request({
    ...request,
    timeout: 5 * 60 * 1000,
    headers: {
      ...(request.idempotencyKey ? { "Idempotency-Key": request.idempotencyKey } : {}),
      ...(request.data instanceof FormData ? { "Content-Type": undefined } : {}),
    },
    silent: true,
  })) as T;
}

/** 只能领取运行时绑定的素材编号，不接受调用方指定任意下载地址。 */
export async function downloadRuntimeFile(id: string, signal?: AbortSignal): Promise<Blob> {
  if (!/^\d+$/.test(id)) throw new Error("生成素材编号无效");
  return (await instance.request({
    method: "get",
    url: `/local-runtime/assets/${id}`,
    responseType: "blob",
    signal,
    timeout: 10 * 60 * 1000,
    silent: true,
  })) as Blob;
}

/**
 * 显式读取旧云端内容，供用户主动迁移使用；不能执行旧云端写操作。
 * @param url 相对旧业务地址
 * @param params 查询参数
 * @param signal 用户取消信号
 * @returns 旧版数据
 */
export async function readLegacyContent<T>(
  url: string,
  params?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  if (!url.startsWith("/") || url.startsWith("//") || /^[^?]*:/.test(url)) {
    throw new Error("旧数据迁移只允许读取本站业务地址");
  }
  return (await instance.request({ method: "get", url, params, signal, silent: true })) as T;
}

/**
 * 使用原鉴权通道读取迁移文件，返回 Blob 而不写服务器文件。
 * @param id 旧素材 ID
 * @param signal 用户取消信号
 * @returns 原素材文件
 */
export async function readLegacyFile(id: string, signal?: AbortSignal): Promise<Blob> {
  const asset = await readLegacyContent<{ url: string }>(
    `/assets/${encodeURIComponent(id)}`,
    undefined,
    signal,
  );
  const base = new URL(import.meta.env.VITE_API_BASE_URL || "/api/v1", window.location.origin);
  const file = new URL(asset.url, base);
  if (!["https:", "http:"].includes(file.protocol)) throw new Error("旧素材地址不可读取");
  const sameOrigin = file.origin === window.location.origin;
  if (!sameOrigin) {
    const response = await fetch(file, { signal, credentials: "omit" });
    if (!response.ok) throw new Error("旧素材下载失败");
    return response.blob();
  }
  return (await instance.request({
    method: "get",
    url: file.pathname + file.search,
    baseURL: "",
    responseType: "blob",
    signal,
    silent: true,
  })) as Blob;
}
