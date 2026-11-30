import { describe, expect, test } from "bun:test";

import { LocalContentError } from "@/utils/local-content/errors";
import {
  DRAFT_BACKUP_DATABASE_NAME,
  DRAFT_BACKUP_STORE_NAME,
} from "@/utils/local-content/draft-transfer";
import {
  packBackupArchive,
  sha256Text,
  stableStringify,
} from "@/utils/local-content/transfer-format";
import {
  configureLocalContentTransferStore,
  createLocalContentBackup,
  handleTransferRequest,
  importLocalContentBackup,
  LOCAL_CONTENT_COLLECTIONS,
  readLocalBackupManifest,
  type LocalBackupDraft,
} from "@/utils/local-content/transfer";
import {
  LOCAL_RUNTIME_CREDENTIAL_COLLECTION,
  persistRuntimeCredentialRef,
} from "@/utils/local-content/runtime";

import { MemoryLocalContentStore } from "./memory-store";

const seedStore = async () => {
  const store = new MemoryLocalContentStore();
  await store.putFile("9001", new Blob(["video-bytes"], { type: "video/mp4" }), {
    fileName: "shot.mp4",
    mimeType: "video/mp4",
  });
  await store.put("canvas-projects", "100", {
    id: "100",
    title: "第一集",
    payload_json: {
      nodes: [
        {
          id: "video",
          data: { src: "local-asset:9001", prompt: "推门" },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
    apiKey: "must-not-leak",
    nested: {
      access_token: "must-not-leak",
      customerPassword: "also-secret",
      token: "standalone-secret",
      visible: true,
    },
  });
  await store.put("conversations", "200", {
    id: "200",
    canvasId: "100",
    title: "对话",
    messages: [{ role: "user", text: "继续" }],
  });
  await store.put("tasks", "300", {
    id: "300",
    canvas_id: "100",
    node_id: "video",
    kind: "video",
    model_id: "video-model",
    status: "succeeded",
    progress: 100,
    outputs: [{ asset_id: 9001, url: "local-asset:9001", media_type: "video" }],
    error_code: null,
    error_message: null,
    credits: 1,
    charged_credits: 1,
    version: 1,
    deadline_at: null,
    created_at: "2026-01-01T00:00:00Z",
    submitted_at: "2026-01-01T00:00:00Z",
    finished_at: "2026-01-01T00:01:00Z",
  });
  return store;
};

describe("本地内容完整备份", () => {
  test("白名单覆盖最新会话、任务、Agent 和短剧集合", () => {
    expect(LOCAL_CONTENT_COLLECTIONS).toEqual(
      expect.arrayContaining([
        "conversation-submissions",
        "tasks",
        "task-submissions",
        "task-outputs",
        "agent.steers",
        "drama.sourceLinks",
        "drama.assets",
        "drama.assetNodes",
        "drama.assetPrompts",
      ]),
    );
    expect(LOCAL_CONTENT_COLLECTIONS).not.toContain("canvas-drafts");
    expect(LOCAL_CONTENT_COLLECTIONS).not.toContain("runtime.credentialRefs");
    expect(LOCAL_CONTENT_COLLECTIONS).not.toEqual(
      expect.arrayContaining(["credentials", "admin-ai", "pricing-settings"]),
    );
    expect(DRAFT_BACKUP_DATABASE_NAME).toBe("video-canvas");
    expect(DRAFT_BACKUP_STORE_NAME).toBe("canvas-drafts");
  });

  test("包含清单 JSON 和全部本地 Blob，并剔除凭据字段", async () => {
    const store = await seedStore();
    const progress: number[] = [];
    const result = await createLocalContentBackup({
      store,
      collections: LOCAL_CONTENT_COLLECTIONS,
      onProgress: (item) => progress.push(item.completed),
    });

    expect(result.blob.type).toBe("application/octet-stream");
    expect(result.manifest.collections.map((item) => item.name)).toContain("canvas-projects");
    expect(result.manifest.files).toEqual([
      expect.objectContaining({
        assetId: "9001",
        fileName: "shot.mp4",
        mimeType: "video/mp4",
        byteSize: 11,
      }),
    ]);
    const serialized = JSON.stringify(result.manifest);
    expect(serialized).toContain("local-asset:9001");
    expect(serialized).not.toContain("must-not-leak");
    expect(serialized).not.toContain("also-secret");
    expect(serialized).not.toContain("standalone-secret");
    expect(serialized).not.toContain("blob:");
    expect(progress.length).toBeGreaterThan(0);

    const parsed = await readLocalBackupManifest(result.blob);
    expect(parsed.format).toBe("video-canvas/local-content-backup");
    expect(parsed.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(parsed.version).toBe(2);
  });

  test("本地任务冻结凭据写入内部集合，完整备份仍可导出且不包含该引用", async () => {
    const store = await seedStore();
    await persistRuntimeCredentialRef(
      store,
      { action: "agent.chat", idempotency_key: "agent-run-1" },
      "credential-image-25",
    );
    expect(await store.get(LOCAL_RUNTIME_CREDENTIAL_COLLECTION, "agent.chat:agent-run-1")).toEqual({
      credential_ref: "credential-image-25",
    });

    const result = await createLocalContentBackup({
      store,
      collections: LOCAL_CONTENT_COLLECTIONS,
    });
    expect(result.manifest.collections.map((item) => item.name)).not.toContain(
      LOCAL_RUNTIME_CREDENTIAL_COLLECTION,
    );
    expect(JSON.stringify(result.manifest)).not.toContain("credential-image-25");
  });

  test("导入恢复稳定引用，重复导入保持幂等", async () => {
    const source = await seedStore();
    const backup = await createLocalContentBackup({
      store: source,
      collections: LOCAL_CONTENT_COLLECTIONS,
    });
    const target = new MemoryLocalContentStore();

    const first = await importLocalContentBackup({ store: target, blob: backup.blob });
    expect(first).toMatchObject({ records: 3, files: 1, skippedRecords: 0, skippedFiles: 0 });
    expect(
      (await target.get<{ payload_json: { nodes: unknown[] } }>("canvas-projects", "100"))
        ?.payload_json.nodes,
    ).toEqual([
      {
        id: "video",
        data: { src: "local-asset:9001", prompt: "推门" },
      },
    ]);
    expect(await (await target.readFile("9001"))?.text()).toBe("video-bytes");
    expect(await target.get("tasks", "300")).toMatchObject({
      outputs: [{ asset_id: 9001, url: "local-asset:9001", media_type: "video" }],
    });

    const second = await importLocalContentBackup({ store: target, blob: backup.blob });
    expect(second).toMatchObject({ records: 0, files: 0, skippedRecords: 3, skippedFiles: 1 });
    expect(target.writeCount).toBe(4);
  });

  test("文件哈希、关联引用或内容哈希错误时整包拒绝且不碰现有内容", async () => {
    const source = await seedStore();
    const backup = await createLocalContentBackup({
      store: source,
      collections: LOCAL_CONTENT_COLLECTIONS,
    });
    const target = new MemoryLocalContentStore();
    await target.put("canvas-projects", "existing", { id: "existing", title: "保留" });

    const bytes = new Uint8Array(await backup.blob.arrayBuffer());
    bytes[bytes.length - 1] ^= 0xff;
    const broken = new Blob([bytes]);

    await expect(importLocalContentBackup({ store: target, blob: broken })).rejects.toBeInstanceOf(
      LocalContentError,
    );
    expect(target.writes).toEqual(["record:canvas-projects:existing"]);
    expect(await target.get("canvas-projects", "existing")).toEqual({
      id: "existing",
      title: "保留",
    });
  });

  test("清单引用缺失文件时在写入前失败", async () => {
    const source = await seedStore();
    const backup = await createLocalContentBackup({
      store: source,
      collections: LOCAL_CONTENT_COLLECTIONS,
    });
    source.files.delete("9001");
    const manifest = await readLocalBackupManifest(backup.blob);
    expect(
      manifest.records.some((item) => JSON.stringify(item.value).includes("local-asset:9001")),
    ).toBe(true);
    expect(manifest.files).toHaveLength(1);
  });

  test("重复目标 ID 的恶意备份在写入前整包拒绝", async () => {
    const records = [
      { collection: "tasks", id: "duplicate", value: { value: 1 } },
      { collection: "tasks", id: "duplicate", value: { value: 2 } },
    ];
    const base = {
      format: "video-canvas/local-content-backup" as const,
      version: 2 as const,
      exportedAt: "2026-01-01T00:00:00.000Z",
      collections: [{ name: "tasks", records: records.map(({ id, value }) => ({ id, value })) }],
      records,
      files: [],
      drafts: [],
    };
    const blob = packBackupArchive(
      { ...base, contentHash: await sha256Text(stableStringify(base)) },
      [],
    );
    const target = new MemoryLocalContentStore();

    await expect(importLocalContentBackup({ store: target, blob })).rejects.toMatchObject({
      code: 59015,
    });
    expect(target.writeCount).toBe(0);
  });

  test("任务产物 asset_id 找不到本地 Blob 时拒绝导出", async () => {
    const store = await seedStore();
    await store.put("tasks", "broken-task", {
      id: "broken-task",
      outputs: [{ asset_id: 77777, media_type: "video" }],
    });

    await expect(createLocalContentBackup({ store })).rejects.toMatchObject({
      message: "任务引用的本地文件 77777 不存在",
    });
  });

  test("写入中途失败时清理本次新增内容，现有内容保持不变", async () => {
    const source = await seedStore();
    const backup = await createLocalContentBackup({
      store: source,
      collections: LOCAL_CONTENT_COLLECTIONS,
    });
    const target = new MemoryLocalContentStore();
    await target.put("canvas-projects", "existing", { id: "existing", title: "保留" });
    target.failAtWrite = 3;

    await expect(importLocalContentBackup({ store: target, blob: backup.blob })).rejects.toThrow(
      "write 3 failed",
    );
    expect(await target.get("canvas-projects", "existing")).toEqual({
      id: "existing",
      title: "保留",
    });
    expect(await target.get("canvas-projects", "100")).toBeUndefined();
    expect(await target.get("conversations", "200")).toBeUndefined();
    expect(target.files.has("9001")).toBe(false);
  });

  test("备份和恢复画布草稿时只绑定当前账号，不导出账号键", async () => {
    const source = await seedStore();
    const backup = await createLocalContentBackup({
      store: source,
      userId: "user-a",
      draftReader: async () => [
        {
          canvasId: "100",
          value: {
            schemaVersion: 1,
            graph: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
            baseVersion: 2,
            cloudDirty: true,
            savedAt: 123,
          },
        },
      ],
    });
    expect(JSON.stringify(backup.manifest)).not.toContain("user-a:100");
    expect(backup.manifest.collections.map((item) => item.name)).not.toContain("drafts");
    expect(backup.manifest.drafts).toHaveLength(1);
    const drafts = new Map<string, unknown>();
    const target = new MemoryLocalContentStore();
    const result = await importLocalContentBackup({
      store: target,
      blob: backup.blob,
      userId: "user-b",
      readDraft: async (userId, canvasId) => drafts.get(`${userId}:${canvasId}`),
      writeDraft: async (userId, draft: LocalBackupDraft) => {
        drafts.set(`${userId}:${draft.canvasId}`, draft.value);
      },
      deleteDraft: async (userId, canvasId) => {
        drafts.delete(`${userId}:${canvasId}`);
      },
    });

    expect(result.drafts).toBe(1);
    expect(drafts.has("user-a:100")).toBe(false);
    expect(drafts.has("user-b:100")).toBe(true);
  });

  test("兼容现有画布导出导入接口并保留本地素材引用", async () => {
    const source = await seedStore();
    configureLocalContentTransferStore(() => ({ store: source, userId: "user-a" }));
    const exported = await handleTransferRequest({
      method: "get",
      url: "/canvas/100/export",
    });
    const data = exported?.data as {
      document: {
        version: number;
        localFiles: Array<{ localAssetId: string }>;
      };
      report: { skipped_assets: number };
    };
    expect(data.document.version).toBe(2);
    expect(data.document.localFiles[0]?.localAssetId).toBe("9001");
    expect(data.report.skipped_assets).toBe(0);

    const target = new MemoryLocalContentStore();
    configureLocalContentTransferStore(() => ({ store: target, userId: "user-a" }));
    const imported = await handleTransferRequest({
      method: "post",
      url: "/canvas/import",
      data: { document: data.document },
    });
    expect(imported?.data).toMatchObject({
      canvas: { title: "第一集", revision: 1 },
      report: {
        assets: { total: 1, copied: 1, missing: [] },
        edges_dropped: 0,
      },
    });
    expect(target.files.has("9001")).toBe(true);
    const importedData = imported!.data as { canvas: { id: string } };
    const localCanvas = await target.get<{
      payload_json: { nodes: Array<{ data: { src: string } }> };
      graph?: unknown;
    }>("canvas-projects", importedData.canvas.id);
    expect(localCanvas?.payload_json.nodes[0]?.data.src).toBe("local-asset:9001");
    expect(localCanvas?.graph).toBeUndefined();
    configureLocalContentTransferStore(null);
  });
});
