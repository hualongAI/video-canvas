/** 可转换成现有 ApiError 的本地内容错误。 */
export class LocalContentError extends Error {
  /** 对应 HTTP 状态，用于现有冲突等业务处理。 */
  readonly status: number;
  /** 稳定业务错误码。 */
  readonly code: number;

  constructor(message: string, status = 400, code = 59001) {
    super(message);
    this.name = "LocalContentError";
    this.status = status;
    this.code = code;
  }
}
