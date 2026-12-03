import { afterEach, expect, test } from "bun:test";

import type { TaskView } from "@/api/generation-task/type";
import type { LocalContentAdapter } from "@/utils/local-content/adapter-contract";
import {
  assetIdForObjectUrl,
  releaseLocalFileUrls,
} from "@/utils/local-content/object-url-registry";
import { createLocalContentStore } from "@/utils/local-content/store-engine";
import { saveTaskOutput } from "@/utils/local-content/task-media";

/** 共享持久化数据，模拟同一账号的两个独立请求各自打开 store。 */
function adapter(): LocalContentAdapter {
  const data = new Map<string, unknown>();
  const keyOf = (...parts: string[]) => JSON.stringify(parts);
  return {
    async get<T>(scope: string, collection: string, id: string) {
      return data.get(keyOf(scope, collection, id)) as T | undefined;
    },
    async put(scope, collection, id, value) {
      data.set(keyOf(scope, collection, id), structuredClone(value));
    },
    async remove(scope, collection, id) {
      data.delete(keyOf(scope, collection, id));
    },
    async list() {
      return [];
    },
    async listCollections() {
      return [];
    },
    async update<T>(
      scope: string,
      collection: string,
      id: string,
      change: (current: T | undefined) => T | undefined,
    ) {
      const key = keyOf(scope, collection, id);
      const next = change(data.get(key) as T | undefined);
      if (next === undefined) data.delete(key);
      else data.set(key, structuredClone(next));
      return next;
    },
  };
}

/** 受控异步边界，让第一次领取完成后第二个迟到下载才返回。 */
function gate() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const task: TaskView = {
  id: "36",
  canvas_id: null,
  node_id: "video",
  kind: "video",
  model_id: "muse",
  status: "finalizing",
  progress: 100,
  outputs: null,
  error_code: null,
  error_message: null,
  credits: 0,
  charged_credits: null,
  version: 1,
  deadline_at: null,
  created_at: "2026-12-03T06:15:03Z",
  submitted_at: null,
  finished_at: null,
};

afterEach(releaseLocalFileUrls);

test("并发领取同一视频不会覆写已交付的文件或撤销正在播放的地址", async () => {
  const persistence = adapter();
  const revoked: string[] = [];
  let urls = 0;
  const options = {
    adapter: persistence,
    createObjectUrl: () => `blob:race-${++urls}`,
    revokeObjectUrl: (url: string) => revoked.push(url),
  };
  const firstStore = createLocalContentStore("5", options);
  const secondStore = createLocalContentStore("5", options);
  const firstDownload = gate();
  const secondDownload = gate();
  const started = gate();
  let downloads = 0;
  const download = async () => {
    downloads += 1;
    if (downloads === 1) {
      started.release();
      await firstDownload.promise;
    } else {
      await secondDownload.promise;
    }
    return new Blob(["video"], { type: "video/mp4" });
  };
  const output = { asset_id: "301", media_type: "video" };
  const first = saveTaskOutput(firstStore, task, output, 0, () => "401", download);
  await started.promise;
  const second = saveTaskOutput(secondStore, task, output, 0, () => "402", download);
  /** 允许第二个请求进入首次领取；修复后它会等待同一产物的保存锁。 */
  await new Promise((resolve) => setTimeout(resolve, 20));
  firstDownload.release();
  const saved = await first;
  const firstUrl = await firstStore.fileUrl(String(saved.asset_id));
  secondDownload.release();
  await second;
  expect(assetIdForObjectUrl(firstUrl, "5")).toBe("401");
  expect(revoked).toEqual([]);
  expect(await secondStore.fileUrl("401")).toBe(firstUrl);
  expect(downloads).toBe(1);
});

test("账号之间即使文件编号相同，也不会共用内容或等待对方的下载", async () => {
  const persistence = adapter();
  const firstStore = createLocalContentStore("5", { adapter: persistence });
  const secondStore = createLocalContentStore("6", { adapter: persistence });
  const blocked = gate();
  const started = gate();
  const output = { asset_id: "301", media_type: "video" };
  const first = saveTaskOutput(
    firstStore,
    task,
    output,
    0,
    () => "401",
    async () => {
      started.release();
      await blocked.promise;
      return new Blob(["first"], { type: "video/mp4" });
    },
  );
  await started.promise;
  try {
    await saveTaskOutput(
      secondStore,
      task,
      output,
      0,
      () => "401",
      async () => {
        return new Blob(["second"], { type: "video/mp4" });
      },
    );
    expect(await (await secondStore.readFile("401"))?.text()).toBe("second");
  } finally {
    blocked.release();
    await first;
  }
  expect(await (await firstStore.readFile("401"))?.text()).toBe("first");
});

test("首次下载失败释放保存锁，后续请求可以继续领取原任务", async () => {
  const persistence = adapter();
  const firstStore = createLocalContentStore("5", { adapter: persistence });
  const secondStore = createLocalContentStore("5", { adapter: persistence });
  const output = { asset_id: "301", media_type: "video" };
  await expect(
    saveTaskOutput(
      firstStore,
      task,
      output,
      0,
      () => "401",
      async () => {
        throw new Error("temporary download failure");
      },
    ),
  ).rejects.toThrow("temporary download failure");
  const saved = await saveTaskOutput(
    secondStore,
    task,
    output,
    0,
    () => "402",
    async () => new Blob(["recovered"], { type: "video/mp4" }),
  );
  expect(saved.asset_id).toBe("401");
  expect(await (await secondStore.readFile("401"))?.text()).toBe("recovered");
});

test("等待原视频保存期间取消的请求，不继续写入生成记录", async () => {
  const persistence = adapter();
  const firstStore = createLocalContentStore("5", { adapter: persistence });
  const secondStore = createLocalContentStore("5", { adapter: persistence });
  const blocked = gate();
  const started = gate();
  const controller = new AbortController();
  const output = { asset_id: "301", media_type: "video" };
  const first = saveTaskOutput(
    firstStore,
    task,
    output,
    0,
    () => "401",
    async () => {
      started.release();
      await blocked.promise;
      return new Blob(["video"], { type: "video/mp4" });
    },
  );
  await started.promise;
  let secondRecords = 0;
  const put = secondStore.put;
  secondStore.put = async (...args) => {
    secondRecords += 1;
    return put(...args);
  };
  const second = saveTaskOutput(
    secondStore,
    task,
    output,
    0,
    () => "402",
    async () => {
      throw new Error("不应下载第二次");
    },
    controller.signal,
  );
  controller.abort();
  const settled = second.then(
    () => undefined,
    (error: unknown) => error,
  );
  blocked.release();
  await first;
  const error = await settled;
  expect(error).toBeInstanceOf(DOMException);
  expect(error instanceof DOMException && error.name).toBe("AbortError");
  expect(secondRecords).toBe(0);
});
