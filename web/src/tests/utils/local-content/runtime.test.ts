import { afterEach, describe, expect, spyOn, test } from "bun:test";

import service from "@/utils/requests/service";
import {
  credentialUsageForRuntimeTask,
  resolveRuntimeCredentialRef,
  submitLocalRuntimeTask,
} from "@/utils/local-content/runtime";
import { useHualongCredentialsStore } from "@/store/credentials";
import { MemoryLocalContentStore } from "./memory-store";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  useHualongCredentialsStore.setState({ view: null, status: "idle", sessionKey: null });
});

describe("本地计算入口分流", () => {
  test("图片视频文字子任务选择独立用途，取消动作不要求模型 Key", () => {
    expect(
      credentialUsageForRuntimeTask({
        action: "agent.generate",
        idempotency_key: "image",
        payload: { media: { kind: "image" } },
      }),
    ).toBe("image");
    expect(
      credentialUsageForRuntimeTask({
        action: "agent.generate",
        idempotency_key: "video",
        payload: { media: { kind: "video" } },
      }),
    ).toBe("video");
    expect(
      credentialUsageForRuntimeTask({
        action: "storyboard.split",
        idempotency_key: "text",
        payload: { model_key: "agent-1" },
      }),
    ).toBe("text");
    expect(
      credentialUsageForRuntimeTask({
        action: "drama.cancel",
        idempotency_key: "cancel",
        payload: {},
      }),
    ).toBeNull();
  });

  test("Agent 和结构化文字动作走统一 Agent 反向代理", async () => {
    const post = spyOn(service, "post").mockResolvedValue({ status: "succeeded" });
    spies.push(post);
    await submitLocalRuntimeTask({
      action: "agent.chat",
      idempotency_key: "run-1",
      payload: { model_key: "agent-1", message: "你好" },
    });
    expect(post).toHaveBeenCalledWith(
      "/local-runtime/agent/execute",
      expect.objectContaining({
        action: "agent.chat",
        idempotency_key: "run-1",
        model_key: "agent-1",
      }),
      expect.objectContaining({
        headers: { "Idempotency-Key": "run-1" },
        timeout: 6 * 60 * 1000,
      }),
    );
  });

  test("同一文字运行重试冻结 credential_ref，不受默认 Key 后续变化影响", async () => {
    useHualongCredentialsStore.setState({
      status: "ready",
      view: {
        credentials: [
          {
            id: "text-a",
            name: "文字 A",
            maskedKey: "sk-****text",
            groupIds: ["34"],
            groupNames: ["文字"],
            usages: ["text"],
            defaultFor: ["text"],
          },
          {
            id: "text-b",
            name: "文字 B",
            maskedKey: "sk-****text",
            groupIds: ["34"],
            groupNames: ["文字"],
            usages: ["text"],
            defaultFor: [],
          },
        ],
        defaults: { image: null, video: null, text: "text-a" },
      },
    });
    const post = spyOn(service, "post").mockResolvedValue({ status: "succeeded" });
    spies.push(post);
    const request = {
      action: "agent.chat",
      idempotency_key: "agent-run-frozen-text",
      payload: { model_key: "agent-1", message: "你好" },
    };

    await submitLocalRuntimeTask(request);
    useHualongCredentialsStore.setState((state) => ({
      view: state.view
        ? {
            ...state.view,
            defaults: { ...state.view.defaults, text: "text-b" },
          }
        : null,
    }));
    await submitLocalRuntimeTask(request);

    expect(post).toHaveBeenCalledTimes(2);
    for (const call of post.mock.calls) {
      expect(call[1]).toMatchObject({ credential_ref: "text-a" });
    }
  });

  test("已冻结引用即使从当前凭据视图删除也可复用，新任务不得回退默认值", async () => {
    useHualongCredentialsStore.setState({
      status: "ready",
      view: {
        credentials: [
          {
            id: "deleted-owner",
            name: "旧文字",
            maskedKey: "sk-****text",
            groupIds: ["34"],
            groupNames: ["文字"],
            usages: ["text"],
            defaultFor: ["text"],
          },
          {
            id: "new-default",
            name: "新文字",
            maskedKey: "sk-****text",
            groupIds: ["34"],
            groupNames: ["文字"],
            usages: ["text"],
            defaultFor: [],
          },
        ],
        defaults: { image: null, video: null, text: "deleted-owner" },
      },
    });
    const store = new MemoryLocalContentStore();
    const retry = {
      action: "agent.chat",
      idempotency_key: "deleted-credential-retry",
      payload: { model_key: "agent-1" },
    };
    expect(await resolveRuntimeCredentialRef(retry, "7", store)).toBe("deleted-owner");

    useHualongCredentialsStore.setState((state) => ({
      view: state.view
        ? {
            credentials: state.view.credentials.filter((item) => item.id !== "deleted-owner"),
            defaults: { ...state.view.defaults, text: "new-default" },
          }
        : null,
    }));
    expect(
      await resolveRuntimeCredentialRef({ ...retry, credential_ref: "deleted-owner" }, "7", store),
    ).toBe("deleted-owner");

    await expect(
      resolveRuntimeCredentialRef(
        { ...retry, idempotency_key: "new-task", credential_ref: "deleted-owner" },
        "7",
        store,
      ),
    ).rejects.toMatchObject({ status: 409, code: 59008 });
    expect(
      await resolveRuntimeCredentialRef({ ...retry, idempotency_key: "new-default" }, "7", store),
    ).toBe("new-default");
  });
});
