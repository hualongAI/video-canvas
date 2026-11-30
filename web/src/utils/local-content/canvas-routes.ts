import type {
  BackendCanvasListItemDto,
  BackendCanvasListResponseDto,
  BackendCanvasProjectDto,
} from "@/api/canvas/type";
import { LocalContentError } from "./errors";
import type { LocalContentHandler, LocalContentRequest } from "./routes-types";
import {
  CANVAS_CONFLICT_CODE,
  CANVAS_NOT_FOUND_CODE,
  CANVAS_NO_CHANGE_CODE,
  INVALID_PARAMS_CODE,
  LOCAL_CANVAS_COLLECTION,
  canvasPayload,
  canvasRevision,
  compareLocalIdsDesc,
  integerQuery,
  isRecord,
  queryValue,
  requestObject,
  routePath,
  throwIfAborted,
} from "./route-helpers";
import { getLocalContentStore, newLocalId, normalizeLocalReferences } from "./store";

/** 当前用户的本地内容存储。 */
type CanvasStore = Awaited<ReturnType<typeof getLocalContentStore>>;

/** 画布路由匹配结果。 */
type CanvasRoute =
  /** 画布集合。 */
  | { type: "collection" }
  /** 单张画布。 */
  | { type: "project"; id: string };

/**
 * 匹配本处理器负责的画布路径。
 * @param request 本地内容请求
 * @returns 路由或 undefined
 */
const matchCanvasRoute = (request: LocalContentRequest): CanvasRoute | undefined => {
  const path = routePath(request);
  if (path === "/canvas") return { type: "collection" };
  const match = /^\/canvas\/([^/]+)$/.exec(path);
  if (!match) return undefined;
  try {
    return { type: "project", id: decodeURIComponent(match[1]) };
  } catch {
    throw new LocalContentError("画布 ID 格式错误", 400, INVALID_PARAMS_CODE);
  }
};

/**
 * 校验画布标题。
 * @param value 原始标题
 * @param required 是否必传
 * @returns 标题或 undefined
 */
const canvasTitle = (value: unknown, required: boolean): string | undefined => {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || value.length === 0 || Array.from(value).length > 255) {
    throw new LocalContentError("画布标题需为 1–255 个字符", 400, INVALID_PARAMS_CODE);
  }
  return value;
};

/**
 * 从原始图谱中找列表封面，不修改图谱结构。
 * @param payload 画布载荷
 * @returns 封面引用，没有时为空串
 */
const canvasCover = (payload: unknown): string => {
  if (!isRecord(payload) || !Array.isArray(payload.nodes)) return "";
  for (const node of payload.nodes) {
    if (!isRecord(node) || !isRecord(node.data)) continue;
    const data = node.data;
    if (data.kind !== "image" || data.uploaded === true) continue;
    if (typeof data.src === "string" && data.src.length > 0) return data.src;
  }
  return "";
};

/**
 * 返回列表项。
 * @param project 画布详情
 * @returns 不含完整图谱的列表项
 */
const canvasListItem = (project: BackendCanvasProjectDto): BackendCanvasListItemDto => ({
  id: project.id,
  title: project.title,
  revision: project.revision,
  created_at: project.created_at,
  updated_at: project.updated_at,
  cover_url: canvasCover(project.payload_json),
});

/**
 * 创建画布。
 * @param request 本地内容请求
 * @param store 当前账号存储
 * @returns 后端原始画布 DTO
 */
const createCanvas = async (
  request: LocalContentRequest,
  store: CanvasStore,
): Promise<BackendCanvasProjectDto> => {
  const body = requestObject(request.data);
  const title = canvasTitle(body.title, true) as string;
  const payload = body.payload_json === undefined ? {} : canvasPayload(body.payload_json);
  const normalized = await normalizeLocalReferences(payload);
  const now = new Date().toISOString();
  const project: BackendCanvasProjectDto = {
    id: newLocalId(),
    title,
    payload_json: normalized,
    revision: 1,
    created_at: now,
    updated_at: now,
  };
  await store.put(LOCAL_CANVAS_COLLECTION, project.id, project);
  return project;
};

/**
 * 分页列出画布。
 * @param request 本地内容请求
 * @param store 当前账号存储
 * @returns 后端分页 DTO
 */
