import type { CanvasPatchDto } from "@/api/agent/type";
import { publishCanvasPatch } from "@/utils/agent/patch-bus";
import { diffGraph } from "@/utils/canvas/graph-changes";

import { LocalContentError } from "./errors";
import { arrayField, numberField, recordOf, stringField } from "./request-helpers";
import { LOCAL_CANVAS_COLLECTION } from "./route-helpers";
import { newLocalId, type LocalContentStore } from "./store";
import { imageBlobToThumbnailDataUrl, packLocalImageDataUrls } from "./agent-tools-media";
import { agentTool } from "./agent-tools-schema";
import type { AgentToolContext, AgentToolResult } from "./agent-tools-schema";

/** 视频工具声明。 */
export const videoAgentTools = [
  agentTool(
    "canvas_inspect_video",
    "查看本地视频节点的画面。浏览器从本地文件均匀抽取最多 6 帧，结果只作当前这一轮模型资料。",
    {
      nodeId: { type: "string" },
      count: { type: "integer", minimum: 1, maximum: 6 },
    },
    ["nodeId"],
  ),
  agentTool(
    "canvas_capture_frame",
    "从本地视频截取 1 到 6 帧，保存为用户素材并创建图片节点；可选连接到下一镜节点。免费且可撤销。",
    {
      nodeId: { type: "string" },
      frames: {
        type: "array",
        minItems: 1,
        maxItems: 6,
        items: {
          type: "object",
          required: ["at"],
          properties: {
            at: {
              anyOf: [
                { type: "string", enum: ["first", "last"] },
                { type: "number", minimum: 0 },
              ],
            },
            connectTo: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
    ["nodeId", "frames"],
  ),
];

/** 帧位置。 */
export type VideoFramePosition = number | "first" | "last";

/** 从视频 Blob 提取的一帧。 */
export interface ExtractedVideoFrame {
  /** 实际秒数。 */
  at: number;
  /** JPEG 图片。 */
  blob: Blob;
}

/** 本地视频抽帧结果。 */
export interface ExtractedVideo {
  /** 视频时长，秒。 */
  duration: number;
  /** 视频宽度。 */
  width: number;
  /** 视频高度。 */
  height: number;
  /** 按请求顺序返回的帧。 */
  frames: ExtractedVideoFrame[];
}

/** 可替换的浏览器视频抽取器。 */
export type VideoFrameExtractor = (
  blob: Blob,
  positions: VideoFramePosition[],
) => Promise<ExtractedVideo>;

/** 本地画布原始记录。 */
interface CanvasRecord {
  /** 画布 ID。 */
  id: string;
  /** 版本。 */
  revision: number;
  /** 最近更新时间。 */
  updated_at: string;
  /** 图谱。 */
  payload_json: Record<string, unknown>;
}

/** 画布节点。 */
type VideoGraphNode = Record<string, unknown> & {
  /** 节点 ID。 */
  id: string;
  /** 坐标。 */
  position?: { x: number; y: number };
  /** 业务数据。 */
  data?: Record<string, unknown>;
};

/**
 * 均匀计算视频采样时间，包含首尾。
 * @param duration 视频时长，秒
 * @param count 帧数
 * @returns 秒数列表
 */
export const sampleFrameTimes = (duration: number, count: number): number[] => {
  const limit = Math.max(0.05, duration - 0.05);
  const n = Math.min(6, Math.max(1, Math.trunc(count)));
  if (n === 1) return [0];
  return Array.from({ length: n }, (_, index) => (limit * index) / (n - 1));
};

/**
 * 浏览器默认抽帧：用本地 Blob 播放并绘制到 canvas，不访问服务器。
 * @param blob 视频文件
 * @param positions 请求位置
 * @returns 抽帧结果
 */
export const extractLocalVideoFrames: VideoFrameExtractor = async (blob, positions) => {
  if (typeof document === "undefined") {
    throw new LocalContentError("当前环境不支持浏览器视频抽帧", 503, 59013);
  }
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  video.playsInline = true;
  video.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("读取视频信息超时")), 8000);
      video.addEventListener(
        "loadedmetadata",
        () => {
          window.clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      video.addEventListener(
        "error",
        () => {
          window.clearTimeout(timer);
          reject(new Error("视频无法解码"));
        },
        { once: true },
      );
    });
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const maxAt = Math.max(0, duration - 0.05);
    const times = positions.map((position) =>
      position === "first" ? 0 : position === "last" ? maxAt : Math.min(position, maxAt),
    );
    const frames: ExtractedVideoFrame[] = [];
    for (const at of times) {
      video.currentTime = at;
      await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error("视频截帧超时")), 8000);
        video.addEventListener(
          "seeked",
          () => {
            window.clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      const scale = Math.min(1, 1024 / (video.videoWidth || 1024));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("浏览器不支持视频截帧");
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const image = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (value) => (value ? resolve(value) : reject(new Error("视频截帧失败"))),
          "image/jpeg",
          0.78,
        ),
      );
      frames.push({ at, blob: image });
    }
    return { duration, width: video.videoWidth, height: video.videoHeight, frames };
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
};

