import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { ModelInfo } from "@/api/model/type";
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
});
