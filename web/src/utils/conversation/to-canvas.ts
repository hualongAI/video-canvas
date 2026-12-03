import type { CanvasGraphDto, PersistedCanvasNodeDto } from "@/api/canvas/type";
import type { RecordDto } from "@/api/conversation/type";
import type { TaskOutput, TaskView } from "@/api/generation-task/type";
import type { NodeOutput } from "@/types";
import { DEFAULT_NODE_SIZE } from "@/utils/canvas/placement";

/** 发到画布只处理能在画布里继续编排的图片和视频 */
type SendableMediaType = "image" | "video";

/** 画布实际会持久化的产物字段；API 的节点 DTO 暂未声明，这里按序列化器的真实结构补上 */
type CanvasNodeWithOutputs = PersistedCanvasNodeDto & {
  data: PersistedCanvasNodeDto["data"] & {
    outputs?: NodeOutput[];
    activeOutputId?: string;
  };
};

/** 节点之间的横向间距（像素），沿用画布已有素材节点的排布 */
const NODE_GAP = 40;

/** 节点标题最多取提示词多少字 */
const LABEL_LIMIT = 40;

/** 画布标题最多取提示词多少字 */
const TITLE_LIMIT = 30;

/** 一份可发送的产出：所属任务、产出本身和它在画布里的节点种类 */
export type SendableOutput = {
  task: TaskView;
  output: TaskOutput;
  mediaType: SendableMediaType;
};

/**
 * 产出的媒体类型能否发到画布：有地址和素材 id 的图片、视频才行，文本和音频不参与。
 * @param output 任务产出
 * @returns 可发送时返回 image / video，否则返回 null
 */
function sendableMediaType(output: TaskOutput): SendableMediaType | null {
  if (!output.url || output.asset_id === undefined || output.asset_id === null) return null;
  const type = output.media_type.toLowerCase();
  if (type.startsWith("image")) return "image";
  if (type.startsWith("video")) return "video";
  return null;
}

/**
 * 某个任务的一份产出能不能单独发到画布：任务成功且产出是图片或视频。
 * @param task 产出所属的任务
 * @param output 任务产出
 * @returns 可发送时返回产出描述，否则返回 null
 */
export function sendableOutput(task: TaskView, output: TaskOutput): SendableOutput | null {
  if (task.status !== "succeeded") return null;
  const mediaType = sendableMediaType(output);
  return mediaType ? { task, output, mediaType } : null;
}

/**
 * 一条记录里可以发到画布的成功产出。
 * @param tasks 记录的任务快照，任务库里的最新版本优先
 * @returns 任务和它的一份可发送产出
 */
function recordSendableOutputs(tasks: TaskView[]): SendableOutput[] {
  return tasks.flatMap((task) =>
    (task.outputs ?? []).flatMap((output) => {
      const sendable = sendableOutput(task, output);
      return sendable ? [sendable] : [];
    }),
  );
}

/**
 * 这条记录里有没有可以发到画布的成功产出。
 * @param tasks 记录的任务快照
 * @returns 有图片或视频产出时为 true
 */
export function hasSendableOutputs(tasks: TaskView[]): boolean {
  return recordSendableOutputs(tasks).length > 0;
}

/** 一份产出对应的画布节点：带完成态和当前版本，打开画布即可继续编排 */
function outputNode(
  record: RecordDto,
  sendable: SendableOutput,
  index: number,
): CanvasNodeWithOutputs {
  const { task, output, mediaType } = sendable;
  const prompt = record.prompt.trim();
  const assetId = String(output.asset_id);
  const nodeOutput: NodeOutput = {
    id: assetId,
    src: output.url!,
    mediaType,
    assetId,
    taskId: String(task.id),
    model: record.modelId,
    createdAt: Date.parse(task.finished_at ?? task.created_at) || 0,
  };
  return {
    id: `node-${assetId}`,
    type: "canvas",
    position: { x: index * (DEFAULT_NODE_SIZE.width + NODE_GAP), y: 0 },
    data: {
      kind: mediaType,
      label: prompt.slice(0, LABEL_LIMIT) || "生成结果",
      prompt,
      model: record.modelId,
      status: "done",
      src: output.url!,
      mediaType,
      assetId,
      outputs: [nodeOutput],
      activeOutputId: assetId,
      taskId: String(task.id),
    },
  };
}

/**
 * 把一条记录里的成功产出转成画布图：每个产出一个图片 / 视频节点，从原点起横向排成一行。
 * @param record 记录
 * @param tasks 记录的任务快照，任务库里的最新版本优先
 * @returns 新画布的初始图谱
 */
export function buildRecordCanvasGraph(record: RecordDto, tasks: TaskView[]): CanvasGraphDto {
  const nodes: CanvasNodeWithOutputs[] = [];
  const seen = new Set<string>();
  for (const sendable of recordSendableOutputs(tasks)) {
    const assetId = String(sendable.output.asset_id);
    if (seen.has(assetId)) continue;
    seen.add(assetId);
    nodes.push(outputNode(record, sendable, nodes.length));
  }
  return { nodes, edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
}

/**
 * 把一份产出单独转成画布图：只有一个节点，放在原点。
 * 产出不可发送（文本、音频或缺地址）时返回空图。
 * @param record 产出所在的记录
 * @param task 产出所属的任务
 * @param output 任务产出
 * @returns 新画布的初始图谱
 */
export function buildOutputCanvasGraph(
  record: RecordDto,
  task: TaskView,
  output: TaskOutput,
): CanvasGraphDto {
  const sendable = sendableOutput(task, output);
  return {
    nodes: sendable ? [outputNode(record, sendable, 0)] : [],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

/**
 * 用提示词给新画布起标题：取前 30 字，空提示词回退「对话生成」。
 * @param record 记录
 * @returns 画布标题
 */
export function recordCanvasTitle(record: RecordDto): string {
  return record.prompt.trim().slice(0, TITLE_LIMIT) || "对话生成";
}
