import { LocalContentError } from "./errors";

/** 备份归档文件头。 */
const BACKUP_MAGIC = new TextEncoder().encode("VCBALOC1");
/** 清单长度字段字节数。 */
const MANIFEST_LENGTH_BYTES = 4;
/** 清单大小上限，避免恶意归档耗尽内存。 */
export const MAX_BACKUP_MANIFEST_BYTES = 32 * 1024 * 1024;
/** 单包文件数量上限。 */
export const MAX_BACKUP_FILES = 10_000;
/** 单集合文档数量上限。 */
export const MAX_BACKUP_RECORDS_PER_COLLECTION = 50_000;
/** 本地文件 ID 格式。 */
export const LOCAL_ASSET_PREFIX = "local-asset:";
/** 本地文件 ID 正则。 */
export const LOCAL_ASSET_ID_PATTERN = /^[1-9]\d{0,15}$/;

/** 归档解析结果。 */
export interface ParsedBackupArchive {
  /** 已解析清单。 */
  manifest: Record<string, unknown>;
  /** 文件数据起点。 */
  dataOffset: number;
}

/** 本地文件引用匹配。 */
const LOCAL_ASSET_REFERENCE = /local-asset:([1-9]\d{0,15})/g;

/** 判断值是不是普通对象。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 主动取消时统一抛 AbortError。 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error("操作已取消");
  error.name = "AbortError";
  throw error;
}

/** 计算 Blob 的 SHA-256 摘要。 */
export async function sha256Blob(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 计算 UTF-8 文本的 SHA-256 摘要。 */
export async function sha256Text(value: string): Promise<string> {
  return sha256Blob(new Blob([value]));
}

/** 稳定序列化 JSON，确保同一内容生成同一摘要。 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

/** 递归排序对象键；数组顺序保持不变。 */
function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortJson(value[key])]),
  );
}

/** 凭据类字段名，整字段剔除。 */
const SENSITIVE_KEY =
  /(?:api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|id[_-]?tokens?|authorization|authentication|bearer|passwords?|passwd|secrets?|client[_-]?secrets?|private[_-]?keys?|cookies?|session[_-]?tokens?|credentials?)/i;
/** 单独使用也必须剔除的令牌字段名。 */
const SENSITIVE_EXACT_KEY = /^(?:token|jwt|csrf[_-]?token|xsrf[_-]?token)$/i;
/** 可能表示文件地址的字段名。 */
const ASSET_URL_KEY =
  /(?:src|url|uri|cover|thumbnail|poster|preview|image|video|audio|file|asset|resource)$/i;

/**
 * 剔除凭据并拒绝不能持久化的临时地址或远端素材地址。
 * 用户正文里的普通链接不受影响，只有素材型字段会检查。
 */
export function sanitizeContent(value: unknown, path = "root"): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    if (value.startsWith("blob:")) {
      throw new LocalContentError(`${path} 仍是临时文件地址，请等本地保存完成后再导出`, 400, 59011);
    }
    return value;
  }
  if (Array.isArray(value))
    return value.map((item, index) => sanitizeContent(item, `${path}[${index}]`));
  if (!isRecord(value)) {
    throw new LocalContentError(`${path} 不是可备份的 JSON 内容`, 400, 59012);
  }

  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key) || SENSITIVE_EXACT_KEY.test(key)) continue;
    if (ASSET_URL_KEY.test(key) && typeof item === "string" && /^https?:\/\//i.test(item)) {
      throw new LocalContentError(`${path}.${key} 尚未保存到本机`, 400, 59013);
    }
    result[key] = sanitizeContent(item, `${path}.${key}`);
  }
  return result;
}

/** 读取 JSON 文本里出现的全部本地文件 ID。 */
export function collectLocalAssetIds(value: unknown): Set<string> {
  const serialized = stableStringify(value);
  const ids = new Set<string>();
  for (const match of serialized.matchAll(LOCAL_ASSET_REFERENCE)) {
    if (match[1]) ids.add(match[1]);
  }
  return ids;
}

/** 把指定远端地址替换成本地稳定引用。 */
export function replaceRemoteFileUrls(
  value: unknown,
  replacements: ReadonlyMap<string, string>,
): unknown {
  if (typeof value === "string") {
    const replacement = replacements.get(value);
    return replacement ?? value;
  }
  if (Array.isArray(value)) return value.map((item) => replaceRemoteFileUrls(item, replacements));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, replaceRemoteFileUrls(item, replacements)]),
  );
}

/** 包装清单与文件数据。 */
export function packBackupArchive(manifest: unknown, files: readonly Blob[]): Blob {
  const manifestJson = JSON.stringify(manifest);
  const manifestBytes = new TextEncoder().encode(manifestJson);
  if (manifestBytes.byteLength > MAX_BACKUP_MANIFEST_BYTES) {
    throw new LocalContentError("备份清单过大，无法导出", 413, 59014);
  }
  const length = new Uint8Array(MANIFEST_LENGTH_BYTES);
  new DataView(length.buffer).setUint32(0, manifestBytes.byteLength, true);
  return new Blob([BACKUP_MAGIC, length, manifestBytes, ...files], {
    type: "application/octet-stream",
  });
}

/** 解析备份文件头并读取清单。 */
export async function parseBackupArchive(blob: Blob): Promise<ParsedBackupArchive> {
  const headerBytes = BACKUP_MAGIC.byteLength + MANIFEST_LENGTH_BYTES;
  if (blob.size < headerBytes) throw invalidBackup("备份文件不完整");
  const header = new Uint8Array(await blob.slice(0, headerBytes).arrayBuffer());
  if (!BACKUP_MAGIC.every((byte, index) => header[index] === byte)) {
    throw invalidBackup("不是视频画布本地备份");
  }
  const manifestLength = new DataView(
    header.buffer,
    BACKUP_MAGIC.byteLength,
    MANIFEST_LENGTH_BYTES,
  ).getUint32(0, true);
  if (manifestLength === 0 || manifestLength > MAX_BACKUP_MANIFEST_BYTES) {
    throw invalidBackup("备份清单大小无效");
  }
  const dataOffset = headerBytes + manifestLength;
  if (blob.size < dataOffset) throw invalidBackup("备份清单不完整");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await blob.slice(headerBytes, dataOffset).text());
  } catch {
    throw invalidBackup("备份清单不是有效 JSON");
  }
  if (!isRecord(parsed)) throw invalidBackup("备份清单结构无效");
  return { manifest: parsed, dataOffset };
}

/** 构造稳定的格式错误。 */
export function invalidBackup(message: string): LocalContentError {
  return new LocalContentError(message, 400, 59015);
}

/** 校验集合名，防止内部元数据或异常超长名称进入归档。 */
export function isValidCollectionName(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(name) && !name.startsWith("_local-");
}

/** 根据文件顺序计算归档内每个文件的起点。 */
export function fileOffsets(dataOffset: number, files: readonly { byteSize: number }[]): number[] {
  let offset = dataOffset;
  return files.map((file) => {
    const current = offset;
    offset += file.byteSize;
    return current;
  });
}
