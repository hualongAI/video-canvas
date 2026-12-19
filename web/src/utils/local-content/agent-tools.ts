import type {
  AgentApprovalDto,
  AgentGenerateItem,
  AgentGeneratePayload,
  CanvasPatchDto,
} from "@/api/agent/type";
import type { CreateTaskRequest, TaskView } from "@/api/generation-task/type";
import service from "@/utils/requests/service";
import { publishCanvasPatch } from "@/utils/agent/patch-bus";
import { diffGraph } from "@/utils/canvas/graph-changes";

import {
  canvasDeleteAgentTools,
  executeApprovedCanvasDelete,
  executeCanvasDelete,
} from "./agent-tools-canvas";
import { dramaAgentTools, executeApprovedDrama, executeDramaTool } from "./agent-tools-drama";
import { executeInspectImage } from "./agent-tools-image";
import { executeSkillTool, skillAgentTools } from "./agent-tools-skills";
import { agentTool as tool } from "./agent-tools-schema";
import type { AgentToolContext, AgentToolResult, LocalAgentTool } from "./agent-tools-schema";
import { executeVideoTool, videoAgentTools } from "./agent-tools-video";
import { executeWebTool, webAgentTools } from "./agent-tools-web";
import { LocalContentError } from "./errors";
import { arrayField, booleanField, numberField, recordOf, stringField } from "./request-helpers";
import type { LocalContentStore } from "./store";

export type { AgentToolContext, AgentToolResult, LocalAgentTool };

type CanvasRecord = {
  id: string;
  title: string;
  revision: number;
  payload_json: Record<string, unknown>;
};

type GraphNode = Record<string, unknown> & {
  id: string;
  type?: string;
  position?: { x: number; y: number };
  data?: Record<string, unknown>;
};

type GraphEdge = Record<string, unknown> & {
  id: string;
  source: string;
  target: string;
};

const stringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const opSchema = {
  type: "object",
  required: ["op"],
  properties: {
    op: {
      enum: ["create_node", "update_node", "create_group", "set_group", "connect", "move"],
    },
    tempId: { type: "string" },
    id: { type: "string" },
    kind: { enum: ["script", "image", "video", "audio", "character", "storyboard"] },
    label: { type: "string" },
    prompt: { type: "string" },
    model: { type: "string" },
    mode: {
      enum: ["t2v", "i2v", "omni", "flf", "edit", "extend", "upscale", "t2i", "i2i"],
    },
    params: { type: "object" },
    parentGroup: { type: "string" },
    assetId: { type: "string" },
    position: {
      type: "object",
      required: ["x", "y"],
      properties: { x: { type: "number" }, y: { type: "number" } },
    },
    memberIds: { type: "array", items: { type: "string" } },
    addMembers: { type: "array", items: { type: "string" } },
    removeMembers: { type: "array", items: { type: "string" } },
    source: { type: "string" },
    target: { type: "string" },
    character: { type: "object" },
    storyboard: { type: "object" },
  },
  additionalProperties: false,
};

