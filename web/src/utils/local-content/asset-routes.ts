import type { BackendAssetDto } from "@/api/asset/type";
import type {
  BackendFolderDto,
  BackendGeneratedItemDto,
  BackendLibraryItemDto,
} from "@/api/asset-library/type";
import { MAX_DOCUMENT_BYTES } from "@/utils/agent/document-files";
import { LocalContentError } from "./errors";
import { localMediaType, readLocalMediaMetadata } from "./media-metadata";
import type { LocalContentHandler, LocalContentRequest } from "./routes-types";
import type { LocalContentStore } from "./store";

/** 素材的本地索引；文件内容独立保存在本机文件库。 */
export interface StoredAsset extends BackendAssetDto {
  /** 素材来源。 */
  source: "upload" | "generated";
  /** 创建时间。 */
  created_at: string;
}

/** 本地素材处理器实际依赖的存储能力，便于验证失败行为。 */
type AssetStore = Pick<
  LocalContentStore,
  "get" | "put" | "remove" | "list" | "putFile" | "readFile" | "deleteFile" | "fileUrl"
>;

/** 从请求正文读取普通对象，不将数组、表单当作对象。 */
function bodyOf(request: LocalContentRequest): Record<string, unknown> {
  return request.data && typeof request.data === "object" && !Array.isArray(request.data)
    ? (request.data as Record<string, unknown>)
    : {};
}

/** 不存在或已删除的本地资源使用同一错误。 */
function missing(): never {
  throw new LocalContentError("本机找不到此素材或文件夹", 404, 59004);
}

/** 解析并验证本地文件类型；文档沿用原有扩展名、大小和UTF-8约束。 */
async function assetType(file: Blob): Promise<{ kind: BackendAssetDto["kind"]; mimeType: string }> {
  if (file instanceof File && /\.(txt|md|markdown)$/i.test(file.name)) {
    if (file.size > MAX_DOCUMENT_BYTES) {
      throw new LocalContentError("文本文件太大了，请控制在 20 万字节以内，或分段上传", 400, 59001);
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    } catch {
      throw new LocalContentError("文本文件需要使用 UTF-8 编码", 400, 59001);
    }
    return {
      kind: "document",
      mimeType: /\.txt$/i.test(file.name) ? "text/plain" : "text/markdown",
    };
  }
  const kind = localMediaType(file).split("/")[0];
  if (kind === "image" || kind === "video" || kind === "audio") {
    return { kind, mimeType: localMediaType(file) };
  }
  throw new LocalContentError("请选择图片、视频、音频或 .txt、.md 文本文件", 400, 59001);
}

/** 文件索引存在但浏览器已清除文件内容时明确报告丢失。 */
async function readAsset(store: AssetStore, id: string): Promise<StoredAsset> {
  const asset = await store.get<StoredAsset>("assets", id);
  if (!asset) missing();
  if (!(await store.readFile(id))) {
    throw new LocalContentError("此文件已从本机存储中清除，请重新导入", 410, 59005);
  }
  return { ...asset, url: `local-asset:${id}` };
}

/** 用不可变本地文件引用建立素材索引，失败时不留下假成功记录。 */
async function importFile(
  store: AssetStore,
  id: string,
  form: unknown,
  signal?: AbortSignal,
): Promise<StoredAsset> {
  const file = form instanceof FormData ? form.get("file") : undefined;
  if (!(file instanceof Blob) || file.size === 0) {
    throw new LocalContentError("请选择非空文件", 400, 59001);
  }
  const { kind, mimeType } = await assetType(file);
  const fileName = file instanceof File ? file.name : `asset-${id}`;
  const metadata =
    kind === "document"
      ? { width: 0, height: 0, duration_ms: 0 }
      : await readLocalMediaMetadata(file, kind, signal);
  signal?.throwIfAborted();
  const saved = await store.putFile(id, file, { fileName, mimeType });
  const asset: StoredAsset = {
    id,
    url: `local-asset:${id}`,
    kind,
    mime_type: mimeType,
    byte_size: saved.byteSize,
    file_name: saved.fileName,
    ...metadata,
    source: "upload",
    created_at: saved.createdAt,
  };
  try {
    signal?.throwIfAborted();
    await store.put("assets", id, asset);
  } catch (error) {
    await store.deleteFile(id).catch(() => undefined);
    throw error;
  }
  return asset;
}

