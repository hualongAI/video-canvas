import { afterEach, describe, expect, test } from "bun:test";
import { useHualongCredentialsStore } from "@/store/credentials";
import { useModelsStore } from "@/store/models";
import type { TaskView } from "@/api/generation-task/type";
import { createTaskHandler } from "@/utils/local-content/task-routes";
import { prepareRuntimeInput } from "@/utils/local-content/task-media";
import type { LocalContentStore } from "@/utils/local-content/store";
import type { LocalContentRequest } from "@/utils/local-content/routes-types";
import { mergeTask } from "@/utils/tasks/merge";

/** 测试同一设备重开后的持久化行为。 */
function memoryStore(): LocalContentStore {
  const records = new Map<string, unknown>();
  const files = new Map<string, Blob>();
  return {
    async get<T>(collection: string, id: string) {
      return records.get(`${collection}/${id}`) as T | undefined;
    },
    async put(collection, id, value) {
      records.set(`${collection}/${id}`, structuredClone(value));
    },
    async update<T>(
      collection: string,
      id: string,
      change: (value: T | undefined) => T | undefined,
    ) {
      const value = change(records.get(`${collection}/${id}`) as T | undefined);
      if (value === undefined) records.delete(`${collection}/${id}`);
      else records.set(`${collection}/${id}`, structuredClone(value));
      return value;
    },
    async remove(collection, id) {
      records.delete(`${collection}/${id}`);
    },
    async list<T>(collection: string) {
      return [...records]
        .filter(([key]) => key.startsWith(`${collection}/`))
        .map(([key, value]) => ({ id: key.slice(collection.length + 1), value: value as T }));
    },
    async listCollections() {
      return [...new Set([...records.keys()].map((key) => key.split("/")[0]!))];
    },
    async listFileRecords() {
      return [];
    },
    async putFile(id, blob, metadata) {
      files.set(id, blob);
      return {
        id,
        fileName: metadata?.fileName ?? "",
        mimeType: blob.type,
        byteSize: blob.size,
        createdAt: new Date().toISOString(),
      };
    },
    async readFile(id) {
      return files.get(id);
    },
    async deleteFile(id) {
      files.delete(id);
    },
    async fileUrl(id) {
      return `blob:test-${id}`;
    },
  };
}

const view = (status = "running", outputs: unknown[] = []) => ({
  id: "201",
  status,
  version: 2,
  outputs,
  generation_status: status,
  local_save_status: "pending",
});
const submit: LocalContentRequest = {
  url: "/generation-tasks",
  method: "post",
  idempotencyKey: "click-1",
  data: {
    kind: "image",
    model_id: "model",
    canvas_id: "101",
    node_id: "node",
    input: { prompt: "测试" },
  },
};

afterEach(() => {
  useModelsStore.getState().clear();
  useHualongCredentialsStore.setState({ view: null, status: "idle", sessionKey: null });
});

