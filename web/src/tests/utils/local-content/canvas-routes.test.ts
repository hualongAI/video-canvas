import { beforeEach, describe, expect, mock, test } from "bun:test";

import type { BackendCanvasListResponseDto, BackendCanvasProjectDto } from "@/api/canvas/type";
import { LocalContentError } from "@/utils/local-content/errors";
import { currentTestStore, resetTestStore, storeModuleMock, testAuth } from "./store-fixture";

mock.module("@/utils/local-content/store", storeModuleMock);

const { handleCanvasRequest } = await import("@/utils/local-content/canvas-routes");

const canvasBody = (canvasId: string, revision: number) => ({
  title: `画布 ${canvasId}`,
  payload_json: {
    nodes: [
      {
        id: "node-1",
        type: "canvas",
        data: {
          kind: "image",
          status: "done",
          src: `local-asset:${canvasId}`,
          future_business_field: { keep: true },
        },
        future_node_field: ["keep", canvasId],
      },
    ],
    edges: [],
    viewport: { x: 12, y: 34, zoom: 1.5 },
    future_root_field: { keep: canvasId },
  },
  revision,
});

beforeEach(resetTestStore);

describe("本地画布 CRUD", () => {
  test("创建后重开仍能读取，未知业务字段原样保留", async () => {
    const created = await handleCanvasRequest({
      method: "post",
      url: "/canvas",
      data: {
        title: "海边镜头",
        payload_json: {
          nodes: [
            {
              id: "n1",
              type: "canvas",
              data: { kind: "video", future_business_field: { keep: true } },
              future_node_field: ["keep"],
            },
          ],
          edges: [],
          viewport: { x: 1, y: 2, zoom: 1 },
          future_root_field: { keep: true },
        },
      },
    });
    const project = created?.data as BackendCanvasProjectDto;

    expect(project.id).toBe("100");
    expect(project.revision).toBe(1);
    expect(project.payload_json).toEqual({
      nodes: [
        {
          id: "n1",
          type: "canvas",
          data: { kind: "video", future_business_field: { keep: true } },
          future_node_field: ["keep"],
        },
      ],
      edges: [],
      viewport: { x: 1, y: 2, zoom: 1 },
      future_root_field: { keep: true },
    });

    const reopened = await handleCanvasRequest({
      method: "get",
      url: `/canvas/${project.id}`,
    });
    expect((reopened!.data as BackendCanvasProjectDto).payload_json).toEqual(project.payload_json);
  });

  test("并发保存只有一个 revision 成功，另一个返回 409 且不覆盖", async () => {
    const created = await handleCanvasRequest({
      method: "post",
      url: "/canvas",
      data: canvasBody("seed", 1),
    });
    const canvasId = (created!.data as BackendCanvasProjectDto).id;

    const results = await Promise.allSettled([
      handleCanvasRequest({
        method: "put",
        url: `/canvas/${canvasId}`,
        data: { ...canvasBody("tab-a", 1), title: "标签页 A" },
      }),
      handleCanvasRequest({
        method: "put",
        url: `/canvas/${canvasId}`,
        data: { ...canvasBody("tab-b", 1), title: "标签页 B" },
      }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(rejected?.reason).toBeInstanceOf(LocalContentError);
    expect(rejected?.reason).toMatchObject({ status: 409, code: 30002 });

    const saved = await handleCanvasRequest({
      method: "get",
      url: `/canvas/${canvasId}`,
    });
    const project = saved?.data as BackendCanvasProjectDto;
    expect(project.revision).toBe(2);
    expect(["标签页 A", "标签页 B"]).toContain(project.title);
  });

  test("不同账号画布互相隔离", async () => {
    const created = await handleCanvasRequest({
      method: "post",
      url: "/canvas",
      data: { title: "账号 A", payload_json: {} },
    });
    const canvasId = (created!.data as BackendCanvasProjectDto).id;

    testAuth.currentUserId = "user-b";
    await expect(
      handleCanvasRequest({ method: "get", url: `/canvas/${canvasId}` }),
    ).rejects.toMatchObject({ status: 404, code: 30001 });

    const accountB = await handleCanvasRequest({
      method: "post",
      url: "/canvas",
      data: { title: "账号 B", payload_json: {} },
    });
    expect((accountB!.data as BackendCanvasProjectDto).id).not.toBe(canvasId);

    testAuth.currentUserId = "user-a";
    const reopened = await handleCanvasRequest({
      method: "get",
      url: `/canvas/${canvasId}`,
    });
    expect((reopened!.data as BackendCanvasProjectDto).title).toBe("账号 A");
  });

  test("列表按标题过滤、更新时间倒序并规范化分页", async () => {
    const store = currentTestStore();
    await store.put("canvas-projects", "1", {
      id: "1",
      title: "城市夜景",
      payload_json: canvasBody("cover-1", 1).payload_json,
      revision: 4,
      created_at: "2026-11-29T00:00:00.000Z",
      updated_at: "2026-11-29T00:00:00.000Z",
    });
    await store.put("canvas-projects", "2", {
      id: "2",
      title: "海边夜景",
      payload_json: { nodes: [], edges: [] },
      revision: 2,
      created_at: "2026-11-30T00:00:00.000Z",
      updated_at: "2026-11-30T01:00:00.000Z",
    });
    await store.put("canvas-projects", "3", {
      id: "3",
      title: "森林",
      payload_json: { nodes: [], edges: [] },
      revision: 1,
      created_at: "2026-11-30T02:00:00.000Z",
      updated_at: "2026-11-30T02:00:00.000Z",
    });

    const page = await handleCanvasRequest({
      method: "get",
      url: "/canvas",
      params: { keyword: "夜景", page: 2, page_size: 0 },
    });
    expect(page?.data).toEqual<BackendCanvasListResponseDto>({
      list: [],
      total: 2,
      page: 2,
      page_size: 10,
    });

    const first = await handleCanvasRequest({
      method: "get",
      url: "/canvas",
      params: { keyword: "夜景", page: 1, page_size: 1 },
    });
    const firstPage = first?.data as BackendCanvasListResponseDto;
    expect(firstPage.total).toBe(2);
    expect(firstPage.list?.[0]).toMatchObject({
      id: "2",
      title: "海边夜景",
      cover_url: "",
    });
  });

  test("删除只移除当前账号的本地画布，导出导入留给其他处理器", async () => {
    const created = await handleCanvasRequest({
      method: "post",
      url: "/canvas",
      data: { title: "待删除", payload_json: {} },
    });
    const canvasId = (created!.data as BackendCanvasProjectDto).id;

    expect(
      await handleCanvasRequest({ method: "get", url: `/canvas/${canvasId}/export` }),
    ).toBeUndefined();
    expect(
      await handleCanvasRequest({
        method: "post",
        url: "/canvas/import",
        data: { document: {} },
      }),
    ).toBeUndefined();

    expect(await handleCanvasRequest({ method: "delete", url: `/canvas/${canvasId}` })).toEqual({
      data: null,
    });
    await expect(
      handleCanvasRequest({ method: "get", url: `/canvas/${canvasId}` }),
    ).rejects.toMatchObject({ status: 404, code: 30001 });
  });
});