/** 文件夹名称沿用原有 1 至 30 字限制。 */
function folderName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || [...name].length > 30) {
    throw new LocalContentError("文件夹名称需为 1 至 30 个字", 400, 59001);
  }
  return name;
}

/** 校验资产库素材名称；新建时允许空名称沿用文件名，重命名时必须非空。 */
function libraryItemName(value: unknown, required: boolean): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name && required) {
    throw new LocalContentError("素材名称不能为空", 400, 59001);
  }
  if (name.includes("\0")) {
    throw new LocalContentError("素材名称包含无效字符", 400, 59001);
  }
  if ([...name].length > 255) {
    throw new LocalContentError("素材名称最多 255 个字", 400, 59001);
  }
  return name;
}

/** 对本地列表使用稳定 ID 游标，避免不同筛选条件共用位置。 */
function page<T extends { id: string }>(items: T[], params: Record<string, unknown> = {}) {
  const requested = Number(params.limit ?? 40);
  const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, requested)) : 40;
  const cursor = String(params.cursor ?? "");
  const start = cursor ? Math.max(0, items.findIndex((item) => item.id === cursor) + 1) : 0;
  const result = items.slice(start, start + limit);
  return {
    items: result,
    next_cursor: start + limit < items.length ? result.at(-1)!.id : "",
  };
}

/** 列出并补全素材信息，资产库只保存关联，不复制媒体文件。 */
async function libraryItems(store: AssetStore): Promise<BackendLibraryItemDto[]> {
  const rows = await store.list<BackendLibraryItemDto>("library");
  return Promise.all(
    rows.map(async ({ value }) => ({
      ...value,
      asset: await readAsset(store, String(value.asset.id)),
    })),
  );
}

/** 处理本机文件夹 CRUD，不删除仍可能被画布引用的文件。 */
async function folders(
  request: LocalContentRequest,
  store: AssetStore,
  nextId: () => string,
): Promise<unknown> {
  const id = request.url.split("/")[2];
  const existing = await store.list<BackendFolderDto>("folders");
  const items = await store.list<BackendLibraryItemDto>("library");
  if (request.method === "get" && !id) {
    return {
      items: existing.map(({ value }) => ({
        ...value,
        item_count: items.filter((item) => item.value.folder_id === value.id).length,
      })),
    };
  }
  const name = folderName(bodyOf(request).name);
  if (existing.some((item) => item.id !== id && item.value.name === name)) {
    throw new LocalContentError("已有同名文件夹", 409, 59009);
  }
  if (request.method === "post" && !id) {
    if (existing.length >= 100) {
      throw new LocalContentError("文件夹数量已达上限", 400, 59001);
    }
    const folder: BackendFolderDto = {
      id: nextId(),
      name,
      item_count: 0,
      created_at: new Date().toISOString(),
    };
    await store.put("folders", folder.id, folder);
    return folder;
  }
  const folder = existing.find((item) => item.id === id)?.value;
  if (!folder) missing();
  if (request.method === "patch") {
    const updated = { ...folder, name };
    await store.put("folders", folder.id, updated);
    return updated;
  }
  throw new LocalContentError("文件夹操作不受支持", 405);
}

/** 删除文件夹仅移除库中的关联，实际文件和作品引用保留。 */
async function removeFolder(store: AssetStore, id: string) {
  if (!(await store.get("folders", id))) missing();
  const items = (await store.list<BackendLibraryItemDto>("library")).filter(
    (item) => item.value.folder_id === id,
  );
  for (const item of items) await store.remove("library", item.id);
  await store.remove("folders", id);
  return { removed: items.length };
}

