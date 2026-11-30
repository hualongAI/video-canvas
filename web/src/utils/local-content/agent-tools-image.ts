import { LocalContentError } from "./errors";
import { arrayField, recordOf, stringField } from "./request-helpers";
import { LOCAL_CANVAS_COLLECTION } from "./route-helpers";
import { imageBlobToThumbnailDataUrl, packLocalImageDataUrls } from "./agent-tools-media";
import type { AgentToolContext, AgentToolResult } from "./agent-tools-schema";

/** 本地画布记录。 */
interface CanvasRecord {
  /** 图谱载荷。 */
  payload_json: Record<string, unknown>;
}

/**
 * 读取本地图片节点或素材，并返回预算内的缩略图。
 * @param context 工具上下文
 * @param args nodeIds / assetIds
 * @param encodeImage 可替换缩略图编码器
 * @returns 图片 data URL
 */
export const executeInspectImage = async (
  context: AgentToolContext,
  args: Record<string, unknown>,
  encodeImage: (blob: Blob) => Promise<string> = imageBlobToThumbnailDataUrl,
): Promise<AgentToolResult> => {
  const canvas = await context.store.get<CanvasRecord>(LOCAL_CANVAS_COLLECTION, context.canvasId);
  if (!canvas) throw new LocalContentError("画布不存在", 404, 30001);
  const nodeIds = new Set(
    arrayField(args, "nodeIds").filter((item): item is string => typeof item === "string"),
  );
  const fromNodes = arrayField(recordOf(canvas.payload_json), "nodes")
    .filter((item) => nodeIds.has(stringField(item, "id")))
    .map((item) => {
      const data = recordOf(recordOf(item)?.data) ?? {};
      return stringField(data, "assetId") || stringField(data, "src").replace(/^local-asset:/u, "");
    })
    .filter(Boolean);
  const assetIds = arrayField(args, "assetIds").filter(
    (item): item is string => typeof item === "string",
  );
  const encoded: string[] = [];
  for (const id of [...fromNodes, ...assetIds].slice(0, 4)) {
    const blob = await context.store.readFile(id);
    if (blob) encoded.push(await encodeImage(blob));
  }
  if (encoded.length === 0) {
    throw new LocalContentError("没有可读取的本地图片", 404, 40007);
  }
  const images = packLocalImageDataUrls(encoded);
  if (images.length === 0) {
    throw new LocalContentError("图片缩略图超过模型附件预算", 413, 59014);
  }
  return {
    content: `已读取 ${images.length} 张本地图片缩略图，并附在下一轮请求中。`,
    images,
  };
};
