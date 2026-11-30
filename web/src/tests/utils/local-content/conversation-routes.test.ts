import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import type { TaskView } from "@/api/generation-task/type";
import service from "@/utils/requests/service";
import { LocalContentError } from "@/utils/local-content/errors";
import type { LocalContentHandler, LocalContentRequest } from "@/utils/local-content/routes-types";
import { createTaskHandler } from "@/utils/local-content/task-routes";
import { currentTestStore, resetTestStore, storeModuleMock, testAuth } from "./store-fixture";

mock.module("@/utils/local-content/store", storeModuleMock);
mock.module("@/utils/storage/user-id", () => ({
  getCurrentUserId: () => testAuth.currentUserId,
}));

const { createConversationHandler, handleConversationRequest } =
  await import("@/utils/local-content/conversation-routes");

const task = (id: string, status: TaskView["status"] = "running"): TaskView => ({
  id,
  canvas_id: null,
  node_id: `rec:${id}:0`,
  kind: "image",
  model_id: "image-1",
  status,
  progress: null,
  outputs: null,
  error_code: null,
  error_message: null,
  credits: 2,
  charged_credits: null,
  version: 1,
  deadline_at: null,
  created_at: "2026-11-30T00:00:00.000Z",
  submitted_at: null,
  finished_at: null,
});

const submitBody = {
  kind: "image",
  model_id: "image-1",
  prompt: "雨夜霓虹街头",
  input: { prompt: "雨夜霓虹街头", count: 2 },
  count: 2,
  title: "雨夜",
};

beforeEach(resetTestStore);

