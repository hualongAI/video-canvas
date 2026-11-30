import { LocalContentError } from "./errors";

/** 单个图片附件 data URL 的字节预算。 */
export const MAX_LOCAL_IMAGE_DATA_URL_BYTES = 2 << 20;

/** 单次工具调用附带的图片聚合预算，低于后端默认 16 MiB 请求体上限。 */
export const MAX_LOCAL_TOOL_IMAGES_BYTES = 12 << 20;

/** 多个 Agent 轮次可以共享的图片聚合预算，低于后端 128 MiB 总上限。 */
export const MAX_LOCAL_AGENT_IMAGES_BYTES = 120 << 20;

/** 缩略图最长边。 */
export const LOCAL_IMAGE_MAX_EDGE = 1024;

/** 文本编码后的 UTF-8 字节数。 */
export const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;

/**
 * 等比缩放到最长边以内。
 * @param width 原宽
 * @param height 原高
 * @param maxEdge 最长边
 * @returns 目标宽高
 */
export const fitWithin = (
  width: number,
  height: number,
  maxEdge = LOCAL_IMAGE_MAX_EDGE,
): { width: number; height: number } => {
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(1, height);
  const scale = Math.min(1, maxEdge / Math.max(safeWidth, safeHeight));
  return {
    width: Math.max(1, Math.round(safeWidth * scale)),
    height: Math.max(1, Math.round(safeHeight * scale)),
  };
};

/**
 * 按预算校验并打包 data URL。任何单图或累计超限都会失败，不能静默漏图。
 * @param values data URL 列表
 * @param maxBytes 聚合字节上限
 * @returns 可安全放进模型请求的 data URL
 */
export const packLocalImageDataUrls = (
  values: readonly string[],
  maxBytes = MAX_LOCAL_TOOL_IMAGES_BYTES,
): string[] => {
  const out: string[] = [];
  let used = 0;
  for (const [index, value] of values.entries()) {
    const size = utf8Bytes(value);
    if (size > MAX_LOCAL_IMAGE_DATA_URL_BYTES) {
      throw new LocalContentError(`第 ${index + 1} 张图片缩略图超过单图 2 MiB 预算`, 413, 59014);
    }
    if (used + size > maxBytes) {
      throw new LocalContentError(
        `本次图片缩略图累计超过 ${(maxBytes / (1 << 20)).toFixed(0)} MiB 预算`,
        413,
        59014,
      );
    }
    out.push(value);
    used += size;
  }
  return out;
};

/**
 * Blob 转 data URL，不做界面展示缓存。
 * @param blob 文件
 * @returns data URL
 */
export const blobDataUrl = async (blob: Blob): Promise<string> => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return `data:${blob.type || "application/octet-stream"};base64,${btoa(binary)}`;
};

/**
 * 把本地图片压缩成模型用的 JPEG 缩略图；原文件不修改。
 * @param blob 原图
 * @param options 压缩参数
 * @returns 单图预算内的 data URL
 */
export const imageBlobToThumbnailDataUrl = async (
  blob: Blob,
  options: {
    /** 最长边，默认 1024。 */
    maxEdge?: number;
    /** 初始 JPEG 质量，默认 0.8。 */
    quality?: number;
  } = {},
): Promise<string> => {
  if (typeof document === "undefined") {
    const fallback = await blobDataUrl(blob);
    if (utf8Bytes(fallback) <= MAX_LOCAL_IMAGE_DATA_URL_BYTES) return fallback;
    throw new Error("当前环境无法压缩图片，原图超过模型附件预算");
  }
  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.decoding = "async";
  image.src = url;
  try {
    await image.decode();
    let maxEdge = options.maxEdge ?? LOCAL_IMAGE_MAX_EDGE;
    let quality = options.quality ?? 0.8;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const size = fitWithin(image.naturalWidth, image.naturalHeight, maxEdge);
      const canvas = document.createElement("canvas");
      canvas.width = size.width;
      canvas.height = size.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("浏览器不支持图片缩略图");
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const compressed = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (value) => (value ? resolve(value) : reject(new Error("图片缩略图生成失败"))),
          "image/jpeg",
          quality,
        ),
      );
      const encoded = await blobDataUrl(compressed);
      if (utf8Bytes(encoded) <= MAX_LOCAL_IMAGE_DATA_URL_BYTES) return encoded;
      maxEdge = Math.max(512, Math.round(maxEdge * 0.75));
      quality = Math.max(0.55, quality - 0.1);
    }
  } finally {
    image.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
  throw new Error("图片压缩后仍超过模型附件预算");
};
