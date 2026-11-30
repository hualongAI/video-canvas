import { describe, expect, test } from "bun:test";

import type { CanvasGraphDto } from "@/api/canvas/type";
import { createDraftStore, type DraftBackend, type DraftInput } from "@/utils/canvas/draft-store";
import {
  createDraftReferences,
  createScopedDraftBackend,
  type DraftReferenceRuntime,
} from "@/utils/canvas/draft-idb";
import type { LocalContentAdapter } from "@/utils/local-content/adapter-contract";
import { createLocalContentStore } from "@/utils/local-content/store-engine";
import { releaseLocalFileUrls } from "@/utils/local-content/store";

type MemoryDraftBackend = DraftBackend & {
  readonly data: Map<string, unknown>;
};

/**
 * 创建可直接检查 user:canvas 键的草稿后端。
 * @returns 内存草稿后端
 */
function createMemoryDraftBackend(): MemoryDraftBackend {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (key) => {
      const value = data.get(key);
      return value === undefined ? undefined : structuredClone(value);
    },
    put: async (key, value) => {
      data.set(key, structuredClone(value));
    },
    delete: async (key) => {
      data.delete(key);
    },
    keys: async () => [...data.keys()],
  };
}

/**
 * 创建本地文件适配器，供草稿引用恢复测试使用。
 * @returns 内存 IndexedDB 适配器
 */
function createLocalAdapter(): LocalContentAdapter {
  const data = new Map<string, unknown>();
  const locks = new Map<string, Promise<void>>();
  const keyOf = (scope: string, collection: string, id: string) =>
    JSON.stringify([scope, collection, id]);
  const clone = <T>(value: T): T => structuredClone(value);
  const withLock = async <T>(key: string, operation: () => Promise<T> | T) => {
    const previous = locks.get(key) ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    locks.set(
      key,
      previous.then(() => current),
    );
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (locks.get(key) === current) locks.delete(key);
    }
  };

  return {
    get: async <T>(scope: string, collection: string, id: string) => {
      const value = data.get(keyOf(scope, collection, id));
      return value === undefined ? undefined : clone(value as T);
    },
    put: async <T>(scope: string, collection: string, id: string, value: T) => {
      data.set(keyOf(scope, collection, id), clone(value));
    },
    remove: async (scope: string, collection: string, id: string) => {
      data.delete(keyOf(scope, collection, id));
    },
    list: async <T>(scope: string, collection: string) =>
      [...data.entries()]
        .map(([key, value]) => ({
          key: JSON.parse(key) as [string, string, string],
          value,
        }))
        .filter((entry) => entry.key[0] === scope && entry.key[1] === collection)
        .map((entry) => ({ id: entry.key[2], value: clone(entry.value as T) })),
    listCollections: async (scope: string) => [
      ...new Set(
        [...data.keys()]
          .map((key) => JSON.parse(key) as [string, string, string])
          .filter((key) => key[0] === scope)
          .map((key) => key[1]),
      ),
    ],
    update: async <T>(
      scope: string,
      collection: string,
      id: string,
      change: (current: T | undefined) => T | undefined,
    ) => {
      const key = keyOf(scope, collection, id);
      return withLock(key, () => {
        const current = data.get(key) === undefined ? undefined : clone(data.get(key) as T);
        const next = change(current);
        if (next === undefined) data.delete(key);
        else data.set(key, clone(next));
        return next === undefined ? undefined : clone(next);
      });
    },
  };
}

/**
 * 创建带本地文件引用的图谱输入。
 * @param source 当前页面的对象 URL
 * @returns 待保存草稿
 */
function draftInput(source: string): DraftInput {
  return {
    graph: {
      nodes: [
        {
          id: "node-1",
          type: "media",
          position: { x: 0, y: 0 },
          data: { kind: "image", src: source },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as unknown as CanvasGraphDto,
    baseVersion: 3,
    cloudDirty: true,
  };
}

describe("draft-idb local references", () => {
  test("按固定 user:canvas 写入 local-asset，读取时恢复为当前对象 URL", async () => {
    let activeUser: string | null = "7";
    const raw = createMemoryDraftBackend();
    const localAdapter = createLocalAdapter();
    const localStores = new Map<string, ReturnType<typeof createLocalContentStore>>();
    const getLocalStore = (userId: string) => {
      let store = localStores.get(userId);
      if (!store) {
        store = createLocalContentStore(userId, {
          adapter: localAdapter,
          createObjectUrl: () => `blob:draft-${userId}`,
          revokeObjectUrl: () => {},
        });
        localStores.set(userId, store);
      }
      return store;
    };
    const references = createDraftReferences(getLocalStore);
    const drafts = createDraftStore(createScopedDraftBackend(raw, references, () => activeUser));
    await getLocalStore("7").putFile("8101", new Blob(["图片"], { type: "image/png" }));
    const objectUrl = await getLocalStore("7").fileUrl("8101");

    expect(await drafts.save("7", "canvas:1", draftInput(objectUrl))).toBe(true);
    expect(JSON.stringify(raw.data.get("7:canvas:1"))).toContain("local-asset:8101");
    const reopened = await drafts.load("7", "canvas:1");
    expect(reopened).not.toBeNull();
    const node = reopened?.graph.nodes[0];
    if (!node) throw new Error("expected restored draft node");
    expect((node.data as { src?: string }).src).toBe("blob:draft-7");

    await getLocalStore("7").deleteFile("8101");
    const missingFile = await drafts.load("7", "canvas:1");
    const missingNode = missingFile?.graph.nodes[0];
    if (!missingNode) throw new Error("expected restored draft with missing file");
    expect((missingNode.data as { src?: string }).src).toBe("local-asset:8101");

    activeUser = null;
    expect(await drafts.load("7", "canvas:1")).toBeNull();
    activeUser = "8";
    expect(await drafts.load("7", "canvas:1")).toBeNull();
    activeUser = "7";
    expect(await drafts.load("7", "canvas:1")).not.toBeNull();
    releaseLocalFileUrls();
  });

  test("退出登录只让草稿暂时不可访问，不删除原账号草稿", async () => {
    let activeUser: string | null = "7";
    const raw = createMemoryDraftBackend();
    const references: DraftReferenceRuntime = {
      normalize: (value) => structuredClone(value),
      resolve: async (value) => value,
    };
    const drafts = createDraftStore(createScopedDraftBackend(raw, references, () => activeUser));
    await drafts.save("7", "c1", draftInput("local-asset:1"));

    activeUser = null;
    expect(await drafts.load("7", "c1")).toBeNull();
    expect(raw.data.has("7:c1")).toBe(true);
    activeUser = "7";
    expect(await drafts.load("7", "c1")).not.toBeNull();
  });

  test("同一画布的不同用户使用独立键，不能串读", async () => {
    let activeUser: string | null = "7";
    const raw = createMemoryDraftBackend();
    const references: DraftReferenceRuntime = {
      normalize: (value) => structuredClone(value),
      resolve: async (value) => value,
    };
    const drafts = createDraftStore(createScopedDraftBackend(raw, references, () => activeUser));
    await drafts.save("7", "same", draftInput("local-asset:1"));
    activeUser = "8";
    await drafts.save("8", "same", draftInput("local-asset:2"));

    expect(await drafts.load("7", "same")).toBeNull();
    expect(await drafts.load("8", "same")).not.toBeNull();
    expect([...raw.data.keys()].sort()).toEqual(["7:same", "8:same"]);
  });
});