describe("生成结果先保存到设备再完成", () => {
  test("local-runtime 提交携带开始时冻结的 credential_ref，重试不跟随默认 Key", async () => {
    useModelsStore.getState().clear();
    useHualongCredentialsStore.setState({
      status: "ready",
      view: {
        credentials: [
          {
            id: "image-a",
            name: "图片 A",
            maskedKey: "sk-****mage",
            groupIds: ["25"],
            groupNames: ["生图"],
            usages: ["image"],
            defaultFor: ["image"],
          },
          {
            id: "image-b",
            name: "图片 B",
            maskedKey: "sk-****mage",
            groupIds: ["25"],
            groupNames: ["生图"],
            usages: ["image"],
            defaultFor: [],
          },
        ],
        defaults: { image: "image-a", video: null, text: null },
      },
    });
    const store = memoryStore();
    const refs: unknown[] = [];
    let attempts = 0;
    const request = async <T>(req: LocalContentRequest) => {
      if (req.url === "/local-runtime/tasks" && req.method === "post") {
        refs.push((req.data as { credential_ref?: string }).credential_ref);
        attempts += 1;
        if (attempts === 1) {
          useHualongCredentialsStore.setState((state) => ({
            view: state.view
              ? { ...state.view, defaults: { ...state.view.defaults, image: "image-b" } }
              : null,
          }));
          throw new Error("network");
        }
        return view() as T;
      }
      return view() as T;
    };
    const handle = createTaskHandler({ getStore: () => store, request });

    await expect(handle(submit)).rejects.toThrow("network");
    await handle(submit);

    expect(refs).toEqual(["image-a", "image-a"]);
  });

  test("图片、视频、音频参考只按需上传临时运行时，重复引用复用运行时编号", async () => {
    const store = memoryStore();
    await store.putFile("101", new Blob(["图片"], { type: "image/png" }), {
      fileName: "参考.png",
    });
    await store.putFile("102", new Blob(["视频"], { type: "video/mp4" }), {
      fileName: "参考.mp4",
    });
    await store.putFile("103", new Blob(["音频"], { type: "audio/mpeg" }), {
      fileName: "参考.mp3",
    });
    await store.put("assets", "101", { file_name: "参考.png" });
    await store.put("assets", "102", { file_name: "参考.mp4" });
    await store.put("assets", "103", { file_name: "参考.mp3" });
    const uploads: Array<{ url: string; fileName: string }> = [];
    let nextRuntimeId = 900;
    const request = async <T>(request: LocalContentRequest) => {
      const form = request.data as FormData;
      const file = form.get("file");
      if (!(file instanceof File)) throw new Error("expected uploaded file");
      uploads.push({ url: request.url, fileName: file.name });
      return { id: nextRuntimeId++ } as T;
    };

    const input = await prepareRuntimeInput(
      store,
      {
        images: [101, "101"],
        videos: [102],
        audios: [103],
        prompt: "保留提示词",
      },
      request,
    );

    expect(input).toEqual({
      images: [900, 900],
      videos: [901],
      audios: [902],
      prompt: "保留提示词",
    });
    expect(uploads).toEqual([
      { url: "/local-runtime/assets", fileName: "参考.png" },
      { url: "/local-runtime/assets", fileName: "参考.mp4" },
      { url: "/local-runtime/assets", fileName: "参考.mp3" },
    ]);
  });

  test("参考文件超过 95MiB 时在创建上传请求前明确拒绝", async () => {
    const store = memoryStore();
    const oversized = new Blob(["small placeholder"], { type: "video/mp4" });
    Object.defineProperty(oversized, "size", { value: 95 * 1024 * 1024 + 1 });
    await store.putFile("104", oversized, { fileName: "large.mp4" });
    let requests = 0;
    const request = async <T>() => {
      requests += 1;
      return { id: 900 } as T;
    };

    await expect(prepareRuntimeInput(store, { videos: ["104"] }, request)).rejects.toMatchObject({
      status: 413,
      message: "单个参考文件不能超过95MiB，请压缩或裁剪",
    });
    expect(requests).toBe(0);
  });

  test("官方音色首次使用下载到本机，之后复用本地副本再上传运行时", async () => {
    const store = memoryStore();
    const uploads: Array<{ fileName: string; text: string }> = [];
    let runtimeId = 910;
    let resolutions = 0;
    const officialVoice = async (id: string) => {
      resolutions += 1;
      return {
        id,
        fileName: "官方音色.mp3",
        mimeType: "audio/mpeg",
        blob: new File(["official voice"], "官方音色.mp3", { type: "audio/mpeg" }),
      };
    };
    const request = async <T>(request: LocalContentRequest) => {
      const form = request.data as FormData;
      const file = form.get("file");
      if (!(file instanceof File)) throw new Error("expected uploaded file");
      uploads.push({ fileName: file.name, text: await file.text() });
      return { id: runtimeId++ } as T;
    };

    const first = await prepareRuntimeInput(
      store,
      { audios: [77] },
      request,
      undefined,
      officialVoice,
      () => "501",
    );
    const second = await prepareRuntimeInput(
      store,
      { audios: [77] },
      request,
      undefined,
      officialVoice,
      () => "unexpected-new-id",
    );

    expect(first.audios).toEqual([910]);
    expect(second.audios).toEqual([911]);
    expect(resolutions).toBe(1);
    expect(uploads).toEqual([
      { fileName: "官方音色.mp3", text: "official voice" },
      { fileName: "官方音色.mp3", text: "official voice" },
    ]);
    expect(await store.readFile("501")).toBeDefined();
    expect(await store.get("assets", "501")).toMatchObject({
      id: "501",
      kind: "audio",
      file_name: "官方音色.mp3",
      mime_type: "audio/mpeg",
    });
    expect(await store.get("_local-official-voice-aliases", "77")).toMatchObject({
      local_asset_id: "501",
    });
  });

  test("本地参考文件已清除时在付费提交前拒绝", async () => {
    const store = memoryStore();
    const request = async <T>() => ({ id: 900 }) as T;

    await expect(prepareRuntimeInput(store, { images: [101] }, request)).rejects.toMatchObject({
      status: 410,
    });
  });

  test("同一点击重试与重新打开不会重复提交付费生成", async () => {
    const store = memoryStore();
    let submissions = 0;
    const request = async <T>(req: LocalContentRequest) => {
      if (req.method === "post") submissions++;
      return view() as T;
    };
    const first = createTaskHandler({ getStore: () => store, request });
    await first(submit);
    const reopened = createTaskHandler({ getStore: () => store, request });
    await reopened(submit);
    expect(submissions).toBe(1);
    expect(await store.get("tasks", "201")).toMatchObject({ node_id: "node", prompt: "测试" });
  });

  test("下载失败保留待保存任务，重试只下载且完整写入生成历史", async () => {
    const store = memoryStore();
    let submissions = 0;
    let attempts = 0;
    const request = async <T>(req: LocalContentRequest) => {
      if (req.method === "post") {
        submissions++;
        return view() as T;
      }
      return view("succeeded", [{ asset_id: "301", media_type: "image" }]) as T;
    };
    const handle = createTaskHandler({
      getStore: () => store,
      request,
      nextId: () => "401",
      download: async () => {
        if (++attempts === 1) throw new Error("下载中断");
        return new Blob(["generated"], { type: "image/png" });
      },
    });
    await handle(submit);
    expect((await handle({ url: "/generation-tasks/201", method: "get" }))?.data).toMatchObject({
      status: "finalizing",
      local_save_status: "failed",
    });
    expect((await handle({ url: "/generation-tasks/201", method: "get" }))?.data).toMatchObject({
      status: "succeeded",
      outputs: [{ asset_id: "401", url: "local-asset:401" }],
    });
    expect(await store.readFile("401")).toBeDefined();
    expect((await store.list("generated")).length).toBe(1);
    expect(submissions).toBe(1);
  });

  test("设备空间不足不可把生成成功报告为设备保存成功", async () => {
    const store = memoryStore();
    const handle = createTaskHandler({
      getStore: () => store,
      request: async <T>(req: LocalContentRequest) =>
        (req.method === "post"
          ? view()
          : view("succeeded", [{ asset_id: "301", media_type: "video" }])) as T,
      download: async () => new Blob(["movie"], { type: "video/mp4" }),
    });
    await handle(submit);
    store.putFile = async () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    expect((await handle({ url: "/generation-tasks/201", method: "get" }))?.data).toMatchObject({
      status: "finalizing",
      local_save_status: "failed",
      generation_status: "succeeded",
    });
    expect((await store.list("generated")).length).toBe(0);
  });

  test("已保存到设备的任务无需依赖服务器临时结果存活", async () => {
    const store = memoryStore();
    await store.put("tasks", "201", {
      ...view("succeeded"),
      local_save_status: "succeeded",
      node_id: "node",
    });
    const handle = createTaskHandler({
      getStore: () => store,
      request: async () => {
        throw new Error("服务器结果已过期");
      },
    });
    expect((await handle({ url: "/generation-tasks/201", method: "get" }))?.data).toMatchObject({
      status: "succeeded",
    });
  });

  test("受理后设备写任务失败，重开只读认领原任务并恢复提示词", async () => {
    const store = memoryStore();
    const originalUpdate = store.update.bind(store);
    let failTaskWrite = true;
    store.update = async (collection, id, change) => {
      if (collection === "tasks" && failTaskWrite) {
        failTaskWrite = false;
        throw new DOMException("full", "QuotaExceededError");
      }
      return originalUpdate(collection, id, change);
    };
    let submissions = 0;
    const calls: LocalContentRequest[] = [];
    const request = async <T>(req: LocalContentRequest) => {
      calls.push(req);
      if (req.method === "post") {
        submissions++;
        return view() as T;
      }
      return (req.url === "/local-runtime/tasks" ? [view()] : view()) as T;
    };
    const first = createTaskHandler({ getStore: () => store, request });
    await expect(first(submit)).rejects.toMatchObject({ name: "QuotaExceededError" });
    expect(await store.get("tasks", "201")).toBeUndefined();

    const reopened = createTaskHandler({ getStore: () => store, request });
    expect((await reopened({ url: "/generation-tasks", method: "get" }))?.data).toMatchObject([
      { id: "201", node_id: "node", prompt: "测试", status: "running" },
    ]);
    expect(submissions).toBe(1);
    expect(calls[1]).toMatchObject({
      method: "get",
      url: "/local-runtime/tasks",
      params: { idempotency_key: "click-1:0" },
    });
  });

  test("重开时未找到已受理回执，不自动提交付费生成", async () => {
    const store = memoryStore();
    await store.put("task-submissions", "click-1:0", {
      body: submit.data,
      nodeId: "node",
      runtimeInput: { prompt: "测试" },
    });
    const methods: string[] = [];
    const handle = createTaskHandler({
      getStore: () => store,
      request: async <T>(req: LocalContentRequest) => {
        methods.push(req.method);
        return [] as T;
      },
    });
    expect((await handle({ url: "/generation-tasks", method: "get" }))?.data).toEqual([]);
    expect(methods).toEqual(["get"]);
    expect(await store.get("task-submissions", "click-1:0")).toBeDefined();
  });

  test("服务端仅领取部分产物时，不提前完成或按不完整下标认领文件", async () => {
    const store = memoryStore();
    let downloads = 0;
    const handle = createTaskHandler({
      getStore: () => store,
      request: async <T>(req: LocalContentRequest) =>
        (req.method === "post"
          ? view()
          : {
              ...view("finalizing", [{ asset_id: "302", media_type: "image" }]),
              generation_status: "succeeded",
              memory_status: "failed",
              recoverable: true,
            }) as T,
      download: async () => {
        downloads++;
        return new Blob(["partial"]);
      },
    });
    await handle(submit);
    expect((await handle({ url: "/generation-tasks/201", method: "get" }))?.data).toMatchObject({
      status: "finalizing",
      local_save_status: "failed",
      outputs: [],
    });
    expect(downloads).toBe(0);
    expect(await store.list("task-outputs")).toEqual([]);
  });

  test("产物已无法领取时明确结束，不永久显示生成中或重新提交", async () => {
    const store = memoryStore();
    let calls = 0;
    const handle = createTaskHandler({
      getStore: () => store,
      request: async <T>(req: LocalContentRequest) => {
        calls++;
        return (
          req.method === "post"
            ? view()
            : {
                ...view("finalizing"),
                generation_status: "succeeded",
                memory_status: "failed",
                recoverable: false,
                error_code: "LOCAL_RUNTIME_MEMORY_FAILED",
                error_message: "生成已完成，但产物已不可领取",
              }
        ) as T;
      },
    });
    await handle(submit);
    expect((await handle({ url: "/generation-tasks/201", method: "get" }))?.data).toMatchObject({
      status: "failed",
      generation_status: "succeeded",
      local_save_status: "failed",
      error_message: "生成已完成，但产物已不可领取",
    });
    await handle({ url: "/generation-tasks/201", method: "get" });
    expect(calls).toBe(2);
  });

  test("服务器明确完成却未返回产物时报告结果缺失，不永久重试保存", async () => {
    const store = memoryStore();
    const handle = createTaskHandler({
      getStore: () => store,
      request: async <T>(req: LocalContentRequest) =>
        (req.method === "post" ? view() : { ...view("succeeded"), memory_status: "ready" }) as T,
    });
    await handle(submit);
    expect((await handle({ url: "/generation-tasks/201", method: "get" }))?.data).toMatchObject({
      status: "failed",
      generation_status: "succeeded",
      error_code: "LOCAL_OUTPUT_MISSING",
    });
  });

  test("取消完成后迟到的刷新不能把本机任务改回运行中", async () => {
    const store = memoryStore();
    let releaseRefresh!: (value: unknown) => void;
    let refreshStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });
    const stale = new Promise((resolve) => {
      releaseRefresh = resolve;
    });
    const handle = createTaskHandler({
      getStore: () => store,
      request: async <T>(req: LocalContentRequest) => {
        if (req.url.endsWith("/cancel")) return view("canceled") as T;
        if (req.method === "post") return view() as T;
        refreshStarted();
        return (await stale) as T;
      },
    });
    await handle(submit);
    const refreshing = handle({ url: "/generation-tasks/201", method: "get" });
    await started;
    await handle({ url: "/generation-tasks/201/cancel", method: "post" });
    releaseRefresh(view());
    expect((await refreshing)?.data).toMatchObject({ status: "canceled" });
    expect(await store.get("tasks", "201")).toMatchObject({ status: "canceled" });
  });

  test("active GET 的高版本 running 不被迟到 POST 覆盖，后续成功仍可推进 Zustand", async () => {
    const store = memoryStore();
    let releasePost!: (value: unknown) => void;
    let postStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      postStarted = resolve;
    });
    const delayedPost = new Promise((resolve) => {
      releasePost = resolve;
    });
    let refreshGets = 0;
    const request = async <T>(req: LocalContentRequest) => {
      if (req.url === "/local-runtime/tasks" && req.method === "post") {
        postStarted();
        return (await delayedPost) as T;
      }
      if (
        req.url === "/local-runtime/tasks" &&
        req.method === "get" &&
        req.params?.idempotency_key === "click-1:0"
      ) {
        return [{ ...view("running"), version: 10 }] as T;
      }
      if (req.url === "/local-runtime/tasks/201" && req.method === "get") {
        refreshGets += 1;
        return (
          refreshGets === 1
            ? { ...view("running"), version: 10 }
            : {
                ...view("succeeded", [{ asset_id: "301", media_type: "image" }]),
                version: 6,
                generation_status: "succeeded",
              }
        ) as T;
      }
      throw new Error(`unexpected request ${req.method} ${req.url}`);
    };
    const handle = createTaskHandler({
      getStore: () => store,
      request,
      nextId: () => "401",
      download: async () => new Blob(["generated"], { type: "image/png" }),
    });

    const initial = handle(submit);
    await started;
    const recovered = await handle({
      url: "/generation-tasks",
      method: "get",
      params: { status: "active" },
    });
    expect(recovered?.data).toMatchObject([
      {
        id: "201",
        status: "running",
      },
    ]);
    if (!recovered) throw new Error("active GET 未返回");
    const recoveredTask = (recovered.data as TaskView[])[0]!;
    expect(recoveredTask.version).toBeGreaterThanOrEqual(10);
    const zustand = mergeTask({}, recoveredTask);
    expect(zustand.tasks["201"]).toMatchObject({
      status: "running",
      version: recoveredTask.version,
    });
    const beforeLatePost = await store.get<{
      status: string;
      version: number;
    }>("tasks", "201");
    expect(beforeLatePost).toMatchObject({ status: "running" });
    expect(refreshGets).toBe(1);

    releasePost({
      ...view("running"),
      version: 3,
      prompt: "迟到的初始回包",
    });
    const accepted = await initial;
    if (!accepted) throw new Error("initial POST 未返回");
    const acceptedTask = (accepted.data as { items: Array<{ task: TaskView }> }).items[0]!.task;
    expect(acceptedTask).toMatchObject({
      status: "running",
    });
    expect(acceptedTask.version).toBeGreaterThanOrEqual(beforeLatePost!.version);

    const succeeding = await handle({
      url: "/generation-tasks",
      method: "get",
      params: { status: "active" },
    });
    if (!succeeding) throw new Error("成功对账未返回");
    const succeededTask = (succeeding.data as TaskView[])[0]!;
    expect(succeededTask).toMatchObject({
      status: "succeeded",
      local_save_status: "succeeded",
      outputs: [{ asset_id: "401", url: "local-asset:401" }],
    });
    const merged = mergeTask(zustand.tasks, succeededTask);
    expect(merged.applied).toBe(true);
    expect(merged.tasks["201"]).toMatchObject({
      status: "succeeded",
      outputs: [{ asset_id: "401", url: "local-asset:401" }],
    });
    const final = await store.get<{
      status: string;
      version: number;
      outputs: Array<{ asset_id: string; url: string }>;
      prompt: string;
    }>("tasks", "201");
    expect(final).toMatchObject({
      status: "succeeded",
      local_save_status: "succeeded",
      outputs: [{ asset_id: "401", url: "local-asset:401" }],
    });
    expect(final!.version).toBeGreaterThanOrEqual(acceptedTask.version);
  });

  test("active GET 在迟到 POST 前已保存完成时，旧回包不丢产物也不降低版本", async () => {
    const store = memoryStore();
    let releasePost!: (value: unknown) => void;
    let postStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      postStarted = resolve;
    });
    const delayedPost = new Promise((resolve) => {
      releasePost = resolve;
    });
    const request = async <T>(req: LocalContentRequest) => {
      if (req.url === "/local-runtime/tasks" && req.method === "post") {
        postStarted();
        return (await delayedPost) as T;
      }
      if (
        req.url === "/local-runtime/tasks" &&
        req.method === "get" &&
        req.params?.idempotency_key === "click-1:0"
      ) {
        return [{ ...view("running"), version: 2 }] as T;
      }
      if (req.url === "/local-runtime/tasks/201" && req.method === "get") {
        return {
          ...view("succeeded", [{ asset_id: "301", media_type: "image" }]),
          version: 6,
          generation_status: "succeeded",
        } as T;
      }
      throw new Error(`unexpected request ${req.method} ${req.url}`);
    };
    const handle = createTaskHandler({
      getStore: () => store,
      request,
      nextId: () => "401",
      download: async () => new Blob(["generated"], { type: "image/png" }),
    });

    const initial = handle(submit);
    await started;
    await handle({
      url: "/generation-tasks",
      method: "get",
      params: { status: "active" },
    });
    const savedBeforePost = await store.get<TaskView & { local_save_status?: string }>(
      "tasks",
      "201",
    );
    expect(savedBeforePost).toMatchObject({
      status: "succeeded",
      local_save_status: "succeeded",
      outputs: [{ asset_id: "401", url: "local-asset:401" }],
    });

    releasePost({ ...view("running"), version: 2 });
    const accepted = await initial;
    if (!accepted) throw new Error("initial POST 未返回");
    const acceptedTask = (accepted.data as { items: Array<{ task: TaskView }> }).items[0]!.task;
    expect(acceptedTask).toMatchObject({
      status: "succeeded",
      outputs: [{ asset_id: "401", url: "local-asset:401" }],
    });
    expect(acceptedTask.version).toBeGreaterThanOrEqual(savedBeforePost!.version);
    expect(await store.get("tasks", "201")).toMatchObject({
      status: "succeeded",
      local_save_status: "succeeded",
      outputs: [{ asset_id: "401", url: "local-asset:401" }],
      version: acceptedTask.version,
    });
  });
});