/** 处理资产库关联，使用素材 ID 作为归属 ID 使重复加入幂等。 */
async function library(request: LocalContentRequest, store: AssetStore) {
  const id = request.url.split("/")[3];
  const action = request.url.split("/")[4];
  const body = bodyOf(request);
  const params = request.params ?? {};
  if (request.method === "get" && !id) {
    const all = await libraryItems(store);
    const folder = String(params.folder_id ?? "root");
    return page(
      all
        .filter(
          (item) => folder === "all" || item.folder_id === (folder === "root" ? null : folder),
        )
        .filter((item) => !params.kind || item.asset.kind === params.kind)
        .filter((item) => !params.q || (item.asset.file_name ?? "").includes(String(params.q)))
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)),
      params,
    );
  }
  if (request.method === "delete" && id) {
    await store.remove("library", id);
    return undefined;
  }
  if (request.method === "patch" && id && action === "name") {
    const item = await store.get<BackendLibraryItemDto>("library", id);
    if (!item) missing();
    const name = libraryItemName(body.name, true);
    await store.put("library", id, { ...item, name });
    return { name };
  }
  if (action) throw new LocalContentError("资产库操作不受支持", 405);
  const folder = body.folder_id ? String(body.folder_id) : null;
  if (folder && !(await store.get("folders", folder))) missing();
  if (request.method === "post" && !id) {
    const assetId = String(body.asset_id ?? "");
    const existing = await store.get<BackendLibraryItemDto>("library", assetId);
    if (existing) return existing;
    const item: BackendLibraryItemDto = {
      id: assetId,
      name: libraryItemName(body.name, false),
      asset: await readAsset(store, assetId),
      folder_id: folder,
      created_at: new Date().toISOString(),
    };
    await store.put("library", item.id, item);
    return item;
  }
  if (request.method === "patch" && id) {
    const item = await store.get<BackendLibraryItemDto>("library", id);
    if (!item) missing();
    await store.put("library", id, { ...item, folder_id: folder });
    return undefined;
  }
  throw new LocalContentError("资产库操作不受支持", 405);
}

/** 生成历史的文件与提示词都读取本机记录。 */
async function generated(request: LocalContentRequest, store: AssetStore) {
  const params = request.params ?? {};
  const entries = await store.list<BackendGeneratedItemDto>("generated");
  const items = await Promise.all(
    entries.map(async ({ id, value }) => ({
      ...value,
      id,
      asset: await readAsset(store, String(value.asset.id)),
    })),
  );
  const filtered = items
    .filter((item) => !params.kind || item.asset.kind === params.kind)
    .filter((item) => !params.q || item.prompt.includes(String(params.q)))
    .filter((item) => !params.created_from || item.created_at >= String(params.created_from))
    .filter((item) => params.source !== "conversation" || item.canvas === null)
    .filter(
      (item) =>
        params.source !== "canvas" ||
        (item.canvas !== null && (!params.canvas_id || item.canvas.id === params.canvas_id)),
    )
    .sort((a, b) =>
      params.order === "asc"
        ? a.created_at.localeCompare(b.created_at)
        : b.created_at.localeCompare(a.created_at),
    );
  return page(filtered, params);
}

/**
 * 构建只操作本机的媒体与素材库处理器。
 * @param storeForOperation 捕获一次操作所对应的用户存储
 * @param nextId 生成稳定本地 ID
 * @returns 业务请求处理器
 */
export function createAssetHandler(
  storeForOperation: () => AssetStore,
  nextId: () => string = () => String(Date.now() * 1000 + Math.floor(Math.random() * 1000)),
): LocalContentHandler {
  return async (request) => {
    const path = request.url.split("?")[0]!.replace(/\/+$/, "");
    if (!/^\/(?:assets|asset-folders|asset-library)(?:\/|$)/.test(path)) return undefined;
    request.signal?.throwIfAborted();
    const store = storeForOperation();
    const normalized = { ...request, url: path };
    if (path === "/assets/upload-intents" && request.method === "post") {
      return { data: { mode: "proxy" } };
    }
    if (path === "/assets" && request.method === "post") {
      return { data: await importFile(store, nextId(), request.data, request.signal) };
    }
    if (path === "/assets/generated" && request.method === "get") {
      return { data: await generated(normalized, store) };
    }
    const generatedItem = /^\/assets\/generated\/(\d+)$/.exec(path);
    if (generatedItem && request.method === "delete") {
      await store.remove("generated", generatedItem[1]!);
      return { data: null };
    }
    const asset = /^\/assets\/(\d+)$/.exec(path);
    if (asset && request.method === "get") return { data: await readAsset(store, asset[1]!) };
    if (path.startsWith("/asset-folders")) {
      const id = path.split("/")[2];
      return {
        data:
          request.method === "delete" && id
            ? await removeFolder(store, id)
            : await folders(normalized, store, nextId),
      };
    }
    if (path.startsWith("/asset-library/items")) {
      return { data: await library(normalized, store) };
    }
    return undefined;
  };
}

/** 当前账号的本地素材入口。 */
export const handleAssetRequest: LocalContentHandler = async (request) => {
  const { getLocalContentStore, newLocalId } = await import("./store");
  return createAssetHandler(getLocalContentStore, newLocalId)(request);
};
