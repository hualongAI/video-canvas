import { describe, expect, test } from "bun:test";

import type { LocalContentAdapter, OpfsFileAdapter } from "@/utils/local-content/adapter-contract";
import { LocalContentError } from "@/utils/local-content/errors";
import { createLocalContentStore } from "@/utils/local-content/store-engine";
import {
  getLocalContentStore,
  newLocalId,
  normalizeLocalReferences,
  releaseLocalFileUrls,
  resolveLocalReferences,
} from "@/utils/local-content/store";

type MemoryAdapter = LocalContentAdapter & {
  readonly data: Map<string, unknown>;
};

/**
 * 提供与 IndexedDB 相同键粒度的内存适配器，用于验证存储逻辑。
 * @returns 可注入、可检查底层内容的适配器
 */
function createMemoryAdapter(): MemoryAdapter {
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
    data,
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
        .filter((entry) => {
          return entry.key[0] === scope && entry.key[1] === collection;
        })
        .map((entry) => ({
          id: entry.key[2],
          value: clone(entry.value as T),
        })),
    listCollections: async (scope: string) =>
      [
        ...new Set(
          [...data.keys()]
            .map((key) => JSON.parse(key) as [string, string, string])
            .filter((key) => key[0] === scope)
            .map((key) => key[1]),
        ),
      ].sort(),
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
 * 提供文件系统适配器替身，记录所有写入。
 * @param failWrite 是否模拟空间不足
 * @returns OPFS 测试适配器
 */
function createMemoryOpfs(failWrite = false): OpfsFileAdapter & {
  readonly files: Map<string, Blob>;
} {
  const files = new Map<string, Blob>();
  const keyOf = (scope: string, id: string) => `${scope}:${id}`;
  return {
    files,
    put: async (scope, id, blob) => {
      if (failWrite) throw new DOMException("quota full", "QuotaExceededError");
      files.set(keyOf(scope, id), blob);
    },
    read: async (scope, id) => files.get(keyOf(scope, id)),
    delete: async (scope, id) => {
      files.delete(keyOf(scope, id));
    },
  };
}

describe("local-content-store", () => {
  test("按固定 userId 隔离，并在重新打开 store 后读回", async () => {
    const adapter = createMemoryAdapter();
    const first = createLocalContentStore("7", { adapter });
    await first.put("canvases", "c1", { title: "甲", nodes: [1, 2] });
    await createLocalContentStore("8", { adapter }).put("canvases", "c1", {
      title: "乙",
    });

    const reopened = createLocalContentStore("7", { adapter });
    expect(await reopened.get("canvases", "c1")).toEqual({
      title: "甲",
      nodes: [1, 2],
    });
    expect(await createLocalContentStore("8", { adapter }).get("canvases", "c1")).toEqual({
      title: "乙",
    });
    expect(await reopened.list("canvases")).toEqual([
      { id: "c1", value: { title: "甲", nodes: [1, 2] } },
    ]);
  });

  test("操作固定在创建时捕获的 userId，不跟随后续账号切换", async () => {
    const adapter = createMemoryAdapter();
    const previousUser = createLocalContentStore("7", { adapter });
    const currentUser = createLocalContentStore("8", { adapter });

    await Promise.all([
      previousUser.put("conversations", "same-id", { owner: "7" }),
      currentUser.put("conversations", "same-id", { owner: "8" }),
    ]);

    expect(await previousUser.get("conversations", "same-id")).toEqual({ owner: "7" });
    expect(await currentUser.get("conversations", "same-id")).toEqual({ owner: "8" });
  });

  test("并发 update 在每条记录上原子执行，不丢修改", async () => {
    const store = createLocalContentStore("7", { adapter: createMemoryAdapter() });
    await store.put("counters", "c", { value: 0 });

    await Promise.all(
      Array.from({ length: 24 }, () =>
        store.update<{ value: number }>("counters", "c", (current) => ({
          value: (current?.value ?? 0) + 1,
        })),
      ),
    );

    expect(await store.get("counters", "c")).toEqual({ value: 24 });
  });

  test("两个 store 模拟多标签页并发 update，仍按同一键串行且不丢修改", async () => {
    const adapter = createMemoryAdapter();
    const tabA = createLocalContentStore("7", { adapter });
    const tabB = createLocalContentStore("7", { adapter });
    await tabA.put("counters", "shared", { value: 0 });

    await Promise.all([
      ...Array.from({ length: 12 }, () =>
        tabA.update<{ value: number }>("counters", "shared", (current) => ({
          value: (current?.value ?? 0) + 1,
        })),
      ),
      ...Array.from({ length: 12 }, () =>
        tabB.update<{ value: number }>("counters", "shared", (current) => ({
          value: (current?.value ?? 0) + 1,
        })),
      ),
    ]);

    expect(await tabA.get("counters", "shared")).toEqual({ value: 24 });
  });

  test("列出当前用户实际存在的业务集合，不暴露内部文件集合", async () => {
    const store = createLocalContentStore("7", { adapter: createMemoryAdapter() });
    await store.put("canvases", "c1", { title: "甲" });
    await store.put("assets", "a1", { name: "一" });
    await store.put("assets", "a2", { name: "二" });
    await store.putFile("9001", new Blob(["文件"]));

    expect(await store.listCollections()).toEqual(["assets", "canvases"]);
  });

  test("update 返回 undefined 时删除，remove 也保持幂等", async () => {
    const store = createLocalContentStore("7", { adapter: createMemoryAdapter() });
    await store.put("drafts", "d1", { text: "旧" });
    expect(await store.update("drafts", "d1", () => undefined)).toBeUndefined();
    expect(await store.get("drafts", "d1")).toBeUndefined();
    await store.remove("drafts", "d1");
  });

  test("底层写入失败原样向调用方传播，不伪装成成功", async () => {
    const adapter = createMemoryAdapter();
    adapter.put = async () => {
      throw new DOMException("quota full", "QuotaExceededError");
    };
    const store = createLocalContentStore("7", { adapter });
    await expect(store.put("canvases", "c1", { title: "甲" })).rejects.toBeInstanceOf(DOMException);
  });

  test("底部 IndexedDB 缺失时明确抛错，不默默改用内存", () => {
    expect(() => getLocalContentStore("7")).toThrow(/IndexedDB/);
  });

  test("未登录且未显式传 userId 时抛出明确错误", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: () => null },
    });
    try {
      expect(() => getLocalContentStore()).toThrow(/未登录/);
    } finally {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});