/**
 * 读取本地画布。
 * @param context 工具上下文
 * @returns 画布和图谱节点
 */
const loadCanvas = async (
  context: AgentToolContext,
): Promise<{ canvas: CanvasRecord; nodes: VideoGraphNode[]; edges: Record<string, unknown>[] }> => {
  const canvas = await context.store.get<CanvasRecord>(LOCAL_CANVAS_COLLECTION, context.canvasId);
  if (!canvas) throw new LocalContentError("画布不存在", 404, 30001);
  const payload = recordOf(canvas.payload_json) ?? {};
  return {
    canvas,
    nodes: arrayField(payload, "nodes").filter(
      (item): item is VideoGraphNode => !!recordOf(item) && typeof recordOf(item)?.id === "string",
    ),
    edges: arrayField(payload, "edges").filter(
      (item): item is Record<string, unknown> => !!recordOf(item),
    ),
  };
};

/**
 * 读取节点本地二进制。
 * @param store 本地存储
 * @param node 视频节点
 * @returns 视频 Blob 和 asset ID
 */
const videoBlob = async (
  store: LocalContentStore,
  node: VideoGraphNode,
): Promise<{ id: string; blob: Blob }> => {
  const data = recordOf(node.data) ?? {};
  if (stringField(data, "kind") !== "video") {
    throw new LocalContentError(`节点 ${node.id} 不是视频`, 400, 59013);
  }
  const id = stringField(data, "assetId") || stringField(data, "src").replace(/^local-asset:/u, "");
  const blob = id ? await store.readFile(id) : undefined;
  if (!blob || !blob.type.startsWith("video/")) {
    throw new LocalContentError("视频产物已从本机清除，请重新生成或导入", 404, 40007);
  }
  return { id, blob };
};

/**
 * 查看本地视频并返回采样帧。
 * @param context 工具上下文
 * @param args 工具参数
 * @param extractor 可替换抽帧器
 * @param encodeImage 可替换缩略图编码器
 * @returns 帧 data URL 和文字说明
 */
export const executeInspectVideo = async (
  context: AgentToolContext,
  args: Record<string, unknown>,
  extractor: VideoFrameExtractor = extractLocalVideoFrames,
  encodeImage: (blob: Blob) => Promise<string> = imageBlobToThumbnailDataUrl,
): Promise<AgentToolResult> => {
  const nodeId = stringField(args, "nodeId");
  const { nodes } = await loadCanvas(context);
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) throw new LocalContentError(`节点 ${nodeId} 不存在`, 404, 30001);
  const source = await videoBlob(context.store, node);
  const count = Math.min(6, Math.max(1, numberField(args, "count") ?? 6));
  const metadata = await extractor(source.blob, ["first"]);
  const finalExtracted = await extractor(source.blob, sampleFrameTimes(metadata.duration, count));
  const images = packLocalImageDataUrls(
    await Promise.all(finalExtracted.frames.map((frame) => encodeImage(frame.blob))),
  );
  if (images.length === 0) {
    throw new LocalContentError("视频缩略图超过模型附件预算", 413, 59013);
  }
  const label = stringField(recordOf(node.data), "label") || node.id;
  return {
    content: `视频节点 ${node.id}「${label}」，时长 ${finalExtracted.duration.toFixed(1)} 秒。已附 ${images.length} 帧；仅分析画面，未分析音频。`,
    images,
  };
};

/**
 * 截帧、保存本地文件、创建图片节点并连线。
 * @param context 工具上下文
 * @param args 工具参数
 * @param extractor 可替换抽帧器
 * @returns 新节点
 */