/** 最小但可实际执行的常用 Agent 工具目录；参数结构沿用现有 Go 工具契约。 */
export const localAgentTools: readonly LocalAgentTool[] = [
  tool(
    "canvas_get_state",
    "读取本地画布。不传参数返回目录；传 nodeIds 返回完整节点和连线。修改已有节点前必须先读。",
    {
      nodeIds: { type: "array", items: { type: "string" } },
      groupId: { type: "string" },
    },
  ),
  tool(
    "canvas_apply_ops",
    "对本地画布批量新建、修改、分组、连线或移动；整批有错则整批不生效。",
    {
      ops: {
        type: "array",
        minItems: 1,
        maxItems: 30,
        items: opSchema,
      },
    },
    ["ops"],
  ),
  tool(
    "canvas_arrange",
    "把组内成员或指定节点排成一行、一列或网格。",
    {
      groupId: { type: "string" },
      nodeIds: { type: "array", items: { type: "string" } },
      layout: { enum: ["row", "column", "grid"] },
    },
    ["layout"],
  ),
  ...canvasDeleteAgentTools,
  tool(
    "model_list",
    "列出当前账号可用的生成模型和能力参数。",
    { kind: { enum: ["image", "video", "audio"] } },
    ["kind"],
  ),
  tool(
    "generate_media",
    "为已配置模型和提示词的本地节点申请生成；先创建审批，用户批准后才提交任务。",
    {
      items: {
        type: "array",
        minItems: 1,
        maxItems: 8,
        items: {
          type: "object",
          required: ["nodeId"],
          properties: { nodeId: { type: "string" } },
        },
      },
      reason: { type: "string" },
      wait: { type: "boolean" },
    },
    ["items"],
  ),
  tool(
    "task_get",
    "查询本地生成任务的状态、进度、失败原因和产物。",
    { taskId: { type: "string" } },
    ["taskId"],
  ),
  ...skillAgentTools,
  tool("canvas_inspect_image", "读取本地图片节点的实际画面；返回的图片会附到下一次模型请求。", {
    nodeIds: { type: "array", items: { type: "string" } },
    assetIds: { type: "array", items: { type: "string" } },
  }),
  ...videoAgentTools,
  ...webAgentTools,
  ...dramaAgentTools,
];

const LAYOUT_TOOLS = new Set([
  "canvas_arrange",
  "canvas_delete",
  "generate_media",
  "canvas_capture_frame",
]);
const DRAMA_TOOLS = new Set([
  "drama_read",
  "drama_update_outline",
  "drama_update_episode",
  "drama_update_segment",
  "drama_run_job",
]);

/**
 * 按任务模式筛出可下发给模型的工具，语义与后端 AgentToolDecls 一致。
 * @param mode 任务模式
 * @returns 当前模式可用的工具声明
 */
export const agentToolsForMode = (mode: string): readonly LocalAgentTool[] => {
  const normalized = mode || "all";
  return localAgentTools.filter((item) => {
    if (DRAMA_TOOLS.has(item.name)) return normalized === "drama";
    if (LAYOUT_TOOLS.has(item.name)) {
      return normalized === "all" || normalized === "storyboard" || normalized === "drama";
    }
    return normalized !== "admin";
  });
};

const canvasData = async (
  context: AgentToolContext,
): Promise<{ canvas: CanvasRecord; nodes: GraphNode[]; edges: GraphEdge[] }> => {
  const { handleCanvasRequest } = await import("./canvas-routes");
  const response = await handleCanvasRequest({
    url: `/canvas/${encodeURIComponent(context.canvasId)}`,
    method: "get",
  });
  const canvas = recordOf(response?.data) as CanvasRecord | undefined;
  if (!canvas) throw new LocalContentError("画布不存在", 404, 30001);
  const payload = recordOf(canvas.payload_json) ?? {};
  return {
    canvas,
    nodes: arrayField(payload, "nodes") as GraphNode[],
    edges: arrayField(payload, "edges") as GraphEdge[],
  };
};

const saveCanvasGraph = async (
  context: AgentToolContext,
  canvas: CanvasRecord,
  nodes: GraphNode[],
  edges: GraphEdge[],
  beforeNodes: GraphNode[],
  beforeEdges: GraphEdge[],
  touchedIds: string[],
) => {
  const { handleCanvasRequest } = await import("./canvas-routes");
  const payload = { ...canvas.payload_json, nodes, edges };
  const response = await handleCanvasRequest({
    url: `/canvas/${encodeURIComponent(canvas.id)}`,
    method: "put",
    data: { revision: canvas.revision, payload_json: payload },
  });
  const saved = recordOf(response?.data) as CanvasRecord | undefined;
  if (!saved) throw new LocalContentError("本地画布保存失败", 502, 30002);
  const changes = diffGraph(
    { nodes: beforeNodes as never[], edges: beforeEdges as never[] },
    { nodes: nodes as never[], edges: edges as never[] },
  );
  if (changes.length > 0) {
    const patch: CanvasPatchDto = {
      mutation_id: crypto.randomUUID(),
      run_id: context.runId,
      canvas_id: context.canvasId,
      kind: "apply_ops",
      revision_before: canvas.revision,
      revision_after: saved.revision,
      changes,
    };
    publishCanvasPatch(patch);
  }
  return { saved, changes, touchedIds };
};

