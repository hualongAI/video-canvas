import { UPLOAD_SIZE_LIMIT } from "@/constants/canvas";
import type { MediaType, UploadTaken } from "@/types";
import { assetIdForObjectUrl } from "@/utils/local-content/object-url-registry";

/**
 * 返回地址对应的已保存素材 ID。blob 只认 store 管理的对象 URL，避免旧图替换时残留 assetId。
 * @param src 媒体地址
 * @param assetId 节点显式素材 ID
 * @returns 素材 ID；远程地址或纯临时预览可能为空
 */
export function storedAssetIdOf(
  src: string | null | undefined,
  assetId?: string | null,
): string | undefined {
  if (!src) return undefined;
  if (src.startsWith("blob:")) return assetIdForObjectUrl(src);
  return assetId?.trim() || undefined;
}

/**
 * 判断媒体是否已经保存。blob 只认 store 管理的对象 URL，显式 assetId 不能把纯预览变成已保存。
 * @param src 媒体地址
 * @param assetId 节点显式素材 ID
 * @returns 已保存返回 true
 */
export function isStoredMediaSource(
  src: string | null | undefined,
  assetId?: string | null,
): boolean {
  if (!src) return false;
  if (src.startsWith("blob:")) return !!assetIdForObjectUrl(src);
  void assetId;
  return true;
}

/**
 * 删除节点时回收未登记的纯临时预览地址。
 * store 管理的 URL 由 object-url-registry 统一释放，不能在这里撤销，否则其它节点会断图。
 * @param src 媒体地址
 */
export function releaseObjectUrl(src?: string | null) {
  if (src?.startsWith("blob:") && !assetIdForObjectUrl(src)) URL.revokeObjectURL(src);
}

/** 按 MIME 前缀认种类，三类之外的文件一概不收 */
function getMediaType(file: File): MediaType | null {
  if (file.type.startsWith("image/")) return "image";
  if (file.type.startsWith("video/")) return "video";
  if (file.type.startsWith("audio/")) return "audio";
  return null;
}

/**
 * 收下一个选中的文件：认种类、卡大小。
 * 不合规时给一句能直接摆给用户看的话。
 */
export function takeUploadFile(file: File): UploadTaken {
  const mediaType = getMediaType(file);
  if (!mediaType) return { error: "只收图片、视频和音频，换个文件试试" };

  const limit = UPLOAD_SIZE_LIMIT[mediaType];
  if (file.size > limit) {
    return { error: `文件超过 ${Math.round(limit / 1024 / 1024)}MB，换个小点的` };
  }

  return { mediaType };
}
