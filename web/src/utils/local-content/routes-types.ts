/** 交给本地创作内容处理器的请求。 */
export interface LocalContentRequest {
  /** 相对业务路径。 */
  url: string;
  /** 请求方法。 */
  method: "get" | "post" | "put" | "patch" | "delete";
  /** 请求正文。 */
  data?: unknown;
  /** 列表查询参数。 */
  params?: Record<string, unknown>;
  /** 取消信号。 */
  signal?: AbortSignal;
  /** 同次模型请求重试复用的幂等键。 */
  idempotencyKey?: string;
}

/** 与现有请求层一致的业务数据。 */
export interface LocalContentResponse {
  /** 未经过前端 DTO 转换的原始数据。 */
  data: unknown;
}

/** 本地业务路由，未认领的路径返回 undefined。 */
export type LocalContentHandler = (
  request: LocalContentRequest,
) => Promise<LocalContentResponse | undefined>;