describe("首页创作对话与记录", () => {
  test("会话本地创建、重开、重命名并隔离账号", async () => {
    const created = await handleConversationRequest({
      method: "post",
      url: "/conversations",
      data: { title: "  新灵感  " },
    });
    const conversation = created?.data as Record<string, unknown>;
    expect(conversation).toMatchObject({
      title: "新灵感",
      record_count: 0,
      last_record_at: null,
      active: false,
    });
    const conversationId = String(conversation.id);

    await handleConversationRequest({
      method: "patch",
      url: `/conversations/${conversationId}`,
      data: { title: "改名后的灵感" },
    });
    const reopened = await handleConversationRequest({ method: "get", url: "/conversations" });
    expect(reopened?.data).toEqual([
      expect.objectContaining({ id: conversationId, title: "改名后的灵感" }),
    ]);

    testAuth.currentUserId = "user-b";
    expect(await handleConversationRequest({ method: "get", url: "/conversations" })).toEqual({
      data: [],
    });
    await expect(
      handleConversationRequest({
        method: "patch",
        url: `/conversations/${conversationId}`,
        data: { title: "越权改名" },
      }),
    ).rejects.toMatchObject({ status: 404, code: 62001 });

    testAuth.currentUserId = "user-a";
    const accountA = await handleConversationRequest({ method: "get", url: "/conversations" });
    expect(accountA?.data).toEqual([
      expect.objectContaining({ id: conversationId, title: "改名后的灵感" }),
    ]);
  });

  test("记录列表按本地 ID 从新到旧游标分页，并汇总会话状态", async () => {
    const store = currentTestStore();
    await store.put("conversations", "10", {
      id: "10",
      title: "分页测试",
      record_count: 0,
      last_record_at: null,
      active: false,
      created_at: "2026-11-30T00:00:00.000Z",
    });
    const records = [
      { id: "91", second: 1 },
      { id: "12", second: 2 },
      { id: "78", second: 3 },
      { id: "31", second: 4 },
      { id: "56", second: 5 },
    ];
    for (const record of records) {
      await store.put("conversation-records", record.id, {
        id: record.id,
        conversation_id: "10",
        kind: "image",
        model_id: "image-1",
        prompt: `prompt-${record.id}`,
        input: {},
        count: 1,
        tasks: [task(record.id, record.second === 5 ? "running" : "succeeded")],
        submit_errors: [],
        quote_credits: 2,
        created_at: `2026-11-30T00:00:0${record.second}.000Z`,
      });
    }

    const page1 = await handleConversationRequest({
      method: "get",
      url: "/conversations/10/records",
      params: { limit: 2 },
    });
    const first = page1?.data as {
      items: Array<{ id: string }>;
      next: string | null;
    };
    expect(first.items.map((item) => item.id)).toEqual(["56", "31"]);
    expect(first.next).toBe("31");

    const page2 = await handleConversationRequest({
      method: "get",
      url: "/conversations/10/records",
      params: { limit: 2, before: first.next },
    });
    const second = page2?.data as {
      items: Array<{ id: string }>;
      next: string | null;
    };
    expect(second.items.map((item) => item.id)).toEqual(["78", "12"]);
    expect(second.next).toBe("12");

    const conversations = await handleConversationRequest({
      method: "get",
      url: "/conversations",
    });
    expect((conversations!.data as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: "10",
      record_count: 5,
      last_record_at: "2026-11-30T00:00:05.000Z",
      active: true,
    });
  });

  test("GET records 从 tasks 集合合并当前任务状态，不保留最初 running", async () => {
    const store = currentTestStore();
    await store.put("conversations", "30", {
      id: "30",
      title: "任务回填",
      record_count: 0,
      last_record_at: null,
      active: false,
      created_at: "2026-11-30T00:00:00.000Z",
    });
    await store.put("conversation-records", "31", {
      id: "31",
      conversation_id: "30",
      kind: "image",
      model_id: "image-1",
      prompt: "任务回填",
      input: {},
      count: 1,
      tasks: [task("task-live", "running")],
      submit_errors: [],
      quote_credits: 2,
      created_at: "2026-11-30T00:00:01.000Z",
      __local_submission_state: "submitted",
    });
    await store.put("tasks", "task-live", {
      ...task("task-live", "succeeded"),
      progress: 100,
      outputs: [{ asset_id: "501", url: "local-asset:501", media_type: "image" }],
      input: { prompt: "不应返回" },
    });

    const records = await handleConversationRequest({
      method: "get",
      url: "/conversations/30/records",
    });
    const current = (records!.data as { items: Array<{ tasks: Array<TaskView> }> }).items[0];
    expect(current.tasks[0]).toMatchObject({
      id: "task-live",
      status: "succeeded",
      progress: 100,
      outputs: [{ asset_id: "501", url: "local-asset:501", media_type: "image" }],
    });
    expect(current.tasks[0]).not.toHaveProperty("input");

    const conversations = await handleConversationRequest({
      method: "get",
      url: "/conversations",
    });
    expect((conversations!.data as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: "30",
      active: false,
    });
  });

  test("GET records 按 node_id 恢复 pending skeleton，缺失格等待重试且不自动提交", async () => {
    const store = currentTestStore();
    await store.put("conversation-records", "41", {
      id: "41",
      conversation_id: "40",
      kind: "image",
      model_id: "image-1",
      prompt: "服务已成功但记录未写完",
      input: { prompt: "服务已成功但记录未写完", count: 2 },
      count: 2,
      tasks: [null, null],
      submit_errors: [],
      quote_credits: 0,
      created_at: "2026-11-30T00:00:01.000Z",
      __local_idempotency_key: "paid-before-crash",
      __local_submission_state: "pending",
      __local_conversation_title: "恢复测试",
    });
    let remoteTaskCalls = 0;
    const taskHandler: LocalContentHandler = async () => {
      remoteTaskCalls += 1;
      throw new Error("GET 恢复不能调用任务入口");
    };

    const pendingPage = await handleConversationRequest(
      { method: "get", url: "/conversations/40/records" },
      { taskHandler },
    );
    const pendingRecord = (
      pendingPage!.data as {
        items: Array<{
          tasks: Array<TaskView | null>;
          submit_errors: Array<{ index: number; code: number; message: string }>;
        }>;
      }
    ).items[0];
    expect(pendingRecord.tasks).toEqual([null, null]);
    expect(pendingRecord.submit_errors).toEqual([
      expect.objectContaining({ index: 0, code: 59007 }),
      expect.objectContaining({ index: 1, code: 59007 }),
    ]);
    expect(remoteTaskCalls).toBe(0);

    await store.put("tasks", "accepted-1", {
      ...task("accepted-1", "queued"),
      node_id: "rec:41:1",
    });
    const partialPage = await handleConversationRequest(
      { method: "get", url: "/conversations/40/records" },
      { taskHandler },
    );
    const partialRecord = (
      partialPage!.data as {
        items: Array<{
          tasks: Array<TaskView | null>;
          submit_errors: Array<{ index: number; code: number }>;
        }>;
      }
    ).items[0];
    expect(partialRecord.tasks[1]).toMatchObject({ id: "accepted-1", status: "queued" });
    expect(partialRecord.tasks[0]).toBeNull();
    expect(partialRecord.submit_errors).toEqual([
      expect.objectContaining({ index: 0, code: 59007 }),
    ]);

    await store.put("tasks", "accepted-0", {
      ...task("accepted-0", "running"),
      node_id: "rec:41:0",
    });
    const recoveredPage = await handleConversationRequest(
      { method: "get", url: "/conversations/40/records" },
      { taskHandler },
    );
    const recoveredRecord = (
      recoveredPage!.data as {
        items: Array<{
          tasks: Array<TaskView>;
          submit_errors: unknown[];
        }>;
      }
    ).items[0];
    expect(recoveredRecord.tasks.map((item) => item.id)).toEqual(["accepted-0", "accepted-1"]);
    expect(recoveredRecord.submit_errors).toEqual([]);
    expect(remoteTaskCalls).toBe(0);

    const stored = await store.get<{ __local_submission_state?: string }>(
      "conversation-records",
      "41",
    );
    expect(stored?.__local_submission_state).toBe("submitted");
    const conversations = await handleConversationRequest({
      method: "get",
      url: "/conversations",
    });
    expect((conversations!.data as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: "40",
      title: "恢复测试",
      record_count: 1,
      active: true,
    });
  });

  test("删除记录同步减少记录数，删除会话清理其记录", async () => {
    const store = currentTestStore();
    await store.put("conversations", "20", {
      id: "20",
      title: "删除测试",
      record_count: 0,
      last_record_at: null,
      active: false,
      created_at: "2026-11-30T00:00:00.000Z",
    });
    await store.put("conversation-records", "21", {
      id: "21",
      conversation_id: "20",
      kind: "image",
      model_id: "image-1",
      prompt: "delete me",
      input: {},
      count: 1,
      tasks: [task("71", "running")],
      submit_errors: [],
      quote_credits: 0,
      created_at: "2026-11-30T00:00:01.000Z",
    });

    let cancelled: LocalContentRequest | undefined;
    await handleConversationRequest(
      {
        method: "delete",
        url: "/conversations/20/records/21?cancel_active=true",
      },
      {
        taskHandler: async (request) => {
          cancelled = request;
          return { data: null };
        },
      },
    );
    expect(cancelled).toMatchObject({
      method: "post",
      url: "/generation-tasks/71/cancel",
    });
    const records = await handleConversationRequest({
      method: "get",
      url: "/conversations/20/records",
    });
    expect((records!.data as { items: unknown[] }).items).toEqual([]);

    await handleConversationRequest({ method: "delete", url: "/conversations/20" });
    expect(await store.get("conversation-records", "21")).toBeUndefined();
    expect(await store.get("conversations", "20")).toBeUndefined();
  });

  test("生成提交只调用 task handler 并保存原始任务快照，不调用旧远程接口", async () => {
    const post = spyOn(service, "post");
    const patch = spyOn(service, "patch");
    const remove = spyOn(service, "delete");
    let callbackCalls = 0;
    let delegated: LocalContentRequest | undefined;
    const taskHandler: LocalContentHandler = async (taskRequest) => {
      callbackCalls += 1;
      delegated = taskRequest;
      const data = taskRequest.data as {
        node_ids: string[];
      };
      return {
        data: {
          items: [
            { node_id: data.node_ids[0], task: task("task-1") },
            {
              node_id: data.node_ids[1],
              error: { status: 402, code: 40001, message: "积分不足" },
            },
          ],
        },
      };
    };
    const options = {
      taskHandler,
    };
    const request = {
      method: "post" as const,
      url: "/conversations/new/records",
      data: submitBody,
      idempotencyKey: "same-submit",
    };

    const handler = createConversationHandler(options);
    const result = await handler(request);
    const replay = await handler(request);

    expect(callbackCalls).toBe(1);
    expect(delegated).toMatchObject({
      url: "/generation-tasks",
      method: "post",
      idempotencyKey: "same-submit",
      data: {
        kind: "image",
        model_id: "image-1",
        input: submitBody.input,
      },
    });
    expect((delegated!.data as { node_ids: string[] }).node_ids).toHaveLength(2);
    expect((delegated!.data as { node_ids: string[] }).node_ids).toEqual([
      expect.stringMatching(/^rec:\d+:0$/),
      expect.stringMatching(/^rec:\d+:1$/),
    ]);
    expect(delegated!.data).not.toHaveProperty("canvas_id");
    expect(post).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(result?.data).toMatchObject({
      record: {
        kind: "image",
        model_id: "image-1",
        count: 2,
        quote_credits: 2,
        tasks: [expect.objectContaining({ status: "running" }), null],
        submit_errors: [{ index: 1, status: 402, code: 40001, message: "积分不足" }],
      },
    });
    expect(replay?.data).toEqual(result?.data);

    post.mockRestore();
    patch.mockRestore();
    remove.mockRestore();
  });

  test("记录 POST 经真实 task handler 映射到 lane3 runtime 接口", async () => {
    const runtimeRequests: LocalContentRequest[] = [];
    const taskHandler = createTaskHandler({
      getStore: () => currentTestStore() as never,
      nextId: () => "900",
      request: async <T>(request: LocalContentRequest): Promise<T> => {
        runtimeRequests.push(request);
        const body = request.data as {
          idempotency_key: string;
        };
        return {
          id: `runtime-${runtimeRequests.length}`,
          status: "queued",
          idempotency_key: body.idempotency_key,
        } as T;
      },
    });
    const handler = createConversationHandler({ taskHandler });

    const result = await handler({
      method: "post",
      url: "/conversations/new/records",
      data: submitBody,
      idempotencyKey: "runtime-integration",
    });

    expect(runtimeRequests).toHaveLength(2);
    expect(runtimeRequests[0]).toMatchObject({
      url: "/local-runtime/tasks",
      method: "post",
      data: {
        model_key: "image-1",
        input: submitBody.input,
        idempotency_key: "runtime-integration:0",
      },
    });
    expect(result?.data).toMatchObject({
      record: {
        tasks: [
          expect.objectContaining({
            status: "queued",
            node_id: expect.stringMatching(/^rec:\d+:0$/),
          }),
          expect.objectContaining({
            status: "queued",
            node_id: expect.stringMatching(/^rec:\d+:1$/),
          }),
        ],
      },
    });
  });

  test("任务成功后最终记录写入失败，同 key 重试沿用原 recordId 和 nodeIds", async () => {
    const store = currentTestStore();
    const nodeIdSets: string[][] = [];
    const taskHandler: LocalContentHandler = async (request) => {
      const body = request.data as {
        node_ids: string[];
      };
      nodeIdSets.push(body.node_ids);
      return {
        data: {
          items: body.node_ids.map((nodeId) => ({
            node_id: nodeId,
            task: {
              ...task(`runtime-${nodeIdSets.length}`, "queued"),
              node_id: nodeId,
            },
          })),
        },
      };
    };
    const originalPut = store.put.bind(store);
    let failedOnce = false;
    const put = spyOn(store, "put").mockImplementation(
      async (collection: string, id: string, value: unknown) => {
        const record = value as {
          __local_submission_state?: string;
        };
        if (
          !failedOnce &&
          collection === "conversation-records" &&
          record.__local_submission_state === "submitted"
        ) {
          failedOnce = true;
          throw new Error("模拟最终记录写入失败");
        }
        await originalPut(collection, id, value);
      },
    );
    const handler = createConversationHandler({ taskHandler });
    const request = {
      method: "post" as const,
      url: "/conversations/new/records",
      data: submitBody,
      idempotencyKey: "durable-submit",
    };

    await expect(handler(request)).rejects.toThrow("模拟最终记录写入失败");
    const pending = (await store.list("conversation-records")) as Array<{
      value: { __local_submission_state?: string };
    }>;
    expect(pending[0].value.__local_submission_state).toBe("pending");

    const retried = await handler(request);
    expect(nodeIdSets).toHaveLength(2);
    expect(nodeIdSets[1]).toEqual(nodeIdSets[0]);
    expect(nodeIdSets[0]).toEqual([
      expect.stringMatching(/^rec:\d+:0$/),
      expect.stringMatching(/^rec:\d+:1$/),
    ]);
    expect((retried!.data as { record: { tasks: TaskView[] } }).record.tasks).toHaveLength(2);
    expect((await store.list("conversation-records")) as unknown[]).toHaveLength(1);
    put.mockRestore();
  });

  test("生成任务回调未接线时明确报错，绝不静默回退远程", async () => {
    await expect(
      handleConversationRequest({
        method: "post",
        url: "/conversations/new/records",
        data: submitBody,
        idempotencyKey: "without-task-handler",
      }),
    ).rejects.toBeInstanceOf(LocalContentError);

    const conversations = await handleConversationRequest({
      method: "get",
      url: "/conversations",
    });
    expect(conversations?.data).toEqual([]);
  });

  test("未认领的路径原样交给下一个处理器", async () => {
    expect(
      await handleConversationRequest({ method: "get", url: "/conversations/10/export" }),
    ).toBeUndefined();
  });
});
