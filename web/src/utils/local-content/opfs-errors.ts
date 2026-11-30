/** OPFS 在当前浏览器或安全上下文中不可用，可改用 IndexedDB Blob。 */
export class OpfsUnsupportedError extends Error {
  constructor(cause?: unknown) {
    super("OPFS is unavailable in this browser context", { cause });
    this.name = "OpfsUnsupportedError";
  }
}

/**
 * 判断错误是否表示 OPFS 能力不可用；容量和普通写入错误不在此列。
 * @param error 捕获到的错误
 * @returns 是否可安全回退到 IndexedDB
 */
export function isOpfsUnsupportedError(error: unknown): boolean {
  if (error instanceof OpfsUnsupportedError) return true;
  return (
    error instanceof DOMException &&
    (error.name === "NotSupportedError" || error.name === "SecurityError")
  );
}