const nodeData = (node: GraphNode): Record<string, unknown> => {
  node.data ??= {};
  return node.data;
};

const resolveId = (id: string, tempIds: Map<string, string>): string => tempIds.get(id) ?? id;

const newNode = (
  id: string,
  kind: string,
  data: Record<string, unknown>,
  position: { x: number; y: number },
): GraphNode => ({
  id,
  type: "canvas",
  position,
  data: {
    kind,
    label:
      typeof data.label === "string" && data.label.trim()
        ? data.label
        : kind === "script"
          ? "文本"
          : kind === "image"
            ? "图片"
            : kind === "video"
              ? "视频"
              : kind === "audio"
                ? "音频"
                : kind,
    ...data,
  },
});

const applyOpsToGraph = async (
  context: AgentToolContext,
  nodes: GraphNode[],
  edges: GraphEdge[],
  rawOps: unknown[],
) => {
  if (rawOps.length === 0 || rawOps.length > 30)
    throw new LocalContentError("一次需要 1–30 项画布操作", 400, 30003);
  const tempIds = new Map<string, string>();
  const created = new Set<string>();
  const touched: string[] = [];
  for (const [index, raw] of rawOps.entries()) {
    const op = recordOf(raw);
    if (!op) throw new LocalContentError(`第 ${index + 1} 项操作格式错误`, 400, 30003);
    const kind = stringField(op, "op");
    if (kind === "create_node" || kind === "create_group") {
      const tempId = stringField(op, "tempId");
      const id = `${kind === "create_group" ? "g" : "n"}_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
      if (tempId) tempIds.set(tempId, id);
      const data = {
        ...(kind === "create_node"
          ? {
              kind: stringField(op, "kind") || "script",
              label: stringField(op, "label"),
              prompt: stringField(op, "prompt"),
              model: stringField(op, "model"),
              params: recordOf(op.params) ?? {},
              ...(stringField(op, "mode") && {
                params: { ...(recordOf(op.params) ?? {}), op: stringField(op, "mode") },
              }),
              ...(stringField(op, "assetId") && {
                assetId: stringField(op, "assetId"),
                src: `local-asset:${stringField(op, "assetId")}`,
                uploaded: true,
                origins: [],
                outputs: [],
              }),
              ...(recordOf(op.character) && { character: op.character }),
              ...(recordOf(op.storyboard) && { storyboard: op.storyboard }),
            }
          : {
              kind: "group",
              label: stringField(op, "label") || "分组",
              color: stringField(op, "color"),
              labelColor: stringField(op, "labelColor"),
            }),
      };
      const position = recordOf(op.position);
      nodes.push(
        kind === "create_group"
          ? {
              id,
              type: "group",
              position: {
                x: numberField(position, "x") ?? 0,
                y: numberField(position, "y") ?? 0,
              },
              width: 320,
              height: 240,
              data,
            }
          : newNode(id, stringField(op, "kind") || "script", data, {
              x: numberField(position, "x") ?? nodes.length * 280,
              y: numberField(position, "y") ?? 0,
            }),
      );
      created.add(id);
      touched.push(id);
      continue;
    }
    if (kind === "connect") {
      const source = resolveId(stringField(op, "source"), tempIds);
      const target = resolveId(stringField(op, "target"), tempIds);
      if (!nodes.some((node) => node.id === source) || !nodes.some((node) => node.id === target))
        throw new LocalContentError(`第 ${index + 1} 项连线节点不存在`, 400, 30003);
      if (!edges.some((edge) => edge.source === source && edge.target === target)) {
        edges.push({ id: `e_${crypto.randomUUID().slice(0, 8)}`, source, target });
      }
      continue;
    }
    const id = resolveId(stringField(op, "id"), tempIds);
    const node = nodes.find((item) => item.id === id);
    if (!node) throw new LocalContentError(`第 ${index + 1} 项节点不存在`, 400, 30003);
    if (!created.has(id) && !context.readNodes.has(id))
      throw new LocalContentError(
        `修改节点 ${id} 前必须先调用 canvas_get_state 读取详情`,
        409,
        60015,
      );
    if (kind === "move" || kind === "set_group") {
      const position = recordOf(op.position);
      if (position)
        node.position = {
          x: numberField(position, "x") ?? node.position?.x ?? 0,
          y: numberField(position, "y") ?? node.position?.y ?? 0,
        };
      if (kind === "set_group") {
        const data = nodeData(node);
        if (typeof op.color === "string") data.color = op.color;
        if (typeof op.labelColor === "string") data.labelColor = op.labelColor;
        const add = stringArray(op.addMembers).map((member) => resolveId(member, tempIds));
        const remove = new Set(
          stringArray(op.removeMembers).map((member) => resolveId(member, tempIds)),
        );
        for (const memberId of add) {
          const member = nodes.find((item) => item.id === memberId);
          if (member) member.parentId = id;
        }
        for (const member of remove.size ? nodes : []) {
          if (remove.has(member.id) && member.parentId === id) delete member.parentId;
        }
      }
      touched.push(id);
      continue;
    }
    if (kind === "update_node") {
      const data = nodeData(node);
      if (typeof op.label === "string") data.label = op.label;
      if (typeof op.prompt === "string") {
        data.prompt = op.prompt;
        data.params = { ...(recordOf(data.params) ?? {}), prompt: op.prompt };
      }
      if (typeof op.model === "string") data.model = op.model;
      if (typeof op.mode === "string")
        data.params = { ...(recordOf(data.params) ?? {}), op: op.mode };
      if (recordOf(op.params))
        data.params = { ...(recordOf(data.params) ?? {}), ...recordOf(op.params) };
      touched.push(id);
      continue;
    }
    throw new LocalContentError(`不支持的操作 ${kind}`, 400, 30003);
  }
  return { nodes, edges, touched };
};

const executeGenerateApproval = async (
  context: AgentToolContext,
  args: Record<string, unknown>,
): Promise<AgentToolResult> => {
  const { nodes, edges } = await canvasData(context);
  const ids = arrayField(args, "items")
    .flatMap((item) => {
      const id = stringField(item, "nodeId");
      return id ? [id] : [];
    })
    .slice(0, 8);
  if (ids.length === 0) throw new LocalContentError("没有要生成的节点", 400, 30003);
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const generation: Array<Record<string, unknown>> = [];
  const items: AgentGenerateItem[] = [];
  for (const id of ids) {
    const node = nodeById.get(id);
    if (!node) throw new LocalContentError(`节点 ${id} 不存在`, 404, 30001);
    const data = nodeData(node);
    const model = stringField(data, "model");
    const kind = stringField(data, "kind");
    const prompt = stringField(recordOf(data.params), "prompt") || stringField(data, "prompt");
    if (!model || !prompt) throw new LocalContentError(`节点 ${id} 还没有模型或提示词`, 409, 60003);
    const refs = edges
      .filter((edge) => edge.target === id)
      .map((edge) => nodeById.get(edge.source))
      .filter((source): source is GraphNode => !!source);
    const input = {
      ...(recordOf(data.params) ?? {}),
      prompt,
      images: refs
        .filter((source) => ["image", "character"].includes(stringField(source.data, "kind")))
        .map(
          (source) =>
            stringField(source.data, "assetId") ||
            stringField(source.data, "src").replace(/^local-asset:/, ""),
        )
        .filter(Boolean),
      videos: refs
        .filter((source) => stringField(source.data, "kind") === "video")
        .map((source) => stringField(source.data, "assetId"))
        .filter(Boolean),
      audios: refs
        .filter((source) => stringField(source.data, "kind") === "audio")
        .map((source) => stringField(source.data, "assetId"))
        .filter(Boolean),
    };
    generation.push({ node_id: id, kind, model_id: model, input });
    items.push({
      node_id: id,
      label: stringField(data, "label") || id,
      model_key: model,
      model_name: model,
      price: 0,
      count: 1,
    });
  }
  const payload: AgentGeneratePayload = {
    reason: stringField(args, "reason") || "Agent 申请生成画布节点",
    items,
  };
  return {
    content: "已创建生成审批，等待用户确认。",
    pause: true,
    approval: {
      kind: "generate",
      payload: payload as unknown as Record<string, unknown>,
      local_generation: {
        canvas_id: context.canvasId,
        tasks: generation,
        wait: agentGenerateWait(args),
      },
    },
  };
};

/**
 * 读取 generate_media.wait；模型没有显式传 false 时默认等待并跟进任务。
 * @param args 工具参数
 * @returns 是否在批准后等待任务
 */
export const agentGenerateWait = (args: Record<string, unknown>): boolean =>
  args.wait === undefined ? true : booleanField(args, "wait");

/** 执行一个由模型请求的本地工具。 */
export const executeAgentTool = async (
  context: AgentToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> => {
  if (name === "canvas_get_state") {
    const { nodes, edges } = await canvasData(context);
    const ids = stringArray(args.nodeIds);
    const groupId = stringField(args, "groupId");
    if (ids.length || groupId) {
      const selected = nodes.filter(
        (node) => ids.includes(node.id) || (groupId && node.parentId === groupId),
      );
      for (const node of selected) context.readNodes.add(node.id);
      const selectedIds = new Set(selected.map((node) => node.id));
      return {
        content: JSON.stringify({
          nodes: selected,
          edges: edges.filter(
            (edge) => selectedIds.has(edge.source) || selectedIds.has(edge.target),
          ),
        }),
      };
    }
    return {
      content: JSON.stringify({
        nodes: nodes.map((node) => ({
          id: node.id,
          kind: stringField(node.data, "kind"),
          label: stringField(node.data, "label"),
          parentId: node.parentId ?? null,
          hasOutput: arrayField(node.data, "outputs").length > 0,
          prompt:
            stringField(recordOf(node.data?.params), "prompt") || stringField(node.data, "prompt"),
        })),
        edges,
      }),
    };
  }
  if (name === "canvas_apply_ops") {
    const { canvas, nodes, edges } = await canvasData(context);
    const beforeNodes = structuredClone(nodes);
    const beforeEdges = structuredClone(edges);
    const applied = await applyOpsToGraph(context, nodes, edges, arrayField(args, "ops"));
    const saved = await saveCanvasGraph(
      context,
      canvas,
      applied.nodes,
      applied.edges,
      beforeNodes,
      beforeEdges,
      applied.touched,
    );
    return {
      content: JSON.stringify({
        created: saved.changes
          .filter((change) => change.op === "create")
          .map((change) => change.id),
        updated: saved.changes
          .filter((change) => change.op === "update")
          .map((change) => change.id),
        revision: saved.saved.revision,
      }),
    };
  }
  if (name === "canvas_arrange") {
    const { canvas, nodes, edges } = await canvasData(context);
    const beforeNodes = structuredClone(nodes);
    const ids = stringArray(args.nodeIds);
    const groupId = stringField(args, "groupId");
    const targets = nodes.filter(
      (node) => ids.includes(node.id) || (groupId && node.parentId === groupId),
    );
    const layout = stringField(args, "layout") || "grid";
    targets.forEach((node, index) => {
      node.position =
        layout === "row"
          ? { x: index * 300, y: 0 }
          : layout === "column"
            ? { x: 0, y: index * 240 }
            : { x: (index % 3) * 300, y: Math.floor(index / 3) * 240 };
    });
    const saved = await saveCanvasGraph(
      context,
      canvas,
      nodes,
      edges,
      beforeNodes,
      edges,
      targets.map((node) => node.id),
    );
    return {
      content: JSON.stringify({ arranged: targets.length, revision: saved.saved.revision }),
    };
  }
  if (name === "canvas_delete") return executeCanvasDelete(context, args);
  if (name === "model_list") {
    const kind = stringField(args, "kind");
    const list = await service.get<unknown[]>("/models", { kind });
    return { content: JSON.stringify(list ?? []) };
  }
  if (name === "generate_media") return executeGenerateApproval(context, args);
  if (name === "task_get") {
    const id = stringField(args, "taskId");
    const { handleTaskRequest } = await import("./task-routes");
    const response = await handleTaskRequest({
      url: `/generation-tasks/${encodeURIComponent(id)}`,
      method: "get",
    });
    return { content: JSON.stringify(response?.data ?? null) };
  }
  if (name === "canvas_inspect_image") {
    return executeInspectImage(context, args);
  }
  const skillResult = await executeSkillTool(context, name, args);
  if (skillResult) return skillResult;
  const videoResult = await executeVideoTool(context, name, args);
  if (videoResult) return videoResult;
  const webResult = await executeWebTool(context, name, args);
  if (webResult) return webResult;
  const dramaResult = await executeDramaTool(context, name, args);
  if (dramaResult) return dramaResult;
  throw new LocalContentError(`不支持的本地工具：${name}`, 400, 60003);
};

export { executeApprovedCanvasDelete, executeApprovedDrama };

/** 批准生成后通过任务适配器创建任务并写回本地画布。 */
export const executeApprovedGeneration = async (
  store: LocalContentStore,
  runId: string,
  approval: AgentApprovalDto,
  signal?: AbortSignal,
): Promise<TaskView[]> => {
  void store;
  const local = recordOf((approval as unknown as Record<string, unknown>).local_generation);
  const tasks = arrayField(local, "tasks");
  if (tasks.length === 0) throw new LocalContentError("审批没有可执行的生成参数", 409, 60003);
  const { handleCanvasRequest } = await import("./canvas-routes");
  const { handleTaskRequest } = await import("./task-routes");
  const canvasId = stringField(local, "canvas_id");
  const created: TaskView[] = [];
  for (const raw of tasks) {
    const item = recordOf(raw);
    if (!item) continue;
    const nodeId = stringField(item, "node_id");
    const kind = stringField(item, "kind");
    const modelId = stringField(item, "model_id");
    const input = recordOf(item.input) ?? {};
    const key = `${runId}:generate:${nodeId}`;
    const body: CreateTaskRequest = {
      kind,
      model_id: modelId,
      canvas_id: canvasId,
      node_id: nodeId,
      input,
    };
    const response = await handleTaskRequest({
      url: "/generation-tasks",
      method: "post",
      data: body,
      idempotencyKey: key,
      signal,
    });
    const first = recordOf(arrayField(recordOf(response?.data), "items")[0]);
    const task = recordOf(first?.task) as TaskView | undefined;
    if (task) created.push(task);
  }
  if (created.length === 0) throw new LocalContentError("生成任务没有创建成功", 502, 30015);
  const canvasResponse = await handleCanvasRequest({
    url: `/canvas/${encodeURIComponent(canvasId)}`,
    method: "get",
  });
  const canvas = recordOf(canvasResponse?.data) as CanvasRecord | undefined;
  if (canvas) {
    const payload = recordOf(canvas.payload_json) ?? {};
    const nodes = arrayField(payload, "nodes") as GraphNode[];
    const byNode = new Map(created.map((task) => [task.node_id, task]));
    for (const node of nodes) {
      const task = byNode.get(node.id);
      if (!task) continue;
      const data = nodeData(node);
      data.taskId = String(task.id);
      data.status = "running";
      data.taskIds = [...stringArray(data.taskIds), String(task.id)];
    }
    const response = await handleCanvasRequest({
      url: `/canvas/${encodeURIComponent(canvas.id)}`,
      method: "put",
      data: { revision: canvas.revision, payload_json: { ...payload, nodes } },
    });
    const saved = recordOf(response?.data) as CanvasRecord | undefined;
    if (saved) {
      const changes = diffGraph(
        {
          nodes: arrayField(payload, "nodes") as never[],
          edges: arrayField(payload, "edges") as never[],
        },
        { nodes, edges: arrayField(payload, "edges") as never[] },
      );
      publishCanvasPatch({
        mutation_id: crypto.randomUUID(),
        run_id: runId,
        canvas_id: canvasId,
        kind: "bind",
        revision_before: canvas.revision,
        revision_after: saved.revision,
        changes,
      });
    }
  }
  return created;
};
