import { AxiosHeaders, type AxiosRequestConfig } from "axios";
import { toast } from "sonner";
import { LocalContentError } from "@/utils/local-content/errors";
import { routeLocalContent } from "@/utils/local-content/routes";
import instance, { ApiError } from "./request";

export interface ServiceRequestConfig extends Omit<
  AxiosRequestConfig,
  "url" | "method" | "data" | "params"
> {
  url: string;
  method?: "get" | "post" | "put" | "patch" | "delete";
  data?: unknown;
  params?: Record<string, unknown>;
}

/** 快捷方法里透传的额外配置 */
export type RequestExtraConfig = Omit<ServiceRequestConfig, "url" | "method" | "data" | "params">;

/** 发请求，成功拿到的就是后端返回的业务数据本体，失败统一抛 ApiError */
const request = async <T>(config: ServiceRequestConfig): Promise<T> => {
  const { url, method = "get", data, params, ...rest } = config;

  try {
    const headers = AxiosHeaders.from(rest.headers as Parameters<typeof AxiosHeaders.from>[0]);
    const key = headers.get("Idempotency-Key");
    const local = await routeLocalContent({
      url,
      method,
      data,
      params,
      signal: rest.signal as AbortSignal | undefined,
      idempotencyKey: typeof key === "string" ? key : undefined,
    });
    if (local !== undefined) return local.data as T;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    const localError =
      error instanceof LocalContentError
        ? new ApiError(error.message, error.code, error.status)
        : error instanceof ApiError
          ? error
          : new ApiError(
              error instanceof DOMException && error.name === "QuotaExceededError"
                ? "本机存储空间不足，请导出备份并清理空间后重试"
                : error instanceof Error
                  ? error.message
                  : "本机内容保存失败",
              59006,
              507,
            );
    if (!rest.silent) toast.error(localError.message, { id: `api:${localError.code}` });
    throw localError;
  }

  // 响应拦截器已经把 AxiosResponse 拆成了 data，这里的运行时结果就是 T；
  // 全局错误提示由 request.ts 的拦截器统一处理
  return (await instance.request({ url, method, data, params, ...rest })) as T;
};

const service = {
  request,
  get: <T>(url: string, params?: Record<string, unknown>, config?: RequestExtraConfig) =>
    request<T>({ ...config, url, method: "get", params }),
  post: <T>(url: string, data?: unknown, config?: RequestExtraConfig) =>
    request<T>({ ...config, url, method: "post", data }),
  put: <T>(url: string, data?: unknown, config?: RequestExtraConfig) =>
    request<T>({ ...config, url, method: "put", data }),
  patch: <T>(url: string, data?: unknown, config?: RequestExtraConfig) =>
    request<T>({ ...config, url, method: "patch", data }),
  delete: <T>(url: string, config?: RequestExtraConfig) =>
    request<T>({ ...config, url, method: "delete" }),
  /** 上传文件，交给浏览器自己带 multipart 边界，不要手写 Content-Type */
  upload: <T>(url: string, formData: FormData, config?: RequestExtraConfig) =>
    request<T>({
      ...config,
      url,
      method: "post",
      data: formData,
      headers: { ...config?.headers, "Content-Type": undefined },
    }),
};

export default service;
