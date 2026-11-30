import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { AgentEventDto } from "@/api/agent/type";
import type { TaskView } from "@/api/generation-task/type";
import { useHualongCredentialsStore } from "@/store/credentials";
import { saveAgentRunCheckpoint } from "@/utils/local-content/agent-run-checkpoint";
import { createAgentRequestHandler } from "@/utils/local-content/agent-routes";
import { LocalContentError } from "@/utils/local-content/errors";
import type { LocalContentStore } from "@/utils/local-content/store";

type MemoryStore = LocalContentStore & {
  values: Map<string, unknown>;
};

const memoryStore = (): MemoryStore => {
  const values = new Map<string, unknown>();
  const keyOf = (collection: string, id: string) => `${collection}:${id}`;
  const locks = new Map<string, Promise<void>>();
  return {
    values,
    get: async <T>(collection: string, id: string) =>
      structuredClone(values.get(keyOf(collection, id)) as T | undefined),
    put: async <T>(collection: string, id: string, value: T) => {
      values.set(keyOf(collection, id), structuredClone(value));
    },
    remove: async (collection, id) => {
      values.delete(keyOf(collection, id));
    },
    list: async <T>(collection: string) =>
      [...values.entries()]
        .filter(([key]) => key.startsWith(`${collection}:`))
        .map(([key, value]) => ({
          id: key.slice(collection.length + 1),
          value: structuredClone(value as T),
        })),
    update: async <T>(
      collection: string,
      id: string,
      change: (current: T | undefined) => T | undefined,
    ) => {
      const key = keyOf(collection, id);
      const previous = locks.get(key) ?? Promise.resolve();
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      locks.set(
        key,
        previous.then(() => gate),
      );
      await previous;
      const next = change(structuredClone(values.get(key) as T | undefined));
      if (next === undefined) values.delete(key);
      else values.set(key, structuredClone(next));
      release();
      return structuredClone(next);
    },
    putFile: async (id, blob, metadata) => ({
      id,
      fileName: metadata?.fileName ?? id,
      mimeType: metadata?.mimeType ?? blob.type,
      byteSize: blob.size,
      createdAt: "2026-11-30T00:00:00.000Z",
    }),
    readFile: async () => undefined,
    deleteFile: async () => undefined,
    fileUrl: async (id) => `blob:${id}`,
  };
};

let nextId = 1;

beforeEach(() => {
  useHualongCredentialsStore.setState({
    status: "ready",
    view: {
      credentials: [
        {
          id: "text-A",
          name: "文字 A",
          maskedKey: "sk-****text",
          groupIds: ["34"],
          groupNames: ["文字"],
          usages: ["text"],
          defaultFor: [],
        },
        {
          id: "text-B",
          name: "文字 B",
          maskedKey: "sk-****text",
          groupIds: ["34"],
          groupNames: ["文字"],
          usages: ["text"],
          defaultFor: ["text"],
        },
      ],
      defaults: { image: null, video: null, text: "text-B" },
    },
    sessionKey: null,
  });
});

afterEach(() => {
  useHualongCredentialsStore.setState({ view: null, status: "idle", sessionKey: null });
});

const handlerWith = (
  store: MemoryStore,
  runtime: (request: unknown) => Promise<unknown>,
  executeTool: Parameters<typeof createAgentRequestHandler>[0]["executeTool"],
  approve: Parameters<typeof createAgentRequestHandler>[0]["executeApprovedGeneration"],
) =>
  createAgentRequestHandler({
    getStore: () => store,
    newId: () => String(nextId++),
    now: () => `2026-11-30T00:00:0${nextId++ % 10}.000Z`,
    submitRuntimeTask: runtime,
    executeTool,
    loadCanvasContext: async () => '{"nodes":[{"id":"n1"}]}',
    executeApprovedGeneration: approve,
    currentUserId: () => "7",
  });

const newSession = async (handler: ReturnType<typeof createAgentRequestHandler>) => {
  const response = await handler({
    url: "/canvas/c1/agent/sessions",
    method: "post",
    data: { mode: "all", model_key: "agent-1" },
  });
  return response?.data as { id: string };
};

