import type { LocalContentStore } from "./contract";
import { LocalContentError } from "./errors";
import { assertLocalFileId } from "./identifiers";
import { assetIdForObjectUrl } from "./object-url-registry";

const LOCAL_ASSET_PREFIX = "local-asset:";

/**
 * 判断一个值是否为可直接递归复制的普通对象。
 * @param value 待判断的值
 * @returns 是否为普通对象
 */
function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * 把当前页面对象 URL 规范化为本地文件引用。
 * @param value 准备写入 IndexedDB 的文档
 * @param scope 指定时只接受该用户创建的对象 URL
 * @returns 不包含临时对象 URL 的深拷贝
 */
function normalizeWithScope<T>(value: T, scope?: string): T {
  const seen = new WeakMap<object, unknown>();

  const visit = (current: unknown): unknown => {
    if (typeof current === "string") {
      if (current.startsWith(LOCAL_ASSET_PREFIX)) {
        assertLocalFileId(current.slice(LOCAL_ASSET_PREFIX.length));
        return current;
      }
      if (!current.startsWith("blob:")) return current;
      const assetId = assetIdForObjectUrl(current, scope);
      if (!assetId) {
        throw new LocalContentError(
          scope
            ? "对象 URL 不属于当前账号，不能写入永久记录"
            : "对象 URL 只能在当前页面展示，不能写入永久记录",
          400,
          59005,
        );
      }
      return `${LOCAL_ASSET_PREFIX}${assetId}`;
    }

    if (current === null || typeof current !== "object") return current;
    if (typeof Blob !== "undefined" && current instanceof Blob) {
      throw new LocalContentError("Blob 必须通过 putFile 写入本地文件存储", 400, 59001);
    }
    if (current instanceof Date) return new Date(current.getTime());
    if (current instanceof ArrayBuffer) return current.slice(0);
    if (ArrayBuffer.isView(current)) {
      throw new LocalContentError("二进制内容必须通过 putFile 写入本地文件存储", 400, 59001);
    }

    const existing = seen.get(current);
    if (existing) return existing;
    if (Array.isArray(current)) {
      const copy: unknown[] = [];
      seen.set(current, copy);
      for (const item of current) copy.push(visit(item));
      return copy;
    }
    if (!isPlainObject(current)) {
      throw new LocalContentError("本地内容仅支持普通对象和可结构化保存的值", 400, 59001);
    }

    const copy: Record<string, unknown> = Object.create(Object.getPrototypeOf(current));
    seen.set(current, copy);
    for (const [key, item] of Object.entries(current)) copy[key] = visit(item);
    return copy;
  };

  return visit(value) as T;
}

/**
 * 把当前页面的对象 URL 规范化为可持久化的本地文件引用。
 * @param value 准备写入 IndexedDB 的文档
 * @returns 不包含临时对象 URL 的深拷贝
 */
export function normalizeLocalReferences<T>(value: T): T {
  return normalizeWithScope(value);
}

/**
 * 把当前用户的对象 URL 规范化，并拒绝其他账号创建的展示地址。
 * @param value 准备写入 IndexedDB 的文档
 * @param scope 固定用户作用域
 * @returns 不包含临时对象 URL 的深拷贝
 */
export function normalizeLocalReferencesForScope<T>(value: T, scope: string): T {
  return normalizeWithScope(value, scope);
}

/**
 * 把持久化的 local-asset 引用恢复成当前页面的对象 URL。
 * @param value 从 IndexedDB 读取的文档
 * @param store 固定到记录所属用户的本地存储
 * @returns 可直接交给媒体组件展示的深拷贝
 */
export async function resolveLocalReferences<T>(
  value: T,
  store: Pick<LocalContentStore, "fileUrl">,
): Promise<T> {
  const seen = new WeakMap<object, unknown>();

  const visit = async (current: unknown): Promise<unknown> => {
    if (typeof current === "string") {
      if (!current.startsWith(LOCAL_ASSET_PREFIX)) return current;
      const assetId = current.slice(LOCAL_ASSET_PREFIX.length);
      assertLocalFileId(assetId);
      return store.fileUrl(assetId);
    }

    if (current === null || typeof current !== "object") return current;
    if (current instanceof Date) return new Date(current.getTime());
    if (current instanceof ArrayBuffer) return current.slice(0);
    if (typeof Blob !== "undefined" && current instanceof Blob) return current;
    if (ArrayBuffer.isView(current)) return current;

    const existing = seen.get(current);
    if (existing) return existing;
    if (Array.isArray(current)) {
      const copy: unknown[] = [];
      seen.set(current, copy);
      for (const item of current) copy.push(await visit(item));
      return copy;
    }
    if (!isPlainObject(current)) return current;

    const copy: Record<string, unknown> = Object.create(Object.getPrototypeOf(current));
    seen.set(current, copy);
    for (const [key, item] of Object.entries(current)) copy[key] = await visit(item);
    return copy;
  };

  return visit(value) as Promise<T>;
}
