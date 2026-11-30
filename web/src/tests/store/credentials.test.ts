import { afterEach, describe, expect, test } from "bun:test";

import type { getHualongCredentials, setHualongDefaultCredential } from "@/api/credentials";
import type { HualongCredentialsView } from "@/api/credentials/type";
import { createHualongCredentialsStore, useHualongCredentialsStore } from "@/store/credentials";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, reject, resolve };
};

const view = (imageCredentialId: string, maskedKey: string): HualongCredentialsView => ({
  credentials: [
    {
      id: imageCredentialId,
      name: "图片 Key",
      maskedKey,
      groupIds: ["25"],
      groupNames: ["图片分组"],
      usages: ["image"],
      defaultFor: ["image"],
    },
  ],
  defaults: {
    image: imageCredentialId,
    video: null,
    text: null,
  },
});

describe("华龙凭据 store", () => {
  afterEach(() => {
    useHualongCredentialsStore.setState({
      view: null,
      status: "idle",
      sessionKey: null,
    });
  });

  test("强制刷新时旧用户响应晚到不能覆盖新响应", async () => {
    const oldRequest = deferred<HualongCredentialsView>();
    const newRequest = deferred<HualongCredentialsView>();
    let calls = 0;
    const store = createHualongCredentialsStore({
      getCredentials: (() =>
        ++calls === 1 ? oldRequest.promise : newRequest.promise) as typeof getHualongCredentials,
    });

    const oldLoad = store.getState().fetch(true);
    const newLoad = store.getState().fetch(true);
    oldRequest.resolve(view("old", "sk-old••••0001"));
    expect(await oldLoad).toBe(false);

    newRequest.resolve(view("new", "sk-new••••0002"));
    expect(await newLoad).toBe(true);
    expect(store.getState().view?.defaults.image).toBe("new");
    expect(store.getState().view?.credentials[0].maskedKey).toBe("sk-new••••0002");
  });

  test("较早的默认 Key 修改响应不能覆盖后续修改", async () => {
    const first = deferred<HualongCredentialsView>();
    const second = deferred<HualongCredentialsView>();
    let calls = 0;
    const store = createHualongCredentialsStore({
      getCredentials: (async () => view("initial", "sk-init••••0000")) as never,
      setDefaultCredential: (() =>
        ++calls === 1 ? first.promise : second.promise) as typeof setHualongDefaultCredential,
    });
    await store.getState().fetch(true);

    const firstUpdate = store.getState().setDefault("image", "first");
    const secondUpdate = store.getState().setDefault("image", "second");
    first.resolve(view("first", "sk-first••••1111"));
    expect(await firstUpdate).toBe(false);

    second.resolve(view("second", "sk-second••••2222"));
    expect(await secondUpdate).toBe(true);
    expect(store.getState().view?.defaults.image).toBe("second");
  });

  test("修改默认 Key 期间触发的刷新必须成为新代际", async () => {
    const mutation = deferred<HualongCredentialsView>();
    const refresh = deferred<HualongCredentialsView>();
    let fetchCalls = 0;
    const store = createHualongCredentialsStore({
      getCredentials: (() =>
        ++fetchCalls === 1
          ? Promise.resolve(view("initial", "sk-init••••0000"))
          : refresh.promise) as typeof getHualongCredentials,
      setDefaultCredential: (() => mutation.promise) as typeof setHualongDefaultCredential,
    });
    await store.getState().fetch();

    const update = store.getState().setDefault("image", "mutation");
    const reload = store.getState().fetch();
    mutation.resolve(view("mutation", "sk-mutation••••1111"));
    expect(await update).toBe(false);

    refresh.resolve(view("refresh", "sk-refresh••••2222"));
    expect(await reload).toBe(true);
    expect(store.getState().view?.defaults.image).toBe("refresh");
  });

  test("凭据接口失败时保留上一次成功视图并标记错误", async () => {
    const failed = createHualongCredentialsStore({
      getCredentials: (async () => {
        throw new Error("offline");
      }) as never,
    });
    failed.setState({
      view: view("kept", "sk-kept••••9999"),
      status: "ready",
      sessionKey: "anonymous",
    });

    expect(await failed.getState().fetch(true)).toBe(false);
    expect(failed.getState().status).toBe("error");
    expect(failed.getState().view?.defaults.image).toBe("kept");
  });

  test("退出登录时可显式清空凭据单例", () => {
    const store = createHualongCredentialsStore();
    store.setState({
      view: view("old-user", "sk-old••••1234"),
      status: "ready",
      sessionKey: "user:1",
    });

    store.getState().clear();

    expect(store.getState().view).toBeNull();
    expect(store.getState().status).toBe("idle");
    expect(store.getState().sessionKey).toBeNull();
  });
});