describe("浏览器 Agent 工具循环", () => {
  test("模型请求只下发当前模式的工具目录", async () => {
    const store = memoryStore();
    const toolNames: string[] = [];
    const handler = createAgentRequestHandler({
      getStore: () => store,
      newId: () => String(nextId++),
      now: () => new Date().toISOString(),
      submitRuntimeTask: async (request) => {
        const tools = (request as { payload: { tools: Array<{ name: string }> } }).payload.tools;
        toolNames.push(...tools.map((tool) => tool.name));
        return { status: "succeeded", result: { text: "完成" } };
      },
      executeTool: async () => ({ content: "" }),
      loadCanvasContext: async () => "",
      executeApprovedGeneration: async () => [],
      executeApprovedCanvasDelete: async () => ({ revision: 1, node_ids: [], edge_ids: [] }),
      executeApprovedDrama: async () => ({}),
      currentUserId: () => "7",
    });
    const session = await newSession(handler);
    await store.update("agent.sessions", session.id, (current) =>
      current
        ? {
            ...(current as Record<string, unknown>),
            mode: "script",
          }
        : undefined,
    );
    await handler({
      url: `/agent/sessions/${session.id}/runs`,
      method: "post",
      data: { message: "写一段", model_key: "agent-1", credential_ref: "text-A" },
    });
    expect(toolNames).toContain("canvas_get_state");
    expect(toolNames).not.toContain("drama_read");
    expect(toolNames).not.toContain("canvas_delete");
    expect(toolNames).not.toContain("generate_media");
  });

  test("工具调用后把结果带回模型并完成同一 run", async () => {
    const store = memoryStore();
    const requests: unknown[] = [];
    let step = 0;
    let toolCalls = 0;
    const handler = handlerWith(
      store,
      async (request) => {
        requests.push(request);
        step += 1;
        return step === 1
          ? {
              status: "succeeded",
              result: {
                text: "",
                tool_calls: [
                  {
                    id: "call-1",
                    name: "canvas_get_state",
                    arguments: "{}",
                  },
                ],
              },
            }
          : {
              status: "succeeded",
              result: { text: "画布里只有一个节点 n1。" },
            };
      },
      async () => {
        toolCalls += 1;
        return { content: '{"nodes":[{"id":"n1"}]}' };
      },
      async () => [],
    );
    const session = await newSession(handler);
    const run = await handler({
      url: `/agent/sessions/${session.id}/runs`,
      method: "post",
      data: {
        message: "画布里有什么？",
        model_key: "agent-1",
        credential_ref: "text-A",
      },
    });
    expect(run?.data).toMatchObject({ status: "succeeded" });
    expect(toolCalls).toBe(1);
    expect(requests).toHaveLength(2);
    const second = requests[1] as {
      payload: { messages: Array<{ role: string; tool_call_id?: string }> };
    };
    expect(second.payload.messages.at(-1)).toMatchObject({
      role: "tool",
      tool_call_id: "call-1",
    });
    const history = await handler({
      url: `/agent/sessions/${session.id}/history`,
      method: "get",
      params: { before: 0 },
    });
    if (!history) throw new Error("history 未返回");
    const events = (history.data as { events: AgentEventDto[] }).events;
    expect(events.map((event) => event.type)).toContain("tool.start");
    expect(events.map((event) => event.type)).toContain("tool.end");
    expect(
      events.some(
        (event) =>
          event.type === "run.status" && (event.data as { status?: string }).status === "succeeded",
      ),
    ).toBe(true);
  });

  test("工具循环中冻结 Key 已删除时下一次付费请求前拒绝", async () => {
    const store = memoryStore();
    let runtimeCalls = 0;
    const handler = handlerWith(
      store,
      async () => {
        runtimeCalls += 1;
        return {
          status: "succeeded",
          result: {
            tool_calls: [
              {
                id: "call-delete-credential",
                name: "canvas_get_state",
                arguments: "{}",
              },
            ],
          },
        };
      },
      async () => {
        useHualongCredentialsStore.setState((state) => ({
          view: state.view
            ? {
                credentials: state.view.credentials.filter((item) => item.id !== "text-A"),
                defaults: { ...state.view.defaults, text: "text-B" },
              }
            : null,
        }));
        return { content: '{"nodes":[{"id":"n1"}]}' };
      },
      async () => [],
    );
    const session = await newSession(handler);

    await expect(
      handler({
        url: `/agent/sessions/${session.id}/runs`,
        method: "post",
        data: { message: "读取画布", model_key: "agent-1", credential_ref: "text-A" },
      }),
    ).rejects.toMatchObject({ status: 409, code: 59008 });
    expect(runtimeCalls).toBe(1);
    expect((await store.list<{ credential_ref?: string }>("agent.runs"))[0]?.value).toMatchObject({
      credential_ref: "text-A",
    });
  });

  test("generate_media 停在审批，批准后通过任务适配器提交", async () => {
    const store = memoryStore();
    const task: TaskView = {
      id: "task-1",
      canvas_id: "c1",
      node_id: "n1",
      kind: "image",
      model_id: "image-1",
      status: "queued",
      progress: 0,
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
    };
    let approved = 0;
    let runtimeCalls = 0;
    const credentials: Array<string | undefined> = [];
    const handler = handlerWith(
      store,
      async (request) => {
        runtimeCalls += 1;
        credentials.push((request as { credential_ref?: string }).credential_ref);
        return runtimeCalls === 1
          ? {
              status: "succeeded",
              result: {
                text: "准备生成",
                tool_calls: [
                  {
                    id: "call-g",
                    name: "generate_media",
                    arguments: '{"items":[{"nodeId":"n1"}]}',
                  },
                ],
              },
            }
          : {
              status: "succeeded",
              result: { text: "生成任务已经提交。" },
            };
      },
      async () => ({
        content: "等待批准",
        pause: true,
        approval: {
          kind: "generate",
          payload: { reason: "生成", items: [] },
          local_generation: { canvas_id: "c1", tasks: [] },
        },
      }),
      async () => {
        approved += 1;
        return [task];
      },
    );
    const session = await newSession(handler);
    const run = await handler({
      url: `/agent/sessions/${session.id}/runs`,
      method: "post",
      data: { message: "生成图片", model_key: "agent-1", credential_ref: "text-A" },
    });
    expect(run?.data).toMatchObject({ status: "waiting_approval" });
    const history = await handler({
      url: `/agent/sessions/${session.id}/history`,
      method: "get",
      params: { before: 0 },
    });
    if (!history) throw new Error("history 未返回");
    const events = history.data as { events: AgentEventDto[] };
    const approvalEvent = events.events.find((event) => event.type === "approval.created");
    if (!approvalEvent) throw new Error("approval 未创建");
    const approvalId = (approvalEvent.data as { id: string }).id;
    const decided = await handler({
      url: `/agent/approvals/${approvalId}/decision`,
      method: "post",
      data: { decision: "approve" },
    });
    expect(decided?.data).toMatchObject({ status: "executed" });
    expect(approved).toBe(1);
    expect(credentials).toEqual(["text-A", "text-A"]);
  });

  test("cancel 中止当前请求，interject 只进入本地队列", async () => {
    const store = memoryStore();
    let aborted = false;
    let submitted = 0;
    const handler = createAgentRequestHandler({
      getStore: () => store,
      newId: () => String(nextId++),
      now: () => new Date().toISOString(),
      submitRuntimeTask: async (_request, signal) => {
        submitted += 1;
        return new Promise((_, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      },
      executeTool: async () => ({ content: "unused" }),
      loadCanvasContext: async () => "",
      executeApprovedGeneration: async () => [],
      currentUserId: () => "7",
    });
    const session = await newSession(handler);
    const pending = handler({
      url: `/agent/sessions/${session.id}/runs`,
      method: "post",
      data: { message: "慢慢想", model_key: "agent-1", credential_ref: "text-A" },
    });
    await Bun.sleep(5);
    const runs = (await store.list<{ id: string }>("agent.runs")).map((row) => row.value);
    const runId = (runs[0] as { id: string }).id;
    await handler({
      url: `/agent/runs/${runId}/interject`,
      method: "post",
      data: { message: "补充一句" },
    });
    expect((await store.list("agent.steers")).length).toBe(1);
    await handler({
      url: `/agent/runs/${runId}/cancel`,
      method: "post",
    });
    await pending;
    expect(aborted).toBe(true);
    expect(submitted).toBe(1);
  });

  test("工具循环中切换账号后不再提交下一次付费模型请求", async () => {
    const store = memoryStore();
    let currentUser = "7";
    let releaseTool = () => {};
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    let runtimeCalls = 0;
    const handler = createAgentRequestHandler({
      getStore: () => store,
      newId: () => String(nextId++),
      now: () => new Date().toISOString(),
      submitRuntimeTask: async () => {
        runtimeCalls += 1;
        return {
          status: "succeeded",
          result: {
            tool_calls: [
              {
                id: "call-user",
                name: "canvas_get_state",
                arguments: "{}",
              },
            ],
          },
        };
      },
      executeTool: async () => {
        await toolGate;
        return { content: "{}" };
      },
      loadCanvasContext: async () => "",
      executeApprovedGeneration: async () => [],
      currentUserId: () => currentUser,
    });
    const session = await newSession(handler);
    const pending = handler({
      url: `/agent/sessions/${session.id}/runs`,
      method: "post",
      data: { message: "读画布", model_key: "agent-1", credential_ref: "text-A" },
    });
    await Bun.sleep(5);
    currentUser = "8";
    releaseTool();
    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalContentError);
    expect((error as LocalContentError).status).toBe(401);
    expect((error as Error).message).toContain("账号已变化");
    expect(runtimeCalls).toBe(1);
  });

  test("批准生成后登记 watch，任务结束自动新开一次唤醒运行且 GET 不重复提交", async () => {
    const store = memoryStore();
    const task: TaskView = {
      id: "task-watch",
      canvas_id: "c1",
      node_id: "n1",
      kind: "image",
      model_id: "image-1",
      status: "queued",
      progress: 0,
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
    };
    const runtimeKeys: string[] = [];
    const runtimeCredentials: Array<string | undefined> = [];
    let runtimeCalls = 0;
    const handler = createAgentRequestHandler({
      getStore: () => store,
      newId: () => String(nextId++),
      now: () => new Date().toISOString(),
      submitRuntimeTask: async (request) => {
        runtimeCalls += 1;
        runtimeKeys.push((request as { idempotency_key: string }).idempotency_key);
        runtimeCredentials.push((request as { credential_ref?: string }).credential_ref);
        if (runtimeCalls === 1) {
          return {
            status: "succeeded",
            result: {
              text: "",
              tool_calls: [
                {
                  id: "call-watch",
                  name: "generate_media",
                  arguments: '{"items":[{"nodeId":"n1"}],"wait":true}',
                },
              ],
            },
          };
        }
        return {
          status: "succeeded",
          result: { text: runtimeCalls === 2 ? "已提交。" : "生成结果已验收。" },
        };
      },
      executeTool: async () => ({
        content: "等待批准",
        images: ["data:image/jpeg;base64,AAAA"],
        pause: true,
        approval: {
          kind: "generate",
          payload: { reason: "生成", items: [{ node_id: "n1", label: "镜头一" }] },
          local_generation: {
            canvas_id: "c1",
            wait: true,
            tasks: [{ node_id: "n1", kind: "image", model_id: "image-1", input: {} }],
          },
        },
      }),
      loadCanvasContext: async () => "",
      executeApprovedGeneration: async () => [{ ...task, status: "succeeded" }],
      readTask: async () => ({ ...task, status: "succeeded" }),
      watchPollMs: 5,
      currentUserId: () => "7",
    });
    const session = await newSession(handler);
    await handler({
      url: `/agent/sessions/${session.id}/runs`,
      method: "post",
      data: { message: "生成图片", model_key: "agent-1", credential_ref: "text-A" },
    });
    const events = (
      await handler({
        url: `/agent/sessions/${session.id}/history`,
        method: "get",
        params: { before: 0 },
      })
    )?.data as { events: AgentEventDto[] };
    const approvalEvent = events.events.find((event) => event.type === "approval.created");
    if (!approvalEvent) throw new Error("approval 未创建");
    const approvalId = (approvalEvent.data as { id: string }).id;
    expect(JSON.stringify(await store.list("agent.runtimeTasks"))).not.toContain("data:image");
    const runId = events.events.find((event) => event.type === "message.user")?.run_id;
    if (!runId) throw new Error("run 未创建");
    const interjected = await handler({
      url: `/agent/runs/${runId}/interject`,
      method: "post",
      data: { message: "注意保持蓝色" },
    });
    expect(interjected).toBeDefined();
    expect(await store.list("agent.steers")).toHaveLength(1);
    await handler({
      url: `/agent/approvals/${approvalId}/decision`,
      method: "post",
      data: { decision: "approve" },
    });
    useHualongCredentialsStore.setState((state) => ({
      view: state.view
        ? {
            credentials: state.view.credentials,
            defaults: { ...state.view.defaults, text: "text-B" },
          }
        : null,
    }));
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await handler({
        url: `/agent/sessions/${session.id}/watches`,
        method: "get",
      });
      const state = (await store.get<{ state: string }>("agent.watches", approvalId))?.state;
      if (state === "delivered") break;
      await Bun.sleep(5);
    }
    expect(await store.get<{ state: string }>("agent.watches", approvalId)).toMatchObject({
      state: "delivered",
    });
    expect(new Set(runtimeCredentials)).toEqual(new Set(["text-A"]));
    const calls = runtimeCalls;
    await handler({
      url: `/agent/sessions/${session.id}/watches`,
      method: "get",
    });
    expect(runtimeCalls).toBe(calls);
    expect(new Set(runtimeKeys).size).toBe(runtimeKeys.length);
    const finalHistory = (
      await handler({
        url: `/agent/sessions/${session.id}/history`,
        method: "get",
        params: { before: 0 },
      })
    )?.data as { events: AgentEventDto[] };
    expect(finalHistory.events).toContainEqual(
      expect.objectContaining({
        type: "tasks.settled",
        data: expect.objectContaining({ steer: false }),
      }),
    );
    const steerUser = finalHistory.events.find(
      (event) => event.type === "message.user" && event.data.steer === true,
    );
    const steerId = (steerUser?.data as { id?: string } | undefined)?.id;
    expect(steerId).toBeTruthy();
    expect(finalHistory.events).toContainEqual(
      expect.objectContaining({
        type: "steer.read",
        data: expect.objectContaining({ ids: [steerId!] }),
      }),
    );
  });

  test("watch 唤醒前冻结 Key 已删除时明确拒绝，不回退当前文字默认", async () => {
    const store = memoryStore();
    let runtimeCalls = 0;
    const handler = handlerWith(
      store,
      async () => {
        runtimeCalls += 1;
        return { status: "succeeded", result: { text: "不应提交" } };
      },
      async () => ({ content: "" }),
      async () => [],
    );
    const session = await newSession(handler);
    await store.put("agent.runs", "watch-deleted-source", {
      id: "watch-deleted-source",
      session_id: session.id,
      canvas_id: "c1",
      status: "succeeded",
      mode: "all",
      spent_credits: 0,
      context_tokens: 0,
      steps: 1,
      max_steps: 40,
      error_code: "",
      error_message: "",
      created_at: "2026-11-30T00:00:00.000Z",
      ended_at: "2026-11-30T00:01:00.000Z",
      credential_ref: "text-A",
    });
    await store.put("agent.watches", "batch-deleted", {
      batch_id: "batch-deleted",
      run_id: "watch-deleted-source",
      session_id: session.id,
      created_at: "2026-11-30T00:02:00.000Z",
      state: "deliverable",
      total: 1,
      settled: 1,
      tasks: [
        {
          task_id: "task-deleted",
          node_id: "node-deleted",
          label: "镜头",
          kind: "image",
          status: "settled",
          task_status: "succeeded",
        },
      ],
    });
    useHualongCredentialsStore.setState((state) => ({
      view: state.view
        ? {
            credentials: state.view.credentials.filter((item) => item.id !== "text-A"),
            defaults: { ...state.view.defaults, text: "text-B" },
          }
        : null,
    }));

    await expect(
      handler({ url: `/agent/sessions/${session.id}/watches`, method: "get" }),
    ).rejects.toMatchObject({ status: 409, code: 59008 });
    expect(runtimeCalls).toBe(0);
    expect(await store.get<{ state: string }>("agent.watches", "batch-deleted")).toMatchObject({
      state: "deliverable",
    });
  });

  test("watch 混合不同来源冻结 Key 时明确拒绝，不提交新唤醒运行", async () => {
    const store = memoryStore();
    let runtimeCalls = 0;
    const handler = handlerWith(
      store,
      async () => {
        runtimeCalls += 1;
        return { status: "succeeded", result: { text: "不应提交" } };
      },
      async () => ({ content: "" }),
      async () => [],
    );
    const session = await newSession(handler);
    const baseRun = {
      session_id: session.id,
      canvas_id: "c1",
      status: "succeeded",
      mode: "all",
      spent_credits: 0,
      context_tokens: 0,
      steps: 1,
      max_steps: 40,
      error_code: "",
      error_message: "",
      ended_at: "2026-11-30T00:01:00.000Z",
    };
    await store.put("agent.runs", "watch-source-A", {
      ...baseRun,
      id: "watch-source-A",
      created_at: "2026-11-30T00:00:00.000Z",
      credential_ref: "text-A",
    });
    await store.put("agent.runs", "watch-source-B", {
      ...baseRun,
      id: "watch-source-B",
      created_at: "2026-11-30T00:00:01.000Z",
      credential_ref: "text-B",
    });
    for (const [suffix, runId] of [
      ["A", "watch-source-A"],
      ["B", "watch-source-B"],
    ] as const) {
      await store.put("agent.watches", `batch-${suffix}`, {
        batch_id: `batch-${suffix}`,
        run_id: runId,
        session_id: session.id,
        created_at: `2026-11-30T00:02:0${suffix === "A" ? "0" : "1"}.000Z`,
        state: "deliverable",
        total: 1,
        settled: 1,
        tasks: [
          {
            task_id: `task-${suffix}`,
            node_id: `node-${suffix}`,
            label: `镜头 ${suffix}`,
            kind: "image",
            status: "settled",
            task_status: "succeeded",
          },
        ],
      });
    }

    await expect(
      handler({ url: `/agent/sessions/${session.id}/watches`, method: "get" }),
    ).rejects.toMatchObject({ status: 409, code: 59008 });
    expect(runtimeCalls).toBe(0);
    expect(await store.get<{ state: string }>("agent.watches", "batch-A")).toMatchObject({
      state: "deliverable",
    });
  });

  test("审批批准前冻结 Key 已删除时零副作用拒绝", async () => {
    const store = memoryStore();
    let runtimeCalls = 0;
    let approved = 0;
    const handler = handlerWith(
      store,
      async () => {
        runtimeCalls += 1;
        return {
          status: "succeeded",
          result: {
            text: "",
            tool_calls: [
              {
                id: "call-before-approval",
                name: "generate_media",
                arguments: '{"items":[{"nodeId":"n1"}]}',
              },
            ],
          },
        };
      },
      async () => ({
        content: "等待批准",
        pause: true,
        approval: {
          kind: "generate",
          payload: { reason: "生成", items: [{ node_id: "n1", label: "镜头" }] },
          local_generation: { canvas_id: "c1", tasks: [] },
        },
      }),
      async () => {
        approved += 1;
        return [];
      },
    );
    const session = await newSession(handler);
    await handler({
      url: `/agent/sessions/${session.id}/runs`,
      method: "post",
      data: { message: "生成图片", model_key: "agent-1", credential_ref: "text-A" },
    });
    const events = (
      await handler({
        url: `/agent/sessions/${session.id}/history`,
        method: "get",
        params: { before: 0 },
      })
    )?.data as { events: AgentEventDto[] };
    const approvalEvent = events.events.find((event) => event.type === "approval.created");
    if (!approvalEvent) throw new Error("approval 未创建");
    const approvalId = (approvalEvent.data as { id: string }).id;
    useHualongCredentialsStore.setState((state) => ({
      view: state.view
        ? {
            credentials: state.view.credentials.filter((item) => item.id !== "text-A"),
            defaults: { ...state.view.defaults, text: "text-B" },
          }
        : null,
    }));

    await expect(
      handler({
        url: `/agent/approvals/${approvalId}/decision`,
        method: "post",
        data: { decision: "approve" },
      }),
    ).rejects.toMatchObject({ status: 409, code: 59008 });
    expect(approved).toBe(0);
    expect(runtimeCalls).toBe(1);
    expect(await store.get<{ status: string }>("agent.approvals", approvalId)).toMatchObject({
      status: "pending",
    });
  });

  test("GET 只把失联运行标为 interrupted，不自动发起付费提交", async () => {
    const store = memoryStore();
    let runtimeCalls = 0;
    const handler = createAgentRequestHandler({
      getStore: () => store,
      newId: () => String(nextId++),
      now: () => "2026-11-30T00:10:00.000Z",
      submitRuntimeTask: async () => {
        runtimeCalls += 1;
        return { status: "succeeded", result: { text: "不应调用" } };
      },
      executeTool: async () => ({ content: "" }),
      loadCanvasContext: async () => "",
      executeApprovedGeneration: async () => [],
      runLeaseMs: 0,
      currentUserId: () => "7",
    });
    const session = await newSession(handler);
    await store.put("agent.runs", "orphan", {
      id: "orphan",
      session_id: session.id,
      canvas_id: "c1",
      status: "running",
      mode: "all",
      spent_credits: 0,
      context_tokens: 0,
      steps: 0,
      max_steps: 40,
      error_code: "",
      error_message: "",
      created_at: "2026-11-30T00:00:00.000Z",
      ended_at: null,
    });
    await handler({
      url: `/agent/sessions/${session.id}/history`,
      method: "get",
      params: { before: 0 },
    });
    expect(await store.get("agent.runs", "orphan")).toMatchObject({ status: "interrupted" });
    expect(runtimeCalls).toBe(0);
  });

  test("resume 从检查点使用相同迭代幂等键继续", async () => {
    const store = memoryStore();
    const keys: string[] = [];
    const credentials: Array<string | undefined> = [];
    const handler = createAgentRequestHandler({
      getStore: () => store,
      newId: () => String(nextId++),
      now: () => new Date().toISOString(),
      submitRuntimeTask: async (request) => {
        keys.push((request as { idempotency_key: string }).idempotency_key);
        credentials.push((request as { credential_ref?: string }).credential_ref);
        return { status: "succeeded", result: { text: "已继续完成" } };
      },
      executeTool: async () => ({ content: "" }),
      loadCanvasContext: async () => "",
      executeApprovedGeneration: async () => [],
      currentUserId: () => "7",
    });
    const session = await newSession(handler);
    await store.put("agent.runs", "resume-run", {
      id: "resume-run",
      session_id: session.id,
      canvas_id: "c1",
      status: "interrupted",
      mode: "all",
      spent_credits: 3,
      context_tokens: 100,
      steps: 2,
      max_steps: 40,
      error_code: "LOCAL_RUN_INTERRUPTED",
      error_message: "中断",
      created_at: "2026-11-30T00:00:00.000Z",
      ended_at: "2026-11-30T00:01:00.000Z",
      credential_ref: "text-A",
    });
    await saveAgentRunCheckpoint(store, {
      version: 1,
      run_id: "resume-run",
      session_id: session.id,
      iteration: 3,
      messages: [{ role: "user", content: "继续" }],
      images: [],
      attachment_ids: [],
      model_key: "agent-1",
      credential_ref: "text-A",
      system: "system",
      credits: 3,
      context_tokens: 100,
      state: "interrupted",
      updated_at: "2026-11-30T00:01:00.000Z",
    });
    useHualongCredentialsStore.setState((state) => ({
      view: state.view
        ? {
            credentials: state.view.credentials,
            defaults: { ...state.view.defaults, text: "text-B" },
          }
        : null,
    }));
    const resumed = await handler({
      url: "/agent/runs/resume-run/resume",
      method: "post",
      data: { message: "继续刚才的任务" },
    });
    expect(resumed?.data).toMatchObject({ status: "succeeded" });
    expect(keys).toEqual(["resume-run:step:3"]);
    expect(credentials).toEqual(["text-A"]);
  });

  test("resume 的冻结 Key 已删除时拒绝，不回退当前文字默认", async () => {
    const store = memoryStore();
    let runtimeCalls = 0;
    const handler = createAgentRequestHandler({
      getStore: () => store,
      newId: () => String(nextId++),
      now: () => new Date().toISOString(),
      submitRuntimeTask: async () => {
        runtimeCalls += 1;
        return { status: "succeeded", result: { text: "不应执行" } };
      },
      executeTool: async () => ({ content: "" }),
      loadCanvasContext: async () => "",
      executeApprovedGeneration: async () => [],
      currentUserId: () => "7",
    });
    const session = await newSession(handler);
    await store.put("agent.runs", "resume-without-credential", {
      id: "resume-without-credential",
      session_id: session.id,
      canvas_id: "c1",
      status: "interrupted",
      mode: "all",
      spent_credits: 0,
      context_tokens: 0,
      steps: 1,
      max_steps: 40,
      error_code: "LOCAL_RUN_INTERRUPTED",
      error_message: "中断",
      created_at: "2026-11-30T00:00:00.000Z",
      ended_at: "2026-11-30T00:01:00.000Z",
      credential_ref: "text-A",
    });
    await saveAgentRunCheckpoint(store, {
      version: 1,
      run_id: "resume-without-credential",
      session_id: session.id,
      iteration: 1,
      messages: [{ role: "user", content: "继续" }],
      images: [],
      attachment_ids: [],
      model_key: "agent-1",
      credential_ref: "text-A",
      system: "system",
      credits: 0,
      context_tokens: 0,
      state: "interrupted",
      updated_at: "2026-11-30T00:01:00.000Z",
    });
    useHualongCredentialsStore.setState((state) => ({
      view: state.view
        ? {
            credentials: state.view.credentials.filter((item) => item.id !== "text-A"),
            defaults: { ...state.view.defaults, text: "text-B" },
          }
        : null,
    }));
    await expect(
      handler({ url: "/agent/runs/resume-without-credential/resume", method: "post" }),
    ).rejects.toMatchObject({ status: 409, code: 59008 });
    expect(runtimeCalls).toBe(0);
  });

  test("delete 审批决定调用画布删除执行器", async () => {
    const store = memoryStore();
    let deleteCalls = 0;
    let runtimeCalls = 0;
    const handler = createAgentRequestHandler({
      getStore: () => store,
      newId: () => String(nextId++),
      now: () => new Date().toISOString(),
      submitRuntimeTask: async () => {
        runtimeCalls += 1;
        return runtimeCalls === 1
          ? {
              status: "succeeded",
              result: {
                tool_calls: [
                  {
                    id: "delete-call",
                    name: "canvas_delete",
                    arguments: '{"nodeIds":["n1"],"reason":"重复"}',
                  },
                ],
              },
            }
          : { status: "succeeded", result: { text: "删除完成" } };
      },
      executeTool: async () => ({
        content: "等待删除审批",
        pause: true,
        approval: {
          kind: "delete",
          payload: {
            reason: "重复",
            node_ids: ["n1"],
            labels: ["镜头一"],
            outputs: [false],
            edge_ids: [],
          },
        },
      }),
      loadCanvasContext: async () => "",
      executeApprovedGeneration: async () => [],
      executeApprovedCanvasDelete: async () => {
        deleteCalls += 1;
        return { revision: 2, node_ids: ["n1"], edge_ids: [] };
      },
      executeApprovedDrama: async () => ({}),
      currentUserId: () => "7",
    });
    const session = await newSession(handler);
    await handler({
      url: `/agent/sessions/${session.id}/runs`,
      method: "post",
      data: { message: "删除重复节点", model_key: "agent-1", credential_ref: "text-A" },
    });
    const approvalEvent = (await store.list<AgentEventDto>("agent.events")).find(
      (row) => row.value.type === "approval.created",
    );
    if (!approvalEvent) throw new Error("删除审批未创建");
    const approvalId = (approvalEvent.value.data as { id: string }).id;
    const decided = await handler({
      url: `/agent/approvals/${approvalId}/decision`,
      method: "post",
      data: { decision: "approve" },
    });
    expect(deleteCalls).toBe(1);
    expect(decided?.data).toMatchObject({ status: "executed" });
  });

  test("Drama 审批写入 payload.quote_credits 并调用短剧执行器", async () => {
    const store = memoryStore();
    let dramaCalls = 0;
    let runtimeCalls = 0;
    const handler = createAgentRequestHandler({
      getStore: () => store,
      newId: () => String(nextId++),
      now: () => new Date().toISOString(),
      submitRuntimeTask: async () => {
        runtimeCalls += 1;
        return runtimeCalls === 1
          ? {
              status: "succeeded",
              result: {
                tool_calls: [
                  {
                    id: "drama-call",
                    name: "drama_update_episode",
                    arguments: '{"episode_no":1}',
                  },
                ],
              },
            }
          : { status: "succeeded", result: { text: "短剧修改完成" } };
      },
      executeTool: async () => ({
        content: "等待短剧审批",
        pause: true,
        approval: {
          kind: "edit",
          payload: {
            title: "修改第一集",
            quote_credits: 17,
            local_drama: {
              operation: "episode",
              drama_id: "drama-1",
              episode_no: 1,
              body: { title: "新标题" },
            },
          },
          local_drama: {
            operation: "episode",
            drama_id: "drama-1",
            episode_no: 1,
            body: { title: "新标题" },
          },
        },
      }),
      loadCanvasContext: async () => "",
      executeApprovedGeneration: async () => [],
      executeApprovedCanvasDelete: async () => ({ revision: 1, node_ids: [], edge_ids: [] }),
      executeApprovedDrama: async () => {
        dramaCalls += 1;
        return { title: "新标题" };
      },
      currentUserId: () => "7",
    });
    const session = await newSession(handler);
    await handler({
      url: `/agent/sessions/${session.id}/runs`,
      method: "post",
      data: { message: "改第一集", model_key: "agent-1", credential_ref: "text-A" },
    });
    const approvalEvent = (await store.list<AgentEventDto>("agent.events")).find(
      (row) => row.value.type === "approval.created",
    );
    if (!approvalEvent) throw new Error("短剧审批未创建");
    expect(approvalEvent.value.data.quote_credits).toBe(17);
    const decided = await handler({
      url: `/agent/approvals/${String(approvalEvent.value.data.id)}/decision`,
      method: "post",
      data: { decision: "approve" },
    });
    expect(dramaCalls).toBe(1);
    expect(decided?.data).toMatchObject({ status: "executed", quote_credits: 17 });
  });
});
