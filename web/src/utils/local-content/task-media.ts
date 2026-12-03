import type { TaskOutput, TaskView } from "@/api/generation-task/type";
import type { BackendGeneratedItemDto } from "@/api/asset-library/type";
import type { StoredAsset } from "./asset-routes";
import { LocalContentError } from "./errors";
import type { LocalContentRequest } from "./routes-types";
import type { LocalContentStore } from "./store";
import { newLocalId } from "./store";

/** 模型计算通道，不允许路由到旧素材持久化接口。 */
export type RuntimeRequest = <T>(request: LocalContentRequest) => Promise<T>;

/** 下载到内存的官方参考音色。 */
export interface OfficialVoiceAsset {
  /** 官方目录中的素材 ID。 */
  id: string;
  /** 音色文件内容。 */
  blob: Blob;
  /** 展示和上传使用的文件名。 */
  fileName: string;
  /** 音色 MIME 类型。 */
  mimeType: string;
}

/** 按官方素材 ID 获取只读音色；找不到时返回 undefined。 */
export type ResolveOfficialVoice = (
  id: string,
  signal?: AbortSignal,
) => Promise<OfficialVoiceAsset | undefined>;

/** 官方音色本地副本的索引；前缀让完整备份把它当作内部状态跳过。 */
interface OfficialVoiceAlias {
  /** 官方目录素材 ID。 */
  official_asset_id: string;
  /** 本机文件与素材记录 ID。 */
  local_asset_id: string;
  /** 下载时使用的文件名。 */
  file_name: string;
  /** 下载时使用的 MIME 类型。 */
  mime_type: string;
  /** 首次写入本机的时间。 */
  created_at: string;
}

/** 官方音色本地副本集合；属于可重建缓存，不进入用户内容备份。 */
const OFFICIAL_VOICE_ALIAS_COLLECTION = "_local-official-voice-aliases";
/** 单个参考 Blob 通过公开 edge 与计算接口上传时的硬上限。 */
const MAX_REFERENCE_UPLOAD_BYTES = 95 * 1024 * 1024;

/** 从只读官方目录取得音色并下载为 Blob；目录请求由总路由作为共享配置放行。 */
const resolveOfficialVoice: ResolveOfficialVoice = async (id, signal) => {
  const { listAllOfficialVoices } = await import("@/api/official-voice");
  const asset = (await listAllOfficialVoices()).find(
    (item) => item.id === id && item.kind === "audio",
  );
  if (!asset) return undefined;
  let response: Response;
  try {
    response = await fetch(asset.url, { credentials: "include", signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new LocalContentError("官方音色下载失败，请稍后重试", 502, 59004);
  }
  if (!response.ok) {
    throw new LocalContentError("官方音色下载失败，请稍后重试", 502, 59004);
  }
  const blob = await response.blob();
  if (blob.size === 0) {
    throw new LocalContentError("官方音色文件为空，请重新选择", 502, 59004);
  }
  return {
    id,
    blob,
    fileName: asset.fileName || `官方音色-${id}.mp3`,
    mimeType: asset.mimeType || blob.type || "audio/mpeg",
  };
};

/**
 * 查找仍可读取的官方音色本地副本。
 * @param store 当前账号存储
 * @param id 官方目录素材 ID
 * @returns 本地 ID、文件内容与文件名；索引或文件失效时返回 undefined
 */
async function existingOfficialVoice(
  store: LocalContentStore,
  id: string,
): Promise<{ id: string; blob: Blob; fileName: string } | undefined> {
  const alias = await store.get<OfficialVoiceAlias>(OFFICIAL_VOICE_ALIAS_COLLECTION, id);
  if (!alias) return undefined;
  const blob = await store.readFile(alias.local_asset_id);
  if (!blob) return undefined;
  return { id: alias.local_asset_id, blob, fileName: alias.file_name };
}

/**
 * 为官方音色生成尚未占用的本地安全整数 ID。
 * @param store 当前账号存储
 * @param nextId 本地 ID 生成器
 * @returns 可用 ID
 */
async function unusedLocalId(store: LocalContentStore, nextId: () => string): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = nextId();
    if (!(await store.get("assets", id)) && !(await store.readFile(id))) return id;
  }
  throw new LocalContentError("无法为官方音色生成本机素材编号", 500, 59004);
}

/**
 * 把官方音色下载到本机并建立可重建的别名索引。
 * @param store 当前账号存储
 * @param id 官方目录素材 ID
 * @param resolver 官方目录与文件读取边界
 * @param nextId 本地 ID 生成器
 * @param signal 用户取消信号
 * @returns 本地文件引用；官方目录中不存在时返回 undefined
 */