export const executeCaptureFrame = async (
  context: AgentToolContext,
  args: Record<string, unknown>,
  extractor: VideoFrameExtractor = extractLocalVideoFrames,
): Promise<AgentToolResult> => {
  if (!["all", "storyboard", "drama"].includes(context.mode)) {
    throw new LocalContentError("当前模式不能修改画布", 409, 59013);
  }
  const nodeId = stringField(args, "nodeId");
  const requests = arrayField(args, "frames").slice(0, 6);
  if (requests.length === 0) throw new LocalContentError("frames 需要 1–6 项", 400, 59013);
  const { canvas, nodes, edges } = await loadCanvas(context);
  const sourceNode = nodes.find((item) => item.id === nodeId);
  if (!sourceNode) throw new LocalContentError(`节点 ${nodeId} 不存在`, 404, 30001);
  const knownNodeIds = new Set(nodes.map((node) => node.id));
  const connections = requests.map((item) =>
    arrayField(item, "connectTo").filter((target): target is string => typeof target === "string"),
  );
  for (const targets of connections) {
    for (const target of targets) {
      if (!knownNodeIds.has(target)) {
        throw new LocalContentError(`连线目标 ${target} 不存在`, 404, 30001);
      }
    }
  }
  const source = await videoBlob(context.store, sourceNode);
  const positions = requests.map((item) => {
    const at = recordOf(item)?.at;
    return at === "first" || at === "last" ? at : Math.max(0, typeof at === "number" ? at : 0);
  });
  const extracted = await extractor(source.blob, positions);
  const payload = recordOf(canvas.payload_json) ?? {};
  const nextNodes = structuredClone(nodes);
  const nextEdges = structuredClone(edges);
  const created: Array<{ node_id: string; at: number; label: string; connect_to: string[] }> = [];
  for (const [index, frame] of extracted.frames.entries()) {
    const assetId = newLocalId();
    const file = await context.store.putFile(assetId, frame.blob, {
      fileName: `frame-${frame.at.toFixed(1)}s.jpg`,
      mimeType: frame.blob.type || "image/jpeg",
    });
    const id = `n_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const label = `视频帧 · ${frame.at.toFixed(1)}s`;
    const connectTo = (connections[index] ?? []).filter((target) => target !== id);
    nextNodes.push({
      id,
      type: "canvas",
      position: {
        x: (sourceNode.position?.x ?? 0) + 360 + (index % 2) * 300,
        y: (sourceNode.position?.y ?? 0) + Math.floor(index / 2) * 240,
      },
      data: {
        kind: "image",
        label,
        assetId,
        src: `local-asset:${assetId}`,
        mediaType: "image",
        fileName: file.fileName,
        uploaded: true,
        origins: [`video:${nodeId}@${frame.at.toFixed(3)}`],
        outputs: [],
      },
    });
    nextEdges.push({
      id: `e_${crypto.randomUUID().slice(0, 8)}`,
      source: nodeId,
      target: id,
    });
    for (const target of connectTo) {
      nextEdges.push({
        id: `e_${crypto.randomUUID().slice(0, 8)}`,
        source: id,
        target,
      });
    }
    created.push({ node_id: id, at: frame.at, label, connect_to: connectTo });
  }
  const saved = await context.store.update<CanvasRecord>(
    LOCAL_CANVAS_COLLECTION,
    canvas.id,
    (current) => {
      if (!current) throw new LocalContentError("画布不存在", 404, 30001);
      if (current.revision !== canvas.revision) {
        throw new LocalContentError("画布已被修改，请刷新后重试", 409, 30002);
      }
      return {
        ...current,
        payload_json: { ...payload, nodes: nextNodes, edges: nextEdges },
        revision: current.revision + 1,
        updated_at: new Date().toISOString(),
      };
    },
  );
  if (!saved) throw new LocalContentError("本地画布保存失败", 502, 30002);
  const changes = diffGraph(
    { nodes: nodes as never[], edges: edges as never[] },
    { nodes: nextNodes as never[], edges: nextEdges as never[] },
  );
  if (changes.length > 0) {
    const patch: CanvasPatchDto = {
      mutation_id: crypto.randomUUID(),
      run_id: context.runId,
      canvas_id: context.canvasId,
      kind: "frames",
      revision_before: canvas.revision,
      revision_after: saved.revision,
      changes,
    };
    publishCanvasPatch(patch);
  }
  return {
    content: JSON.stringify({ ok: true, frames: created, revision: saved.revision }),
  };
};

/**
 * 执行视频工具。
 * @param context 工具上下文
 * @param name 工具名
 * @param args 工具参数
 * @param extractor 可替换抽帧器
 * @returns 工具结果
 */
export const executeVideoTool = async (
  context: AgentToolContext,
  name: string,
  args: Record<string, unknown>,
  extractor: VideoFrameExtractor = extractLocalVideoFrames,
): Promise<AgentToolResult | undefined> => {
  if (name === "canvas_inspect_video") return executeInspectVideo(context, args, extractor);
  if (name === "canvas_capture_frame") return executeCaptureFrame(context, args, extractor);
  return undefined;
};
