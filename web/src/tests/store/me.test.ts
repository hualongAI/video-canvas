import { describe, expect, test } from "bun:test";

import type { MeDto } from "@/api/me/type";
import { createMeStore } from "@/store/me";

const ME: MeDto = {
  id: "42",
  username: "lin",
  nickname: "",
  email: "a@b.com",
  role: "user",
  avatarUrl: null,
  createdAt: "2025-03-12T00:00:00Z",
  emailVerifiedAt: null,
  hualongBound: false,
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((onResolve) => {
    resolve = onResolve;
  });
  return { promise, resolve };
};

describe("当前用户 store", () => {
  test("fetchMe 成功后写入 me，状态为 ready", async () => {
    const store = createMeStore({ getMe: async () => ME });
    expect(store.getState().status).toBe("idle");
    expect(await store.getState().fetchMe()).toBe(true);
    expect(store.getState().me).toEqual(ME);
    expect(store.getState().status).toBe("ready");
  });

  test("同一时刻多处触发只发一次请求", async () => {
    let calls = 0;
    const store = createMeStore({
      getMe: async () => {
        calls += 1;
        return ME;
      },
    });
    await Promise.all([store.getState().fetchMe(), store.getState().fetchMe()]);
    expect(calls).toBe(1);
  });

  test("失败时保留旧值并标记 error", async () => {
    let fail = false;
    const store = createMeStore({
      getMe: async () => {
        if (fail) throw new Error("boom");
        return ME;
      },
    });
    expect(await store.getState().fetchMe()).toBe(true);
    fail = true;
    expect(await store.getState().fetchMe()).toBe(false);
    expect(store.getState().me).toEqual(ME);
    expect(store.getState().status).toBe("error");
  });

  test("setMe 用接口返回的新资料替换（改昵称、换头像后全站同步）", () => {
    const store = createMeStore({ getMe: async () => ME });
    store.getState().setMe({ ...ME, nickname: "林间" });
    expect(store.getState().me?.nickname).toBe("林间");
    expect(store.getState().status).toBe("ready");
  });

  test("force 开启新代际，旧账号请求晚返回不能覆盖或清理新请求", async () => {
    const oldRequest = deferred<MeDto>();
    const newRequest = deferred<MeDto>();
    let calls = 0;
    const store = createMeStore({
      getMe: async () => {
        calls += 1;
        return calls === 1 ? oldRequest.promise : newRequest.promise;
      },
    });

    const oldLoad = store.getState().fetchMe();
    const freshLoad = store.getState().fetchMe(true);
    expect(calls).toBe(2);

    const joinedFreshLoad = store.getState().fetchMe();
    expect(calls).toBe(2);

    oldRequest.resolve({ ...ME, id: "1", username: "旧账号" });
    expect(await oldLoad).toBe(false);
    expect(store.getState().me).toBeNull();

    newRequest.resolve({ ...ME, id: "2", username: "新账号" });
    await Promise.all([freshLoad, joinedFreshLoad]);
    expect(store.getState().me?.username).toBe("新账号");
    expect(store.getState().status).toBe("ready");
  });
});
