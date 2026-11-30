import { describe, expect, test } from "bun:test";

import type { AgentApprovalDto } from "@/api/agent/type";
import {
  executeApprovedCanvasDelete,
  executeCanvasDelete,
} from "@/utils/local-content/agent-tools-canvas";
import type { LocalContentStore } from "@/utils/local-content/store";
import { MemoryLocalContentStore } from "./memory-store";

const seedCanvas = async (store: MemoryLocalContentStore) => {
  await store.put("canvas-projects", "c1", {
    id: "c1",
    title: "删除测试",
    revision: 1,
    created_at: "2026-11-30T00:00:00.000Z",
    updated_at: "2026-11-30T00:00:00.000Z",
    payload_json: {
      nodes: [
        {
          id: "n1",
          type: "canvas",
          position: { x: 0, y: 0 },
          data: { kind: "image", label: "主图", src: "local-asset:9", outputs: [{}] },
        },
        {
          id: "n2",
          type: "canvas",
          position: { x: 300, y: 0 },
          data: { kind: "image", label: "参考" },
        },
      ],
      edges: [{ id: "e1", source: "n2", target: "n1" }],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
  });
};

describe("canvas_delete 本地审批", () => {
  test("工具只返回审批，不提前删除", async () => {
    const store = new MemoryLocalContentStore();
    await seedCanvas(store);
    const context = {
      store: store as unknown as LocalContentStore,
      runId: "run-delete",
      canvasId: "c1",
      mode: "all",
      readNodes: new Set<string>(),
    };
    const result = await executeCanvasDelete(context, {
      nodeIds: ["n1"],
      reason: "重复节点",
    });
    expect(result.pause).toBe(true);
    expect(result.approval).toMatchObject({
      kind: "delete",
      payload: {
        node_ids: ["n1"],
        labels: ["主图"],
        outputs: [true],
      },
    });
    const canvas = await store.get<{ revision: number; payload_json: { nodes: unknown[] } }>(
      "canvas-projects",
      "c1",
    );
    expect(canvas?.revision).toBe(1);
    expect(canvas?.payload_json.nodes).toHaveLength(2);
  });

  test("批准后删除节点及其关联连线并发布新 revision", async () => {
    const store = new MemoryLocalContentStore();
    await seedCanvas(store);
    const approval = {
      id: "a1",
      run_id: "run-delete",
      kind: "delete",
      status: "pending",
      payload: {
        reason: "重复节点",
        node_ids: ["n1"],
        labels: ["主图"],
        outputs: [true],
        edge_ids: [],
      },
      quote_credits: 0,
      decision: null,
      result: null,
      expires_at: "2026-12-01T00:00:00.000Z",
    } as AgentApprovalDto;
    const result = await executeApprovedCanvasDelete(
      {
        store: store as unknown as LocalContentStore,
        runId: "run-delete",
        canvasId: "c1",
        mode: "all",
        readNodes: new Set<string>(),
      },
      "run-delete",
      approval,
    );
    expect(result).toEqual({ revision: 2, node_ids: ["n1"], edge_ids: [] });
    const canvas = await store.get<{
      payload_json: { nodes: Array<{ id: string }>; edges: unknown[] };
    }>("canvas-projects", "c1");
    expect(canvas?.payload_json.nodes.map((node) => node.id)).toEqual(["n2"]);
    expect(canvas?.payload_json.edges).toEqual([]);
  });
});
