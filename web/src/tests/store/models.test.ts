import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { ModelInfo } from "@/api/model/type";
import { useHualongCredentialsStore } from "@/store/credentials";
import { useModelsStore } from "@/store/models";
import service from "@/utils/requests/service";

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

describe("模型清单缓存", () => {
  let get: ReturnType<typeof spyOn>;

  beforeEach(() => {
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
        credentials: [],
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
});
