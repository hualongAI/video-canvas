import { afterEach, describe, expect, mock, test } from "bun:test";

import { useHualongCredentialsStore } from "@/store/credentials";

const submissions: Array<Record<string, unknown>> = [];

mock.module("@/utils/local-content/task-routes", () => ({
  handleTaskRequest: async (request: { data?: unknown }) => {
    submissions.push(request.data as Record<string, unknown>);
    return { data: { items: [{ node_id: "node", task: { id: 1 } }] } };
  },
}));

const { submitLocalRuntimeTask } = await import("@/utils/local-content/runtime");

afterEach(() => {
  submissions.length = 0;
  useHualongCredentialsStore.setState({ view: null, status: "idle", sessionKey: null });
});

describe("本地媒体子任务凭据分流", () => {
  test("Agent 图片和视频工具分别使用对应 Key，并交给本地任务适配器", async () => {
    useHualongCredentialsStore.setState({
      status: "ready",
      view: {
        credentials: [
          {
            id: "image-key",
            name: "图片",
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
        defaults: { image: "image-key", video: "video-key", text: null },
      },
    });

    await submitLocalRuntimeTask({
      action: "agent.generate",
      idempotency_key: "image-run",
      payload: {
        canvas_id: "canvas",
        node_id: "image-node",
        media: { kind: "image", model_key: "image-model", input: { prompt: "图片" } },
      },
    });
    await submitLocalRuntimeTask({
      action: "agent.generate",
      idempotency_key: "video-run",
      payload: {
        canvas_id: "canvas",
        node_id: "video-node",
        media: { kind: "video", model_key: "video-model", input: { prompt: "视频" } },
      },
    });

    expect(submissions.map((body) => body.credential_id)).toEqual(["image-key", "video-key"]);
  });
});