describe("local-content-files", () => {
  test("OPFS 不可用时把 Blob 持久化到 IndexedDB", async () => {
    const adapter = createMemoryAdapter();
    const store = createLocalContentStore("7", { adapter });
    const record = await store.putFile("1001", new Blob(["本地视频"], { type: "video/mp4" }), {
      fileName: "成片.mp4",
    });
    const reopened = createLocalContentStore("7", { adapter });

    expect(record).toEqual({
      id: "1001",
      fileName: "成片.mp4",
      mimeType: "video/mp4",
      byteSize: 12,
      createdAt: expect.any(String),
    });
    expect(await (await reopened.readFile("1001"))?.text()).toBe("本地视频");
  });

  test("OPFS 可用时保存文件，并严格按账号隔离", async () => {
    const adapter = createMemoryAdapter();
    const opfs = createMemoryOpfs();
    const seven = createLocalContentStore("7", {
      adapter,
      opfs,
      createObjectUrl: () => "blob:seven",
      revokeObjectUrl: () => {},
    });
    const eight = createLocalContentStore("8", {
      adapter,
      opfs,
      createObjectUrl: () => "blob:eight",
      revokeObjectUrl: () => {},
    });
    await seven.putFile("2001", new Blob(["七"]));
    await eight.putFile("2001", new Blob(["八"]));

    expect(await (await seven.readFile("2001"))?.text()).toBe("七");
    expect(await (await eight.readFile("2001"))?.text()).toBe("八");
    expect(await seven.fileUrl("2001")).toBe("blob:seven");
    expect(await eight.fileUrl("2001")).toBe("blob:eight");
    await expect(
      seven.put("resources", "cross-account", {
        preview: await eight.fileUrl("2001"),
      }),
    ).rejects.toThrow(/不属于当前账号/);
    expect(opfs.files.size).toBe(2);
    releaseLocalFileUrls();
  });

  test("OPFS 读取丢失 Blob type 时按文件元信息恢复 MIME，内容不变", async () => {
    const adapter = createMemoryAdapter();
    const opfs: OpfsFileAdapter = {
      put: async () => {},
      read: async () => new Blob(["# 本地文档"]),
      delete: async () => {},
    };
    const store = createLocalContentStore("7", { adapter, opfs });
    await store.putFile("2051", new Blob(["# 本地文档"], { type: "application/octet-stream" }), {
      fileName: "说明.md",
      mimeType: "text/markdown",
    });

    const blob = await store.readFile("2051");
    expect(blob?.type).toBe("text/markdown");
    expect(blob?.size).toBe(new Blob(["# 本地文档"]).size);
    expect(await blob?.text()).toBe("# 本地文档");
  });

  test("IndexedDB 内容 type 与元信息不同时也按记录恢复 MIME", async () => {
    const adapter = createMemoryAdapter();
    const store = createLocalContentStore("7", { adapter });
    await store.putFile("2052", new Blob(["图片内容"], { type: "application/octet-stream" }), {
      fileName: "参考.png",
      mimeType: "image/png",
    });

    const blob = await store.readFile("2052");
    expect(blob?.type).toBe("image/png");
    expect(await blob?.text()).toBe("图片内容");
  });

  test("并发异步 OPFS 写入始终使用各自创建时捕获的账号 scope", async () => {
    const adapter = createMemoryAdapter();
    const files = new Map<string, Blob>();
    const releases = new Map<string, () => void>();
    const started: string[] = [];
    const waitForWrite = (id: string) =>
      new Promise<void>((resolve) => {
        releases.set(id, resolve);
      });
    const opfs: OpfsFileAdapter = {
      put: async (scope, id, blob) => {
        started.push(scope);
        await waitForWrite(id);
        files.set(`${scope}:${id}`, blob);
      },
      read: async (scope, id) => files.get(`${scope}:${id}`),
      delete: async (scope, id) => {
        files.delete(`${scope}:${id}`);
      },
    };
    const seven = createLocalContentStore("7", { adapter, opfs });
    const eight = createLocalContentStore("8", { adapter, opfs });

    const sevenWrite = seven.putFile("2101", new Blob(["七"]));
    const eightWrite = eight.putFile("2101", new Blob(["八"]));
    while (releases.size < 2) await Bun.sleep(0);
    for (const release of [...releases.values()].reverse()) release();
    await Promise.all([sevenWrite, eightWrite]);

    expect(started).toHaveLength(2);
    expect(started[0]).toMatch(/^[78]$/);
    expect(started[1]).toMatch(/^[78]$/);
    expect(await (await seven.readFile("2101"))?.text()).toBe("七");
    expect(await (await eight.readFile("2101"))?.text()).toBe("八");
  });

  test("OPFS 能力不支持时回退 IndexedDB Blob", async () => {
    const adapter = createMemoryAdapter();
    const store = createLocalContentStore("7", {
      adapter,
      opfs: {
        put: async () => {
          throw new DOMException("unsupported", "NotSupportedError");
        },
        read: async () => undefined,
        delete: async () => {},
      },
    });

    await store.putFile("2201", new Blob(["回退内容"]));
    expect(await (await store.readFile("2201"))?.text()).toBe("回退内容");
  });

  test("OPFS 写入失败直接传播且不回退到 IndexedDB", async () => {
    const adapter = createMemoryAdapter();
    const store = createLocalContentStore("7", {
      adapter,
      opfs: createMemoryOpfs(true),
    });

    await expect(store.putFile("3001", new Blob(["内容"]))).rejects.toBeInstanceOf(DOMException);
    expect(await store.readFile("3001")).toBeUndefined();
  });

  test("OPFS 覆写空间不足时旧文件与旧对象 URL 保持可用", async () => {
    const adapter = createMemoryAdapter();
    const files = new Map<string, Blob>();
    let quotaExceeded = false;
    const opfs: OpfsFileAdapter = {
      put: async (scope, id, blob) => {
        if (quotaExceeded) throw new DOMException("quota full", "QuotaExceededError");
        files.set(`${scope}:${id}`, blob);
      },
      read: async (scope, id) => files.get(`${scope}:${id}`),
      delete: async (scope, id) => {
        files.delete(`${scope}:${id}`);
      },
    };
    const revoked: string[] = [];
    const store = createLocalContentStore("7", {
      adapter,
      opfs,
      createObjectUrl: () => "blob:stable-old",
      revokeObjectUrl: (url) => revoked.push(url),
    });
    await store.putFile("3101", new Blob(["旧内容"]));
    expect(await store.fileUrl("3101")).toBe("blob:stable-old");

    quotaExceeded = true;
    await expect(store.putFile("3101", new Blob(["新内容"]))).rejects.toMatchObject({
      name: "QuotaExceededError",
    });

    expect(await (await store.readFile("3101"))?.text()).toBe("旧内容");
    expect(await store.fileUrl("3101")).toBe("blob:stable-old");
    expect(revoked).toEqual([]);
  });

  test("OPFS 不支持时 IndexedDB Blob 写入失败也原样传播", async () => {
    const adapter = createMemoryAdapter();
    adapter.update = async () => {
      throw new DOMException("quota full", "QuotaExceededError");
    };
    const store = createLocalContentStore("7", { adapter });

    await expect(store.putFile("3002", new Blob(["内容"]))).rejects.toBeInstanceOf(DOMException);
  });

  test("文件丢失时 readFile 返回 undefined，fileUrl 抛 404", async () => {
    const adapter = createMemoryAdapter();
    const store = createLocalContentStore("7", { adapter });
    await store.putFile("4001", new Blob(["内容"]));
    await adapter.remove("7", "__local_files__", "4001");

    expect(await store.readFile("4001")).toBeUndefined();
    const error = await store.fileUrl("4001").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalContentError);
    expect((error as LocalContentError).status).toBe(404);
  });

  test("已缓存对象 URL 在文件丢失后立即失效", async () => {
    const adapter = createMemoryAdapter();
    const revoked: string[] = [];
    const store = createLocalContentStore("7", {
      adapter,
      createObjectUrl: () => "blob:cached-before-loss",
      revokeObjectUrl: (url) => revoked.push(url),
    });
    await store.putFile("4101", new Blob(["内容"]));
    expect(await store.fileUrl("4101")).toBe("blob:cached-before-loss");
    await adapter.remove("7", "__local_files__", "4101");

    await expect(store.fileUrl("4101")).rejects.toMatchObject({ status: 404 });
    expect(revoked).toEqual(["blob:cached-before-loss"]);
  });

  test("对象 URL 写入时规范化为 local-asset 引用，读取时再恢复展示 URL", async () => {
    const adapter = createMemoryAdapter();
    const store = createLocalContentStore("7", { adapter });
    await store.putFile("5001", new Blob(["内容"], { type: "image/png" }));
    const objectUrl = await store.fileUrl("5001");
    await store.put("resources", "r1", { preview: objectUrl });

    const persisted = await createLocalContentStore("7", { adapter }).get<{
      preview: string;
    }>("resources", "r1");
    expect(persisted?.preview).toBe("local-asset:5001");

    const resolved = await resolveLocalReferences(persisted, store);
    expect(resolved.preview).toStartWith("blob:");
    expect(() => normalizeLocalReferences({ preview: "blob:foreign" })).toThrow(LocalContentError);
  });

  test("释放对象 URL 后不再复用旧地址", async () => {
    let created = 0;
    let revoked = 0;
    const store = createLocalContentStore("7", {
      adapter: createMemoryAdapter(),
      createObjectUrl: () => {
        created += 1;
        return `blob:local-${created}`;
      },
      revokeObjectUrl: () => {
        revoked += 1;
      },
    });
    await store.putFile("6001", new Blob(["内容"]));
    expect(await store.fileUrl("6001")).toBe("blob:local-1");
    releaseLocalFileUrls();
    expect(revoked).toBe(1);
    expect(await store.fileUrl("6001")).toBe("blob:local-2");
    releaseLocalFileUrls();
  });

  test("退出释放与在途 fileUrl 竞争时，旧操作不能重新创建对象 URL", async () => {
    const adapter = createMemoryAdapter();
    let created = 0;
    const store = createLocalContentStore("7", {
      adapter,
      createObjectUrl: () => `blob:after-logout-${++created}`,
      revokeObjectUrl: () => {},
    });
    await store.putFile("6101", new Blob(["内容"]));

    const originalGet = adapter.get;
    let markStarted = () => {};
    let releaseRead = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    adapter.get = async <T>(scope: string, collection: string, id: string) => {
      if (collection === "__local_files__") {
        markStarted();
        await readGate;
      }
      return originalGet<T>(scope, collection, id);
    };

    const pendingUrl = store.fileUrl("6101");
    await started;
    releaseLocalFileUrls();
    releaseRead();

    await expect(pendingUrl).rejects.toThrow(/页面退出/);
    expect(created).toBe(0);
    adapter.get = originalGet;
    expect(await store.fileUrl("6101")).toBe("blob:after-logout-1");
    releaseLocalFileUrls();
  });

  test("同 ID 复写成功会撤销旧对象 URL 并返回新内容地址", async () => {
    let created = 0;
    const revoked: string[] = [];
    const store = createLocalContentStore("7", {
      adapter: createMemoryAdapter(),
      createObjectUrl: () => `blob:revision-${++created}`,
      revokeObjectUrl: (url) => revoked.push(url),
    });
    await store.putFile("7001", new Blob(["旧"]));
    const oldUrl = await store.fileUrl("7001");

    await store.putFile("7001", new Blob(["新"]));
    const newUrl = await store.fileUrl("7001");

    expect(oldUrl).toBe("blob:revision-1");
    expect(newUrl).toBe("blob:revision-2");
    expect(revoked).toEqual([oldUrl]);
    expect(await (await store.readFile("7001"))?.text()).toBe("新");
  });

  test("两个 store 并发覆写同 ID 后只保留最终版本，旧物理文件被清理", async () => {
    const adapter = createMemoryAdapter();
    const files = new Map<string, Blob>();
    const opfs: OpfsFileAdapter = {
      put: async (scope, id, blob) => {
        await Bun.sleep(0);
        files.set(`${scope}:${id}`, blob);
      },
      read: async (scope, id) => files.get(`${scope}:${id}`),
      delete: async (scope, id) => {
        files.delete(`${scope}:${id}`);
      },
    };
    const tabA = createLocalContentStore("7", { adapter, opfs });
    const tabB = createLocalContentStore("7", { adapter, opfs });
    await tabA.putFile("7101", new Blob(["旧"]));

    await Promise.all([
      tabA.putFile("7101", new Blob(["甲"])),
      tabB.putFile("7101", new Blob(["乙"])),
    ]);

    const finalBlob = await tabA.readFile("7101");
    expect(["甲", "乙"]).toContain(await finalBlob?.text());
    expect(files.size).toBe(1);
    expect(await [...files.values()][0]?.text()).toBe(await finalBlob?.text());
  });

  test("listFileRecords 返回当前账号全部文件，供导出未被文档引用的文件", async () => {
    const adapter = createMemoryAdapter();
    const store = createLocalContentStore("7", { adapter });
    await store.putFile("7202", new Blob(["二"]), { fileName: "二.bin" });
    await store.putFile("7201", new Blob(["一"]), { fileName: "一.bin" });
    await createLocalContentStore("8", { adapter }).putFile("7201", new Blob(["别人"]));

    expect(await store.listFileRecords()).toEqual([
      expect.objectContaining({ id: "7201", fileName: "一.bin" }),
      expect.objectContaining({ id: "7202", fileName: "二.bin" }),
    ]);
  });
});

describe("newLocalId", () => {
  test("生成正十进制安全整数串", () => {
    const ids = new Set(Array.from({ length: 64 }, () => newLocalId()));
    expect(ids.size).toBeGreaterThan(60);
    for (const id of ids) {
      expect(id).toMatch(/^[1-9]\d*$/);
      expect(Number.isSafeInteger(Number(id))).toBe(true);
    }
  });
});
