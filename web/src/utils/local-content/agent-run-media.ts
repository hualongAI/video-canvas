import { LocalContentError } from "./errors";
import { imageBlobToThumbnailDataUrl, utf8Bytes } from "./agent-tools-media";
import { stringField } from "./request-helpers";
import type { LocalContentStore } from "./store";

/** 单次 Agent 请求的多模态聚合上限，留出 JSON 与协议开销后低于后端 16 MiB。 */
export const MAX_AGENT_REQUEST_BYTES = 15 << 20;

/** 单图缩略图上限，覆盖 9 张附件并给消息正文留空间。 */
export const MAX_AGENT_ATTACHMENT_IMAGE_BYTES = 1 << 20;
/** 单条消息最多附带的图片数。 */
export const MAX_AGENT_ATTACHMENT_IMAGES = 9;
/** 单条消息最多附带的文本文档数。 */
export const MAX_AGENT_ATTACHMENT_DOCUMENTS = 3;
/** 图片和文档合计上限。 */
export const MAX_AGENT_ATTACHMENTS = 12;

/** 附件解析可替换能力。 */
export interface LocalAttachmentContextOptions {
  /** 图片缩图函数；测试可替换。 */
  encodeImage?: (blob: Blob) => Promise<string>;
}

/** 本地附件解析结果。 */
export interface LocalAgentAttachmentContext {
  /** 本轮首次请求使用的图片 data URL。 */
  images: string[];
  /** 文本附件正文。 */
  documents: string[];
  /** 后续恢复时用于重新生成本地缩略图的素材 ID。 */
  attachmentIds: string[];
}

/**
 * 读取附件并在本机压缩图片；只把稳定素材 ID 留给检查点恢复。
 * @param store 当前账号仓库
 * @param attachments 消息附件
 * @param options 可替换的图片编码能力
 * @returns 本轮多模态附件
 */
export async function localAttachmentContext(
  store: LocalContentStore,
  attachments: unknown,
  options: LocalAttachmentContextOptions = {},
): Promise<LocalAgentAttachmentContext> {
  if (!Array.isArray(attachments)) return { images: [], documents: [], attachmentIds: [] };
  if (attachments.length > MAX_AGENT_ATTACHMENTS) {
    throw new LocalContentError(
      `附件共 ${attachments.length} 个，超过图片 9 个、文档 3 个且合计最多 12 个的限制`,
      400,
      60029,
    );
  }
  const images: string[] = [];
  const documents: string[] = [];
  const attachmentIds: string[] = [];
  let imageCount = 0;
  let documentCount = 0;
  const encodeImage = options.encodeImage ?? imageBlobToThumbnailDataUrl;
  for (const attachment of attachments) {
    const id = stringField(attachment, "asset_id");
    if (!id) throw new LocalContentError("附件缺少素材 ID", 400, 60030);
    attachmentIds.push(id);
    const blob = await store.readFile(id);
    if (!blob) {
      throw new LocalContentError(`附件 ${id} 已从本机清除，请重新上传`, 410, 60027);
    }
    if (blob.type.startsWith("image/")) {
      imageCount += 1;
      if (imageCount > MAX_AGENT_ATTACHMENT_IMAGES) {
        throw new LocalContentError("图片附件最多 9 张，请移除多余图片", 400, 60031);
      }
      const encoded = await encodeImage(blob);
      if (utf8Bytes(encoded) > MAX_AGENT_ATTACHMENT_IMAGE_BYTES) {
        throw new LocalContentError(
          `附件 ${id} 压缩后仍超过单图 1 MiB 预算，请减少图片尺寸`,
          413,
          60023,
        );
      }
      images.push(encoded);
    } else if (blob.type.startsWith("text/")) {
      documentCount += 1;
      if (documentCount > MAX_AGENT_ATTACHMENT_DOCUMENTS) {
        throw new LocalContentError("文本附件最多 3 个，请移除多余文档", 400, 60032);
      }
      const name = stringField(attachment, "name") || `附件 ${id}`;
      documents.push(`附件《${name}》内容如下：\n${await blob.text()}`);
    } else {
      throw new LocalContentError(`附件 ${id} 不是图片或文本文件`, 400, 60028);
    }
  }
  assertAgentRequestBudget({ images, messages: documents.map((text) => ({ role: "user", text })) });
  return { images, documents, attachmentIds };
}

/**
 * 从稳定附件 ID 恢复本轮图片缩略图。
 * @param store 当前账号仓库
 * @param attachmentIds 检查点里的附件 ID
 * @returns 图片 data URL
 */
export async function restoreAttachmentImages(
  store: LocalContentStore,
  attachmentIds: readonly string[],
): Promise<string[]> {
  const context = await localAttachmentContext(
    store,
    attachmentIds.map((asset_id) => ({ asset_id })),
  );
  return context.images;
}

/**
 * 把工具返回的图片或视频帧收敛到单图预算；超限时明确失败。
 * @param values data URL 列表
 * @returns 可以附给下一轮模型的小图
 */
export async function normalizeToolImageDataUrls(values: readonly string[]): Promise<string[]> {
  const normalized: string[] = [];
  for (const value of values) {
    if (utf8Bytes(value) <= MAX_AGENT_ATTACHMENT_IMAGE_BYTES) {
      normalized.push(value);
      continue;
    }
    const blob = dataUrlBlob(value);
    const shrunk = await imageBlobToThumbnailDataUrl(blob, {
      maxEdge: 1024,
      quality: 0.72,
    });
    if (utf8Bytes(shrunk) > MAX_AGENT_ATTACHMENT_IMAGE_BYTES) {
      throw new LocalContentError(
        "工具返回的图片或视频帧压缩后仍超过单图 1 MiB 预算，请减少数量或分辨率",
        413,
        60025,
      );
    }
    normalized.push(shrunk);
  }
  return normalized;
}

/**
 * 清理旧检查点或文本消息里内嵌的图片 data URL，避免大块 base64 反复写入。
 * @param value 检查点消息
 * @returns 不再包含内嵌图片的新值
 */
export function stripInlineImageData(value: unknown): unknown {
  if (typeof value === "string") {
    return value.startsWith("data:image/") ? "[图片内容已从运行检查点省略]" : value;
  }
  if (Array.isArray(value)) return value.map(stripInlineImageData);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, stripInlineImageData(item)]),
  );
}

/**
 * 在提交模型请求前校验完整多模态请求预算。
 * @param request 系统提示词、消息、图片和额外正文
 */
export function assertAgentRequestBudget(request: {
  system?: string;
  messages?: unknown;
  images?: readonly string[];
  extraText?: string;
}): void {
  const bytes = utf8Bytes(
    JSON.stringify({
      system: request.system ?? "",
      messages: request.messages ?? [],
      images: request.images ?? [],
      extraText: request.extraText ?? "",
    }),
  );
  if (bytes <= MAX_AGENT_REQUEST_BYTES) return;
  throw new LocalContentError(
    `Agent 单次多模态请求约 ${(bytes / (1 << 20)).toFixed(1)} MiB，超过 15 MiB 上限；请减少图片、视频帧或附件`,
    413,
    60024,
  );
}

/** 把 data URL 转回 Blob。 */
function dataUrlBlob(value: string): Blob {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(value);
  if (!match) throw new LocalContentError("工具返回了无效图片 data URL", 400, 60026);
  const binary = atob(match[2] ?? "");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: match[1] || "image/jpeg" });
}
