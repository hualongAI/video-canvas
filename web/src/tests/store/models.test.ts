import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { ModelInfo } from "@/api/model/type";
import { useHualongCredentialsStore } from "@/store/credentials";
import { credentialIdForModelKind, credentialIdForUsage, useModelsStore } from "@/store/models";
import service from "@/utils/requests/service";
import { setToken } from "@/utils/storage/token";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, reject, resolve };
};

const model = (key: string) => ({ key }) as ModelInfo;

const memoryStorage = (): Storage => {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, String(value)),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  };
};

/** 拼一个只有 user_id 有意义的 JWT；前端不校验签名 */
const userToken = (userId: number) => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256" })}.${encode({ user_id: userId })}.sig`;
};

describe("模型清单缓存", () => {
  let get: ReturnType<typeof spyOn>;

  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = memoryStorage();
    useModelsStore.setState({
      byKind: {
        image: {
          status: "ready",
          models: [],
          loadedAt: Date.now(),
        },
        video: {
          status: "ready",
          models: [],
          loadedAt: Date.now(),
        },
      },
    });
    get = spyOn(service, "get").mockResolvedValue([] as never);
  });

  afterEach(() => {
    get.mockRestore();
    useModelsStore.setState({ byKind: {} });
    useHualongCredentialsStore.setState({ view: null, status: "idle" });
  });

  test("更换计费 Key 后强制刷新已经加载的全部模型类型", async () => {
    expect(await useModelsStore.getState().reloadAll()).toBe(true);

    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledWith("/models", { kind: "image" });
    expect(get).toHaveBeenCalledWith("/models", { kind: "video" });
  });

  test("切换 Key 时旧请求晚返回不能覆盖新版本，也不能删掉新 inflight", async () => {
    const oldRequest = deferred<ModelInfo[]>();
    const newRequest = deferred<ModelInfo[]>();
    useModelsStore.setState({
      byKind: {
        image: {
          status: "ready",
          models: [model("old-key-model")],
          loadedAt: Date.now(),
        },
      },
    });
    get
      .mockImplementationOnce(() => oldRequest.promise as never)
      .mockImplementationOnce(() => newRequest.promise as never);

    const oldLoad = useModelsStore.getState().load("image", true);
    const reload = useModelsStore.getState().reloadAll();

    expect(get).toHaveBeenCalledTimes(2);
    oldRequest.resolve([model("old-key-model")]);
    await oldLoad;
    expect(useModelsStore.getState().byKind.image).toEqual({
      status: "loading",
      models: [],
      loadedAt: 0,
    });

    newRequest.resolve([model("new-key-model")]);
    expect(await reload).toBe(true);
    expect(useModelsStore.getState().byKind.image.models.map((item) => item.key)).toEqual([
      "new-key-model",
    ]);
  });

  test("切换 Key 后刷新失败清空旧清单，不恢复旧 Key 的模型权限", async () => {
    useModelsStore.setState({
      byKind: {
        image: {
          status: "ready",
          models: [model("old-key-model")],
          loadedAt: Date.now(),
        },
      },
    });
    get.mockRejectedValueOnce(new Error("models unavailable"));

    expect(await useModelsStore.getState().reloadAll()).toBe(false);

    expect(useModelsStore.getState().byKind.image).toEqual({
      status: "error",
      models: [],
      loadedAt: 0,
    });
  });

  test("切换图片 Key 只替换图片缓存，视频清单保持不动", async () => {
    useHualongCredentialsStore.setState({
      status: "ready",
      view: {
        credentials: [
          {
            id: "old-image",
            name: "旧图片",
            maskedKey: "sk-****mage",
            groupIds: ["25"],
            groupNames: ["生图"],
            usages: ["image"],
            defaultFor: ["image"],
          },
          {
            id: "video-key",
            name: "视频",
            maskedKey: "sk-****ideo",
            groupIds: ["34"],
            groupNames: ["视频"],
            usages: ["video"],
            defaultFor: ["video"],
          },
        ],
        defaults: { image: "old-image", video: "video-key", text: null },
      },
    });
    useModelsStore.setState({
      byKind: {
        image: {
          status: "ready",
          models: [model("old-image-model")],
          loadedAt: Date.now(),
        },
        video: {
          status: "ready",
          models: [model("video-model")],
          loadedAt: Date.now(),
        },
      },
    });
    const request = deferred<ModelInfo[]>();
    get.mockImplementationOnce(() => request.promise as never);

    const switching = useModelsStore.getState().replaceUsageCredential("image", "new-image");
    expect(get).toHaveBeenCalledWith("/models", {
      kind: "image",
      credential_id: "new-image",
    });
    expect(useModelsStore.getState().byKind.image).toEqual({
      status: "loading",
      models: [],
      loadedAt: 0,
    });
    expect(useModelsStore.getState().byKind.video.models.map((item) => item.key)).toEqual([
      "video-model",
    ]);

    request.resolve([model("new-image-model")]);
    expect(await switching).toBe(true);
    expect(useModelsStore.getState().byKind.image.models.map((item) => item.key)).toEqual([
      "new-image-model",
    ]);
    expect(useModelsStore.getState().byKind.video.models.map((item) => item.key)).toEqual([
      "video-model",
    ]);
    expect(credentialIdForModelKind("image")).toBe("new-image");
    expect(credentialIdForUsage("video")).toBe("video-key");
  });

  test("连续切换图片 Key 时旧请求晚返回不能覆盖当前 Key", async () => {
    useHualongCredentialsStore.setState({
      status: "ready",
      view: {
        credentials: [],
        defaults: { image: "old-image", video: null, text: null },
      },
    });
    const first = deferred<ModelInfo[]>();
    const second = deferred<ModelInfo[]>();
    get
      .mockImplementationOnce(() => first.promise as never)
      .mockImplementationOnce(() => second.promise as never);

    const firstSwitch = useModelsStore.getState().replaceUsageCredential("image", "first");
    const secondSwitch = useModelsStore.getState().replaceUsageCredential("image", "second");
    first.resolve([model("first-model")]);
    expect(await firstSwitch).toBe(false);
    expect(useModelsStore.getState().byKind.image.status).toBe("loading");

    second.resolve([model("second-model")]);
    expect(await secondSwitch).toBe(true);
    expect(useModelsStore.getState().byKind.image.models.map((item) => item.key)).toEqual([
      "second-model",
    ]);
  });

  test("模型 scope 含当前用户，切换账号后同名凭据和模型 key 也不能串用", async () => {
    setToken(userToken(1), 2_000_000_000);
    useHualongCredentialsStore.setState({
      status: "ready",
      sessionKey: "user:1",
      view: {
        credentials: [],
        defaults: { image: "same-key", video: null, text: null },
      },
    });
    const oldRequest = deferred<ModelInfo[]>();
    const newRequest = deferred<ModelInfo[]>();
    get
      .mockImplementationOnce(() => oldRequest.promise as never)
      .mockImplementationOnce(() => newRequest.promise as never);

    const oldLoad = useModelsStore.getState().load("image", true);
    setToken(userToken(2), 2_000_000_000);
    const newLoad = useModelsStore.getState().load("image", true);

    oldRequest.resolve([model("user-1-model")]);
    await oldLoad;
    expect(useModelsStore.getState().byKind.image).toEqual({
      status: "loading",
      models: [],
      loadedAt: 0,
    });

    newRequest.resolve([model("user-2-model")]);
    await newLoad;
    expect(useModelsStore.getState().byKind.image.models.map((item) => item.key)).toEqual([
      "user-2-model",
    ]);
    setToken("", 0);
  });

  test("切换文字 Key 同时清刷 text 与已加载 agent，旧 Agent 请求不能覆盖", async () => {
    setToken(userToken(7), 2_000_000_000);
    useHualongCredentialsStore.setState({
      status: "ready",
      sessionKey: "user:7",
      view: {
        credentials: [],
        defaults: { image: null, video: null, text: "old-text-key" },
      },
    });
    useModelsStore.setState({
      byKind: {
        text: {
          status: "ready",
          models: [model("old-text-model")],
          loadedAt: Date.now(),
        },
        agent: {
          status: "ready",
          models: [model("old-agent-model")],
          loadedAt: Date.now(),
        },
        video: {
          status: "ready",
          models: [model("video-model")],
          loadedAt: Date.now(),
        },
      },
    });
    const oldAgent = deferred<ModelInfo[]>();
    const newText = deferred<ModelInfo[]>();
    const newAgent = deferred<ModelInfo[]>();
    get.mockImplementation((async (_url: string, params: { kind: string }) => {
      if (params.kind === "agent") {
        if (get.mock.calls.length === 1) return oldAgent.promise;
        return newAgent.promise;
      }
      if (params.kind === "text") return newText.promise;
      throw new Error(`unexpected model kind ${params.kind}`);
    }) as never);

    const oldLoad = useModelsStore.getState().load("agent", true);
    const switching = useModelsStore.getState().replaceUsageCredential("text", "new-text-key");

    expect(get).toHaveBeenCalledWith("/models", {
      kind: "text",
      credential_id: "new-text-key",
    });
    expect(get).toHaveBeenCalledWith("/models", {
      kind: "agent",
      credential_id: "new-text-key",
    });
    expect(useModelsStore.getState().byKind.text).toEqual({
      status: "loading",
      models: [],
      loadedAt: 0,
    });
    expect(useModelsStore.getState().byKind.agent).toEqual({
      status: "loading",
      models: [],
      loadedAt: 0,
    });
    expect(useModelsStore.getState().byKind.video.models.map((item) => item.key)).toEqual([
      "video-model",
    ]);

    newText.resolve([model("new-text-model")]);
    newAgent.resolve([model("new-agent-model")]);
    expect(await switching).toBe(true);
    oldAgent.resolve([model("late-old-agent-model")]);
    await oldLoad;

    expect(useModelsStore.getState().byKind.text.models.map((item) => item.key)).toEqual([
      "new-text-model",
    ]);
    expect(useModelsStore.getState().byKind.agent.models.map((item) => item.key)).toEqual([
      "new-agent-model",
    ]);
    setToken("", 0);
  });

  test("选择器打开时按当前用途 Key 强制刷新并替换该用途缓存", async () => {
    useHualongCredentialsStore.setState({
      status: "ready",
      view: {
        credentials: [
          {
            id: "current-image",
            name: "当前图片",
            maskedKey: "sk-****mage",
            groupIds: ["25"],
            groupNames: ["生图"],
            usages: ["image"],
            defaultFor: ["image"],
          },
        ],
        defaults: { image: "current-image", video: null, text: null },
      },
    });
    useModelsStore.setState({
      byKind: {
        image: {
          status: "ready",
          models: [model("cached-model")],
          loadedAt: Date.now(),
        },
      },
    });
    const request = deferred<ModelInfo[]>();
    get.mockImplementationOnce(() => request.promise as never);

    const reloading = useModelsStore.getState().reloadKind("image");

    expect(get).toHaveBeenCalledWith("/models", {
      kind: "image",
      credential_id: "current-image",
    });
    expect(useModelsStore.getState().byKind.image).toEqual({
      status: "loading",
      models: [],
      loadedAt: 0,
    });

    request.resolve([model("server-model")]);
    expect(await reloading).toBe(true);
    expect(useModelsStore.getState().byKind.image.models.map((item) => item.key)).toEqual([
      "server-model",
    ]);
  });

  test("选择器打开时刷新失败清空该用途旧列表", async () => {
    useModelsStore.setState({
      byKind: {
        image: {
          status: "ready",
          models: [model("old-key-model")],
          loadedAt: Date.now(),
        },
      },
    });
    get.mockRejectedValueOnce(new Error("models unavailable"));

    expect(await useModelsStore.getState().reloadKind("image")).toBe(false);
    expect(useModelsStore.getState().byKind.image).toEqual({
      status: "error",
      models: [],
      loadedAt: 0,
    });
  });

  test("连续打开同一用途选择器时共用在途刷新请求", async () => {
    const request = deferred<ModelInfo[]>();
    get.mockImplementationOnce(() => request.promise as never);

    const first = useModelsStore.getState().reloadKind("image");
    const second = useModelsStore.getState().reloadKind("image");

    expect(get).toHaveBeenCalledTimes(1);
    request.resolve([model("shared-model")]);
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  test("显式清空模型单例后，在途旧用户请求也不能回填", async () => {
    setToken(userToken(9), 2_000_000_000);
    const pending = deferred<ModelInfo[]>();
    get.mockImplementationOnce(() => pending.promise as never);
    const oldLoad = useModelsStore.getState().load("image", true);

    useModelsStore.getState().clear();
    pending.resolve([model("old-user-model")]);
    await oldLoad;

    expect(useModelsStore.getState().byKind).toEqual({});
    setToken("", 0);
  });
});