const listCanvases = async (
  request: LocalContentRequest,
  store: CanvasStore,
): Promise<BackendCanvasListResponseDto> => {
  const keywordValue = queryValue(request, "keyword");
  if (keywordValue !== undefined && typeof keywordValue !== "string") {
    throw new LocalContentError("关键词格式错误", 400, INVALID_PARAMS_CODE);
  }
  const page = Math.max(1, integerQuery(queryValue(request, "page"), 1, "页码"));
  const rawPageSize = integerQuery(queryValue(request, "page_size"), 10, "每页条数");
  const pageSize = rawPageSize < 1 ? 10 : Math.min(50, rawPageSize);
  const keyword = (keywordValue as string | undefined)?.toLocaleLowerCase() ?? "";
  const rows = await store.list<BackendCanvasProjectDto>(LOCAL_CANVAS_COLLECTION);
  const items = rows
    .map((row) => row.value)
    .filter((project) => project.title.toLocaleLowerCase().includes(keyword))
    .sort(
      (left, right) =>
        right.updated_at.localeCompare(left.updated_at) || compareLocalIdsDesc(left.id, right.id),
    );
  const start = (page - 1) * pageSize;
  return {
    list: items.slice(start, start + pageSize).map(canvasListItem),
    total: items.length,
    page,
    page_size: pageSize,
  };
};

/**
 * 读取画布详情。
 * @param id 画布 ID
 * @param store 当前账号存储
 * @returns 后端原始画布 DTO
 */
const getCanvas = async (id: string, store: CanvasStore): Promise<BackendCanvasProjectDto> => {
  const project = await store.get<BackendCanvasProjectDto>(LOCAL_CANVAS_COLLECTION, id);
  if (!project) {
    throw new LocalContentError("画布不存在", 404, CANVAS_NOT_FOUND_CODE);
  }
  return project;
};

/**
 * 带乐观锁更新画布。
 * @param request 本地内容请求
 * @param id 画布 ID
 * @param store 当前账号存储
 * @returns 更新后的后端原始 DTO
 */
const updateCanvas = async (
  request: LocalContentRequest,
  id: string,
  store: CanvasStore,
): Promise<BackendCanvasProjectDto> => {
  const body = requestObject(request.data);
  const revision = canvasRevision(body.revision);
  const hasTitle = Object.prototype.hasOwnProperty.call(body, "title");
  const hasPayload = Object.prototype.hasOwnProperty.call(body, "payload_json");
  if (!hasTitle && !hasPayload) {
    throw new LocalContentError("title 和 payload_json 至少传一个", 400, CANVAS_NO_CHANGE_CODE);
  }
  const title = hasTitle ? canvasTitle(body.title, true) : undefined;
  const normalized = hasPayload
    ? await normalizeLocalReferences(canvasPayload(body.payload_json))
    : undefined;
  const updatedAt = new Date().toISOString();
  const saved = await store.update<BackendCanvasProjectDto>(
    LOCAL_CANVAS_COLLECTION,
    id,
    (current) => {
      if (!current) {
        throw new LocalContentError("画布不存在", 404, CANVAS_NOT_FOUND_CODE);
      }
      if (current.revision !== revision) {
        throw new LocalContentError("画布已被修改，请刷新后重试", 409, CANVAS_CONFLICT_CODE);
      }
      return {
        ...current,
        ...(title === undefined ? {} : { title }),
        ...(normalized === undefined ? {} : { payload_json: normalized }),
        revision: current.revision + 1,
        updated_at: updatedAt,
      };
    },
  );
  if (!saved) {
    throw new LocalContentError("画布不存在", 404, CANVAS_NOT_FOUND_CODE);
  }
  return saved;
};

/**
 * 处理画布本地 CRUD。
 * @param request 本地内容请求
 * @returns 后端原始 DTO；未认领路径为 undefined
 */
export const handleCanvasRequest: LocalContentHandler = async (request) => {
  const route = matchCanvasRoute(request);
  if (!route) return undefined;

  throwIfAborted(request.signal);
  const store = await getLocalContentStore();

  if (route.type === "collection") {
    if (request.method === "get") {
      return { data: await listCanvases(request, store) };
    }
    if (request.method === "post") {
      return { data: await createCanvas(request, store) };
    }
    return undefined;
  }

  throwIfAborted(request.signal);
  if (request.method === "get") {
    return { data: await getCanvas(route.id, store) };
  }
  if (request.method === "put") {
    return { data: await updateCanvas(request, route.id, store) };
  }
  if (request.method === "delete") {
    await getCanvas(route.id, store);
    await store.remove(LOCAL_CANVAS_COLLECTION, route.id);
    return { data: null };
  }
  return undefined;
};