async function materializeOfficialVoice(
  store: LocalContentStore,
  id: string,
  resolver: ResolveOfficialVoice,
  nextId: () => string,
  signal?: AbortSignal,
): Promise<{ id: string; blob: Blob; fileName: string } | undefined> {
  const existing = await existingOfficialVoice(store, id);
  if (existing) return existing;
  const official = await resolver(id, signal);
  if (!official) return undefined;
  signal?.throwIfAborted();
  const localId = await unusedLocalId(store, nextId);
  const mimeType = official.mimeType || official.blob.type || "audio/mpeg";
  const file = await store.putFile(localId, official.blob, {
    fileName: official.fileName,
    mimeType,
  });
  const asset: StoredAsset = {
    id: localId,
    url: `local-asset:${localId}`,
    kind: "audio",
    mime_type: mimeType,
    byte_size: file.byteSize,
    file_name: official.fileName,
    width: 0,
    height: 0,
    duration_ms: 0,
    source: "upload",
    created_at: file.createdAt,
  };
  try {
    await store.put("assets", localId, asset);
    await store.put<OfficialVoiceAlias>(OFFICIAL_VOICE_ALIAS_COLLECTION, id, {
      official_asset_id: id,
      local_asset_id: localId,
      file_name: official.fileName,
      mime_type: mimeType,
      created_at: file.createdAt,
    });
  } catch (error) {
    await Promise.allSettled([
      store.deleteFile(localId),
      store.remove("assets", localId),
      store.remove(OFFICIAL_VOICE_ALIAS_COLLECTION, id),
    ]);
    throw error;
  }
  return { id: localId, blob: official.blob, fileName: official.fileName };
}

/** 把本机参考文件按需传入临时计算内存，画布记录继续保留本地 ID。 */
export async function prepareRuntimeInput(
  store: LocalContentStore,
  input: Record<string, unknown>,
  request: RuntimeRequest,
  signal?: AbortSignal,
  officialVoice: ResolveOfficialVoice = resolveOfficialVoice,
  nextId: () => string = newLocalId,
): Promise<Record<string, unknown>> {
  const result = structuredClone(input);
  const uploaded = new Map<string, number>();
  for (const field of ["images", "videos", "audios"]) {
    if (!Array.isArray(result[field])) continue;
    const values: number[] = [];
    for (const value of result[field]) {
      const id = String(value);
      let runtimeId = uploaded.get(id);
      if (runtimeId === undefined) {
        signal?.throwIfAborted();
        let reference: { id: string; blob: Blob; fileName: string } | undefined;
        const localBlob = await store.readFile(id);
        if (localBlob) {
          const asset = await store.get<StoredAsset>("assets", id);
          reference = {
            id,
            blob: localBlob,
            fileName: asset?.file_name ?? `reference-${id}`,
          };
        } else if (field === "audios") {
          reference = await materializeOfficialVoice(store, id, officialVoice, nextId, signal);
        }
        if (!reference) {
          throw new LocalContentError(
            field === "audios"
              ? "参考音频已从本机清除，且不在官方音色库，请重新选择"
              : "参考素材已从本机清除，请重新导入",
            410,
          );
        }
        if (reference.blob.size > MAX_REFERENCE_UPLOAD_BYTES) {
          throw new LocalContentError("单个参考文件不能超过95MiB，请压缩或裁剪", 413, 59040);
        }
        const form = new FormData();
        form.append("file", reference.blob, reference.fileName);
        const saved = await request<{ id: string | number }>({
          url: "/local-runtime/assets",
          method: "post",
          data: form,
          signal,
        });
        runtimeId = Number(saved.id);
        if (!Number.isSafeInteger(runtimeId) || runtimeId <= 0) {
          throw new LocalContentError("计算服务返回无效素材编号", 502);
        }
        uploaded.set(id, runtimeId);
      }
      values.push(runtimeId);
    }
    result[field] = values;
  }
  return result;
}

/** 领取产物到设备；相同任务与输出位置复用本地 ID，重试不重复建文件。 */
export async function saveTaskOutput(
  store: LocalContentStore,
  task: TaskView,
  output: TaskOutput,
  index: number,
  nextId: () => string,
  download: (id: string, signal?: AbortSignal) => Promise<Blob>,
  signal?: AbortSignal,
): Promise<TaskOutput> {
  signal?.throwIfAborted();
  if (output.media_type === "text") return output;
  if (!output.asset_id) throw new LocalContentError("生成结果尚未就绪，稍后可继续领取", 502);
  const key = `${task.id}:${index}`;
  const claim = await store.update<{ id: string }>(
    "task-outputs",
    key,
    (current) => current ?? { id: nextId() },
  );
  const id = claim!.id;
  let asset = await store.get<StoredAsset>("assets", id);
  if (!asset || !(await store.readFile(id))) {
    const load = async () => {
      signal?.throwIfAborted();
      const blob = await download(String(output.asset_id), signal);
      signal?.throwIfAborted();
      return blob;
    };
    const metadata = { fileName: `generated-${id}` };
    const file = store.ensureFile
      ? await store.ensureFile(id, load, metadata)
      : await store.putFile(id, await load(), metadata);
    signal?.throwIfAborted();
    asset = {
      id,
      url: `local-asset:${id}`,
      kind: output.media_type as StoredAsset["kind"],
      mime_type: file.mimeType,
      byte_size: file.byteSize,
      file_name: file.fileName,
      width: output.width ?? 0,
      height: output.height ?? 0,
      duration_ms: output.duration_ms ?? 0,
      source: "generated",
      created_at: file.createdAt,
    };
    await store.put("assets", id, asset);
  }
  const generated: BackendGeneratedItemDto = {
    asset,
    prompt: task.prompt ?? "",
    model_label: task.model_label ?? task.model_id,
    canvas: task.canvas_id ? { id: task.canvas_id, title: "本机画布" } : null,
    created_at: asset.created_at,
    library_item_id: null,
  };
  await store.put("generated", id, generated);
  return { ...output, asset_id: id, url: `local-asset:${id}` };
}
