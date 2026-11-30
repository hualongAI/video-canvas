import { describe, expect, test } from "bun:test";

import { migrateRemoteContent, type MigrationSnapshot } from "@/utils/local-content/migration";
import {
  createLegacyMigrationSource,
  LEGACY_MIGRATION_COVERAGE,
} from "@/utils/local-content/legacy-migration";

import { MemoryLocalContentStore } from "./memory-store";

const snapshot = (): MigrationSnapshot => ({
  collections: [
    {
      name: "canvases",
      records: [
        {
          id: "42",
          value: {
            id: "42",
            title: "旧画布",
            graph: {
              nodes: [{ id: "node", data: { src: "https://old.example/video/7.mp4" } }],
              edges: [],
              viewport: { x: 0, y: 0, zoom: 1 },
            },
          },
        },
      ],
    },
  ],
  files: [
    {
      key: "old-video",
      sourceUrl: "https://old.example/video/7.mp4",
      fileName: "old.mp4",
      mimeType: "video/mp4",
    },
  ],
});

describe("旧云端内容显式迁移", () => {
  test("只通过注入函数读取云端，文件落本地后替换为稳定引用", async () => {
    const store = new MemoryLocalContentStore();
    let reads = 0;
    const result = await migrateRemoteContent({
      store,
      remoteRead: async () => {
        reads += 1;
        return snapshot();
      },
      remoteFile: async () => new Blob(["old-video"], { type: "video/mp4" }),
      newFileId: () => "7001",
      sourceKey: "cloud-main",
    });

    expect(reads).toBe(1);
    expect(result).toMatchObject({ records: 1, files: 1, skipped: false });
    const canvas = await store.get<Record<string, unknown>>("canvases", "42");
    expect(JSON.stringify(canvas)).toContain("local-asset:7001");
    expect(JSON.stringify(canvas)).not.toContain("https://old.example");
    expect(await (await store.readFile("7001"))?.text()).toBe("old-video");
  });

  test("取消发生在文件下载之后时回滚本次已写内容", async () => {
    const store = new MemoryLocalContentStore();
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;

    await expect(
      migrateRemoteContent({
        store,
        remoteRead: async () => snapshot(),
        remoteFile: async (_file, signal) => {
          receivedSignal = signal;
          controller.abort();
          return new Blob(["old-video"], { type: "video/mp4" });
        },
        newFileId: () => "7001",
        sourceKey: "cloud-main",
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(receivedSignal).toBe(controller.signal);
    expect(store.writes).toEqual([]);
    expect(store.files.size).toBe(0);
  });

  test("远端文件失败后不提交半成品，可重试并幂等去重", async () => {
    const store = new MemoryLocalContentStore();
    let attempts = 0;
    const deps = {
      store,
      remoteRead: async () => snapshot(),
      remoteFile: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("network");
        return new Blob(["old-video"], { type: "video/mp4" });
      },
      newFileId: () => "7001",
      sourceKey: "cloud-main",
    };

    await expect(migrateRemoteContent(deps)).rejects.toThrow("network");
    expect(store.writes).toEqual([]);

    const retried = await migrateRemoteContent(deps);
    expect(retried).toMatchObject({ records: 1, files: 1 });
    const again = await migrateRemoteContent({
      ...deps,
      remoteFile: async () => {
        throw new Error("不该再次下载");
      },
    });
    expect(again).toMatchObject({ records: 0, files: 0, skipped: true });
  });

  test("默认 legacy 适配器只调用注入的只读接口并覆盖画布素材", async () => {
    const reads: string[] = [];
    const source = createLegacyMigrationSource({
      readContent: async <T>(url: string) => {
        reads.push(url);
        if (url === "/canvas") {
          return {
            list: [{ id: "42" }],
            total: 1,
            page: 1,
            page_size: 100,
          } as T;
        }
        if (url === "/canvas/42") {
          return {
            id: "42",
            title: "旧画布",
            payload_json: {
              nodes: [{ data: { asset_id: "7", url: "/assets/7" } }],
              edges: [],
            },
          } as T;
        }
        if (url === "/conversations") return [] as T;
        if (url === "/canvas/42/agent/sessions") {
          return [
            {
              id: "session-1",
              canvas_id: "42",
              title: "Agent",
              mode: "all",
              created_at: "2026-01-01T00:00:00Z",
            },
          ] as T;
        }
        if (url === "/agent/sessions/session-1/history") {
          return {
            events: [
              {
                session_id: "session-1",
                canvas_id: "42",
                run_id: "run-1",
                seq: 1,
                type: "run.status",
                data: { status: "waiting_approval" },
                created_at: "2026-01-01T00:00:01Z",
              },
              {
                session_id: "session-1",
                canvas_id: "42",
                run_id: "run-1",
                seq: 2,
                type: "approval.created",
                data: { id: "approval-1", run_id: "run-1", status: "pending", kind: "ask" },
                created_at: "2026-01-01T00:00:02Z",
              },
            ],
            has_more: false,
          } as T;
        }
        if (url === "/asset-folders") {
          return { items: [{ id: "folder-1", name: "收藏" }] } as T;
        }
        if (url === "/asset-library/items") {
          return {
            items: [
              {
                id: "library-1",
                folder_id: "folder-1",
                asset: { id: 8, url: "/assets/8", kind: "image" },
              },
            ],
            next_cursor: "",
          } as T;
        }
        if (url === "/assets/generated") {
          return {
            items: [
              {
                asset: { id: 9, url: "/assets/9", kind: "video" },
                prompt: "一只猫",
                created_at: "2026-01-01T00:00:00Z",
                canvas: null,
              },
            ],
            next_cursor: "",
          } as T;
        }
        if (url === "/dramas" || url === "/marketing-projects") {
          return { list: [], total: 0, page: 1, page_size: 50 } as T;
        }
        if (url === "/drama-prompts") return { items: [] } as T;
        throw new Error(`unexpected read ${url}`);
      },
      readFile: async (id) => new Blob([id], { type: "video/mp4" }),
    });

    const page = await source.remoteRead({ cursor: null });
    expect(page.collections.find((item) => item.name === "canvas-projects")?.records).toHaveLength(
      1,
    );
    expect(page.files).toContainEqual(
      expect.objectContaining({
        key: "7",
        sourceUrl: "/assets/7",
        references: ["/assets/7"],
      }),
    );
    expect(page.files).toContainEqual(expect.objectContaining({ key: "8" }));
    expect(page.files).toContainEqual(expect.objectContaining({ key: "9" }));
    expect(await (await source.remoteFile(page.files[0]!)).text()).toBe("7");
    expect(LEGACY_MIGRATION_COVERAGE.collections).toContain("agent.events");
    expect(LEGACY_MIGRATION_COVERAGE.collections).toContain("library");
    expect(LEGACY_MIGRATION_COVERAGE.collections).toContain("generated");
    expect(
      page.collections.find((item) => item.name === "agent.runs")?.records[0]?.value,
    ).toMatchObject({ id: "run-1", status: "waiting_approval" });
    expect(page.collections.find((item) => item.name === "agent.approvals")?.records[0]?.id).toBe(
      "approval-1",
    );
    expect(LEGACY_MIGRATION_COVERAGE.omitted.join()).toContain("分镜拆分历史");
    expect(reads).toContain("/canvas/42");
    expect(reads).not.toContain("/canvas/42/export");
  });

  test("文件换成本地 ID 后同步重写画布、资产库和生成历史引用", async () => {
    const store = new MemoryLocalContentStore();
    await migrateRemoteContent({
      store,
      sourceKey: "asset-remap",
      remoteRead: async () => ({
        collections: [
          {
            name: "canvas-projects",
            records: [
              {
                id: "canvas-1",
                value: {
                  id: "canvas-1",
                  title: "画布",
                  payload_json: {
                    nodes: [
                      {
                        id: "node-1",
                        data: {
                          kind: "image",
                          assetId: "8",
                          src: "/assets/8",
                          outputs: [
                            {
                              id: "8",
                              assetId: "8",
                              src: "/assets/8",
                              mediaType: "image",
                            },
                          ],
                        },
                      },
                    ],
                    edges: [],
                  },
                },
              },
            ],
          },
          {
            name: "assets",
            records: [
              {
                id: "8",
                value: { id: 8, url: "/assets/8", kind: "image", mime_type: "image/png" },
              },
            ],
          },
          {
            name: "library",
            records: [
              {
                id: "library-1",
                value: {
                  id: "library-1",
                  asset: { id: 8, url: "/assets/8", kind: "image" },
                },
              },
            ],
          },
          {
            name: "generated",
            records: [
              {
                id: "8",
                value: {
                  asset: { id: 8, url: "/assets/8", kind: "image" },
                  prompt: "生成图",
                  created_at: "2026-01-01T00:00:00Z",
                },
              },
            ],
          },
          {
            name: "tasks",
            records: [
              {
                id: "task-1",
                value: {
                  id: "task-1",
                  status: "succeeded",
                  outputs: [{ asset_id: 8, url: "/assets/8", media_type: "image" }],
                  input: { images: [8], prompt: "参考图" },
                },
              },
            ],
          },
          {
            name: "task-outputs",
            records: [
              {
                id: "task-1:0",
                value: { id: 8 },
              },
            ],
          },
          {
            name: "task-submissions",
            records: [
              {
                id: "idempotency-1",
                value: {
                  runtimeInput: { images: [8] },
                  body: { input: { images: [8] } },
                },
              },
            ],
          },
        ],
        files: [
          {
            key: "8",
            sourceUrl: "/assets/8",
            fileName: "legacy-8",
            mimeType: "image/png",
          },
        ],
      }),
      remoteFile: async () => new Blob(["image"], { type: "image/png" }),
      newFileId: () => "8008",
    });

    const canvas = await store.get<Record<string, unknown>>("canvas-projects", "canvas-1");
    expect(canvas).toBeDefined();
    const node = (canvas!.payload_json as { nodes: Array<{ data: Record<string, unknown> }> })
      .nodes[0]!;
    expect(node.data.assetId).toBe("8008");
    expect(node.data.src).toBe("local-asset:8008");
    expect(node.data.outputs).toEqual([
      {
        id: "8008",
        assetId: "8008",
        src: "local-asset:8008",
        mediaType: "image",
      },
    ]);
    expect(await store.get<Record<string, unknown>>("assets", "8008")).toMatchObject({
      id: "8008",
      url: "local-asset:8008",
    });
    expect(await store.get<Record<string, unknown>>("generated", "8008")).toMatchObject({
      asset: { id: "8008", url: "local-asset:8008" },
    });
    expect(await store.get("tasks", "task-1")).toMatchObject({
      outputs: [{ asset_id: "8008", url: "local-asset:8008", media_type: "image" }],
      input: { images: ["8008"], prompt: "参考图" },
    });
    expect(await store.get("task-outputs", "task-1:0")).toEqual({ id: "8008" });
    expect(await store.get("task-submissions", "idempotency-1")).toEqual({
      runtimeInput: { images: [8] },
      body: { input: { images: ["8008"] } },
    });
    expect(await store.get("assets", "8")).toBeUndefined();
    expect(await store.get("generated", "8")).toBeUndefined();
    expect(
      (await store.get<{ asset: Record<string, unknown> }>("library", "library-1"))?.asset,
    ).toMatchObject({ id: "8008", url: "local-asset:8008" });
  });
});
