import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { useHualongCredentialsStore } from "@/store/credentials";
import { useModelsStore } from "@/store/models";
import { ApiError } from "@/utils/requests/request";
import service from "@/utils/requests/service";
import { useBillingStore } from "@/store/billing";
import { currentSessionScope } from "@/utils/storage/user-id";

let get: ReturnType<typeof spyOn>;

beforeEach(() => {
  useModelsStore.getState().clear();
  useBillingStore.setState({ configStatus: "ready", hualongBillingEnabled: true });
  useHualongCredentialsStore.setState({
    status: "ready",
    sessionKey: currentSessionScope(),
    view: { credentials: [], defaults: { image: "new-image", video: "deleted-video", text: null } },
  });
  get = spyOn(service, "get").mockRejectedValue(new ApiError("华龙密钥已失效", 53011, 401));
});

afterEach(() => {
  get.mockRestore();
  useModelsStore.getState().clear();
  useHualongCredentialsStore.getState().clear();
  useBillingStore.setState({ hualongBillingEnabled: false });
});

describe("失效凭据校验与后台模型加载", () => {
  test("用户主动重试取代在途静默加载，旧失败不能覆盖新成功", async () => {
    let reject!: (error: Error) => void;
    get.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }) as never,
    );
    get.mockResolvedValue([] as never);
    const background = useModelsStore.getState().load("video");
    const retry = useModelsStore.getState().reloadKind("video");
    expect(get).toHaveBeenCalledTimes(2);
    expect(await retry).toBe(true);
    reject(new ApiError("旧请求Key失效", 53011, 401));
    await background;
    expect(useModelsStore.getState().byKind.video.status).toBe("ready");
    expect(useModelsStore.getState().invalidCredentials["deleted-video"]).toBeUndefined();
  });

  test("用户强制校验不复用后台静默校验，旧结果不污染新缓存", async () => {
    let reject!: (error: Error) => void;
    get.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }) as never,
    );
    get.mockResolvedValue([] as never);
    const background = useModelsStore.getState().checkCredentialValidity("video", "deleted-video");
    const retry = useModelsStore
      .getState()
      .checkCredentialValidity("video", "deleted-video", { silent: false, force: true });
    expect(get).toHaveBeenCalledTimes(2);
    expect(await retry).toBe(true);
    reject(new ApiError("旧校验Key失效", 53011, 401));
    expect(await background).toBe(false);
    expect(await useModelsStore.getState().checkCredentialValidity("video", "deleted-video")).toBe(
      true,
    );
    expect(get).toHaveBeenCalledTimes(2);
    expect(useModelsStore.getState().invalidCredentials["deleted-video"]).toBeUndefined();
  });

  test("后台加载失败不全局弹窗，重复被动加载不重试同一个失效 Key", async () => {
    await useModelsStore.getState().load("video");
    await useModelsStore.getState().load("video");
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(
      "/models",
      { kind: "video", credential_id: "deleted-video" },
      { silent: true },
    );
    expect(useModelsStore.getState().invalidCredentials["deleted-video"]).toBe(true);
    expect(useModelsStore.getState().byKind.video.status).toBe("error");
  });

  test("已知失效 Key 不因重开模型菜单重复请求，显式校验仍可恢复", async () => {
    await useModelsStore.getState().load("video");
    expect(useModelsStore.getState().invalidCredentials["deleted-video"]).toBe(true);
    expect(await useModelsStore.getState().reloadKind("video")).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);

    get.mockResolvedValue([] as never);
    expect(
      await useModelsStore
        .getState()
        .checkCredentialValidity("video", "deleted-video", { force: true }),
    ).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
    expect(useModelsStore.getState().invalidCredentials["deleted-video"]).toBeUndefined();
  });

  test("静默预加载未配置用途时不请求后端，也不影响其他用途", async () => {
    expect(await useModelsStore.getState().preloadUsage("text")).toBe(true);
    expect(get).not.toHaveBeenCalled();
    expect(useModelsStore.getState().byKind.text.models).toEqual([]);
  });

  test("冷启动 Key 列表尚未加载时不请求模型，确认无默认 Key 后清空成空列表", async () => {
    useHualongCredentialsStore.setState({ status: "loading", view: null, sessionKey: null });
    await useModelsStore.getState().load("video");
    expect(get).not.toHaveBeenCalled();

    useHualongCredentialsStore.setState({
      status: "ready",
      sessionKey: currentSessionScope(),
      view: { credentials: [], defaults: { image: null, video: null, text: null } },
    });
    expect(await useModelsStore.getState().reloadKind("video")).toBe(true);
    expect(get).not.toHaveBeenCalled();
    expect(useModelsStore.getState().byKind.video).toMatchObject({
      status: "ready",
      models: [],
    });
  });

  test("只读校验缓存失效结果，显式强制校验可以重试", async () => {
    expect(await useModelsStore.getState().checkCredentialValidity("video", "deleted-video")).toBe(
      false,
    );
    expect(await useModelsStore.getState().checkCredentialValidity("video", "deleted-video")).toBe(
      false,
    );
    expect(get).toHaveBeenCalledTimes(1);
    expect(useModelsStore.getState().invalidCredentials["deleted-video"]).toBe(true);
    await useModelsStore
      .getState()
      .checkCredentialValidity("video", "deleted-video", { force: true });
    expect(get).toHaveBeenCalledTimes(2);
  });

  test("上游临时不可用不能被标成 Key 已失效", async () => {
    get.mockRejectedValue(new ApiError("上游不可用", 53002, 503));
    expect(await useModelsStore.getState().checkCredentialValidity("video", "deleted-video")).toBe(
      false,
    );
    expect(useModelsStore.getState().invalidCredentials["deleted-video"]).toBeUndefined();
  });

  test("清理会话后，旧校验结果不能污染新会话", async () => {
    let reject!: (error: Error) => void;
    get.mockImplementation(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }) as never,
    );
    const checking = useModelsStore.getState().checkCredentialValidity("video", "deleted-video");
    useModelsStore.getState().clear();
    reject(new ApiError("华龙密钥已失效", 53011, 401));
    expect(await checking).toBe(false);
    expect(useModelsStore.getState().invalidCredentials).toEqual({});
  });
});
