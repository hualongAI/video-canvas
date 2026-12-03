/** 页面内按账号与文件排队，覆盖每次请求重新创建的 store 实例。 */
const pendingFiles = new Map<string, Promise<void>>();

/**
 * 串行检查和首次写入同一文件；支持时同时协调同源的多个标签页。
 * @param scope 创建 store 时捕获的账号作用域
 * @param id 本机文件标识
 * @param operation 持锁后重新检查文件并按需写入
 * @returns 本次操作结果；失败后释放锁，允许后续领取重试
 */
export async function withLocalFileLock<T>(
  scope: string,
  id: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify(["video-canvas-file", scope, id]);
  const previous = pendingFiles.get(key) ?? Promise.resolve();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = previous.then(() => gate);
  pendingFiles.set(key, pending);
  await previous;
  try {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    return locks ? await locks.request(key, operation) : await operation();
  } finally {
    release();
    if (pendingFiles.get(key) === pending) pendingFiles.delete(key);
  }
}
