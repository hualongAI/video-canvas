/** 浏览器从本地媒体读取的尺寸与时长。 */
export interface LocalMediaMetadata {
  /** 画面宽度；没有画面或无法解码时为 0。 */
  width: number;
  /** 画面高度；没有画面或无法解码时为 0。 */
  height: number;
  /** 时长毫秒数；没有时长或无法解码时为 0。 */
  duration_ms: number;
}

const emptyMetadata = (): LocalMediaMetadata => ({ width: 0, height: 0, duration_ms: 0 });

const extensionTypes: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
};

/**
 * 保留浏览器提供的媒体类型；系统没有识别 MIME 时按媒体扩展名补足。
 * 这里只决定本机显示，提交计算时服务器仍会按实际文件内容校验。
 * @param file 准备保存在设备上的文件
 * @returns 媒体 MIME；不支持的类型为空串
 */
export function localMediaType(file: Blob): string {
  if (/^(?:image|video|audio)\//.test(file.type)) return file.type;
  if (file instanceof File) {
    const extension = file.name.split(".").at(-1)?.toLowerCase() ?? "";
    return extensionTypes[extension] ?? "";
  }
  return "";
}

/**
 * 使用设备解码器读取元数据，不调用服务器，也不持久化临时对象 URL。
 * 无法解码时保留原文件，尺寸和时长返回 0。
 * @param blob 本地媒体
 * @param kind 图片、视频或音频类型
 * @param signal 取消本次导入
 * @returns 尺寸与时长
 */
export async function readLocalMediaMetadata(
  blob: Blob,
  kind: string,
  signal?: AbortSignal,
): Promise<LocalMediaMetadata> {
  signal?.throwIfAborted();
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
    return emptyMetadata();
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const media =
      kind === "image"
        ? document.createElement("img")
        : document.createElement(kind === "audio" ? "audio" : "video");
    let settled = false;
    const finish = (value = emptyMetadata(), error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      media.onload = null;
      media.onerror = null;
      media.removeAttribute("src");
      if (!(media instanceof HTMLImageElement)) {
        media.onloadedmetadata = null;
        media.load();
      }
      URL.revokeObjectURL(url);
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => finish(emptyMetadata(), new DOMException("已取消导入", "AbortError"));
    const timer = setTimeout(() => finish(), 3000);
    media.onerror = () => finish();
    if (media instanceof HTMLImageElement) {
      media.onload = () =>
        finish({ width: media.naturalWidth, height: media.naturalHeight, duration_ms: 0 });
    } else {
      media.preload = "metadata";
      media.onloadedmetadata = () =>
        finish({
          width: media instanceof HTMLVideoElement ? media.videoWidth : 0,
          height: media instanceof HTMLVideoElement ? media.videoHeight : 0,
          duration_ms:
            Number.isFinite(media.duration) && media.duration > 0
              ? Math.round(media.duration * 1000)
              : 0,
        });
    }
    signal?.addEventListener("abort", abort, { once: true });
    media.src = url;
    if (signal?.aborted) abort();
  });
}
