import type { AgentApprovalDto, CanvasPatchDto } from "@/api/agent/type";
import { publishCanvasPatch } from "@/utils/agent/patch-bus";
import { diffGraph } from "@/utils/canvas/graph-changes";

import { LocalContentError } from "./errors";
import { arrayField, recordOf, stringField } from "./request-helpers";
import { LOCAL_CANVAS_COLLECTION } from "./route-helpers";
import { agentTool } from "./agent-tools-schema";
import type { AgentToolContext, AgentToolResult } from "./agent-tools-schema";

/** canvas_delete 的工具声明。 */
export const canvasDeleteAgentTools = [
  agentTool(
    "canvas_delete",
    "申请删除节点或连线。不会直接删除：会向用户展示确认卡片，本轮暂停，用户决定后才会执行。",
    {
      nodeIds: { type: "array", items: { type: "string" } },
      edgeIds: { type: "array", items: { type: "string" } },
      reason: { type: "string", description: "给用户看的理由" },
    },
    ["reason"],
  ),
];

/** 本地画布原始记录。 */
interface CanvasRecord {
  /** 画布 ID。 */
  id: string;
  /** 乐观锁版本。 */
  revision: number;
  /** 最近更新时间。 */
  updated_at: string;
  /** 完整图谱。 */
  payload_json: Record<string, unknown>;
}

/** 删除审批 payload。 */
interface DeletePayload {
  /** Agent 给出的理由。 */
  reason: string;
  /** 待删节点。 */
  node_ids: string[];
  /** 节点标题。 */
  labels: string[];
  /** 节点是否已有产物。 */
  outputs: boolean[];
  /** 待删连线。 */
  edge_ids: string[];
}

/**
 * 读取本地画布。
 * @param context 工具上下文
 * @returns 原始画布。
 */
const loadCanvas = async (context: AgentToolContext): Promise<CanvasRecord> => {
  const canvas = await context.store.get<CanvasRecord>(LOCAL_CANVAS_COLLECTION, context.canvasId);
  if (!canvas) throw new LocalContentError("画布不存在", 404, 30001);
  return canvas;
};

/**
 * 生成删除审批；本函数不修改画布。
 * @param context 工具上下文
 * @param args 工具参数
 * @returns 等待审批的删除结果
 */
export const executeCanvasDelete = async (
  context: AgentToolContext,
  args: Record<string, unknown>,
): Promise<AgentToolResult> => {
  if (!["all", "storyboard", "drama"].includes(context.mode)) {
    throw new LocalContentError("当前模式不能删除画布内容", 409, 59009);
  }
  const nodeIds = arrayField(args, "nodeIds").filter(
    (item): item is string => typeof item === "string",
  );
  const edgeIds = arrayField(args, "edgeIds").filter(
    (item): item is string => typeof item === "string",
  );
  if (nodeIds.length + edgeIds.length === 0) {
    throw new LocalContentError("没有指定要删除的节点或连线", 400, 59009);
  }
  const canvas = await loadCanvas(context);
  const payload = recordOf(canvas.payload_json) ?? {};
  const nodes = arrayField(payload, "nodes").flatMap((item) => {
    const node = recordOf(item);
    return node ? [node] : [];
  });
  const byId = new Map(nodes.map((node) => [stringField(node, "id"), node]));
  const labels: string[] = [];
  const outputs: boolean[] = [];
  for (const id of nodeIds) {
    const node = byId.get(id);
    if (!node) throw new LocalContentError(`节点 ${id} 不存在`, 404, 30001);
    const data = recordOf(node.data) ?? {};
    labels.push(stringField(data, "label") || id);
    outputs.push(
      arrayField(data, "outputs").length > 0 ||
        data.status === "done" ||
        typeof data.src === "string",
    );
    context.readNodes.add(id);
  }
  const deletePayload: DeletePayload = {
    reason: stringField(args, "reason").slice(0, 200),
    node_ids: nodeIds,
    labels,
    outputs,
    edge_ids: edgeIds,
  };
  return {
    content: "已提交给用户确认，等待决定。用户决定后才会删除。",
    pause: true,
    approval: {
      kind: "delete",
      payload: deletePayload as unknown as Record<string, unknown>,
    },
  };
};

/**
 * 执行已批准的删除；由 Agent routes 的审批决定流程调用。
 * @param context 工具上下文
 * @param runId 运行 ID
 * @param approval 已批准审批
 * @returns 删除数量和画布 revision
 */
export const executeApprovedCanvasDelete = async (
  context: AgentToolContext,
  runId: string,
  approval: AgentApprovalDto,
): Promise<{ revision: number; node_ids: string[]; edge_ids: string[] }> => {
  if (approval.kind !== "delete") {
    throw new LocalContentError("审批类型不是删除", 400, 59009);
  }
  const payload = recordOf(approval.payload) ?? {};
  const nodeIds = arrayField(payload, "node_ids").filter(
    (item): item is string => typeof item === "string",
  );
  const requestedEdges = new Set(
    arrayField(payload, "edge_ids").filter((item): item is string => typeof item === "string"),
  );
  const canvas = await loadCanvas(context);
  const graph = recordOf(canvas.payload_json) ?? {};
  const beforeNodes = arrayField(graph, "nodes");
  const beforeEdges = arrayField(graph, "edges");
  const nodeSet = new Set(nodeIds);
  const nodes = beforeNodes.filter((item) => !nodeSet.has(stringField(item, "id")));
  const edges = beforeEdges.filter((item) => {
    const edge = recordOf(item);
    return (
      !requestedEdges.has(stringField(edge, "id")) &&
      !nodeSet.has(stringField(edge, "source")) &&
      !nodeSet.has(stringField(edge, "target"))
    );
  });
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
        payload_json: { ...graph, nodes, edges },
        revision: current.revision + 1,
        updated_at: new Date().toISOString(),
      } as CanvasRecord;
    },
  );
  if (!saved) throw new LocalContentError("本地画布保存失败", 502, 30002);
  const changes = diffGraph(
    { nodes: beforeNodes as never[], edges: beforeEdges as never[] },
    { nodes: nodes as never[], edges: edges as never[] },
  );
  if (changes.length > 0) {
    const patch: CanvasPatchDto = {
      mutation_id: crypto.randomUUID(),
      run_id: runId,
      canvas_id: context.canvasId,
      kind: "delete",
      revision_before: canvas.revision,
      revision_after: saved.revision,
      changes,
    };
    publishCanvasPatch(patch);
  }
  return { revision: saved.revision, node_ids: nodeIds, edge_ids: [...requestedEdges] };
};
