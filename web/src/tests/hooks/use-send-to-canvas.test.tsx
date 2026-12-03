import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { useEffect } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { toast } from "sonner";

import type { RecordDto } from "@/api/conversation/type";
import type { TaskOutput, TaskView } from "@/api/generation-task/type";
import type { useSendToCanvas as HookType } from "@/hooks/use-send-to-canvas";
import { useTasksStore } from "@/store/tasks";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

// bun 的 mock.module 对整个测试进程生效，换掉 react-router / @/api/canvas 会让别的测试文件拿到假的路由和接口；
// 这里只拦住底层 service.post（createCanvas 的唯一出口）并记录请求，跳转用 MemoryRouter 里的 useLocation 观察，用完还原。
const service = (await import("@/utils/requests/service")).default;
let lastCreated: { url: string; data: { title?: string; payload_json?: unknown } } | null = null;
let rejectCreate: Error | null = null;
const postSpy = spyOn(service, "post").mockImplementation((async (url: string, data: unknown) => {
  lastCreated = { url, data: data as { title?: string; payload_json?: unknown } };
  if (rejectCreate) throw rejectCreate;
  return {
    id: "c9",
    title: "新画布",
    payload_json: (data as { payload_json?: unknown }).payload_json,
    revision: 1,
    created_at: "2026-12-02T08:00:00Z",
    updated_at: "2026-12-02T08:00:00Z",
  };
}) as never);

const toastError = spyOn(toast, "error");

const record = (overrides: Partial<RecordDto> = {}): RecordDto => ({
  id: "r1",
  conversationId: "c1",
  kind: "image",
  modelId: "gpt-image",
  prompt: "海边日落",
  input: {},
  count: 1,
  tasks: [],
  submitErrors: [],
  quoteCredits: 0,
  createdAt: "2026-12-02T08:00:00Z",
  ...overrides,
});

const output = (overrides: Partial<TaskOutput> = {}): TaskOutput => ({
  asset_id: 31,
  url: "https://cdn.test/31.png",
  media_type: "image",
  ...overrides,
});

const task = (id: number, status: TaskView["status"], outputs: TaskOutput[] | null): TaskView => ({
  id,
  canvas_id: null,
  node_id: `rec:r1:${id}`,
  kind: "image",
  model_id: "gpt-image",
  status,
  progress: null,
  outputs,
  error_code: null,
  error_message: null,
  credits: 0,
  charged_credits: null,
  version: 1,
  deadline_at: null,
  created_at: "2026-12-02T08:00:00Z",
  submitted_at: "2026-12-02T08:00:01Z",
  finished_at: "2026-12-02T08:00:10Z",
});

let dom: DomEnv;
let useSendToCanvas: typeof HookType;
let latest: {
  send: (record: RecordDto) => Promise<boolean>;
  sendOutput: (record: RecordDto, task: TaskView, output: TaskOutput) => Promise<boolean>;
  busy: boolean;
} | null = null;
/** MemoryRouter 里走过的路径，用来断言 send 之后跳到了画布页 */
const locations: string[] = [];

function LocationProbe() {
  const location = useLocation();
  useEffect(() => {
    locations.push(location.pathname);
  });
  return null;
}

function Probe() {
  const value = useSendToCanvas();
  useEffect(() => {
    latest = value;
  }, [value]);
  return <LocationProbe />;
}

beforeAll(async () => {
  dom = await installDom();
  useSendToCanvas = (await import("@/hooks/use-send-to-canvas")).useSendToCanvas;
  await dom.mount(
    <MemoryRouter initialEntries={["/"]}>
      <Probe />
    </MemoryRouter>,
  );
});

afterAll(async () => {
  postSpy.mockRestore();
  // toast.error 的 spy 不还原会让后面文件里对同一个方法的 spy 带上这里的调用记录
  toastError.mockRestore();
  await dom.act(async () => {
    document.body.innerHTML = "";
  });
  dom.restore();
});

beforeEach(() => {
  lastCreated = null;
  rejectCreate = null;
  locations.length = 0;
  useTasksStore.setState({ tasks: {} });
  toastError.mockClear();
});

describe("useSendToCanvas", () => {
  test("有成功产出时新建画布并跳到画布页", async () => {
    const item = record({ tasks: [task(7, "succeeded", [output()])] });
    let ok = false;
    await dom.act(async () => {
      ok = await latest!.send(item);
    });

    expect(ok).toBe(true);
    expect(lastCreated?.url).toBe("/canvas");
    expect(lastCreated?.data.title).toBe("海边日落");
    const graph = lastCreated?.data.payload_json as {
      nodes: Array<{ data: Record<string, unknown> }>;
    };
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]?.data).toMatchObject({
      src: "https://cdn.test/31.png",
      assetId: "31",
      status: "done",
    });
    expect(locations.at(-1)).toBe("/canvas/c9");
  });

  test("任务库里的新快照优先于记录里的旧快照", async () => {
    const old = task(7, "running", null);
    const fresh = task(7, "succeeded", [output()]);
    useTasksStore.setState({ tasks: { "7": fresh } });
    const item = record({ tasks: [old] });
    let ok = false;
    await dom.act(async () => {
      ok = await latest!.send(item);
    });

    expect(ok).toBe(true);
    expect(lastCreated?.url).toBe("/canvas");
  });

  test("没有成功产出时提示并返回 false，不创建画布", async () => {
    const item = record({ tasks: [task(7, "failed", [output()])] });
    let ok = true;
    await dom.act(async () => {
      ok = await latest!.send(item);
    });

    expect(ok).toBe(false);
    expect(toastError).toHaveBeenCalledWith("没有可发送的生成结果");
    expect(lastCreated).toBeNull();
    expect(locations).not.toContain("/canvas/c9");
  });

  test("sendOutput：只把这一份产出放进新画布", async () => {
    const done = task(7, "succeeded", [
      output(),
      output({ asset_id: 32, url: "https://cdn.test/32.png" }),
    ]);
    const second = done.outputs![1]!;
    let ok = false;
    await dom.act(async () => {
      ok = await latest!.sendOutput(record({ tasks: [done] }), done, second);
    });

    expect(ok).toBe(true);
    expect(lastCreated?.data.title).toBe("海边日落");
    const graph = lastCreated?.data.payload_json as {
      nodes: Array<{ id: string; position: unknown; data: Record<string, unknown> }>;
    };
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]).toMatchObject({
      id: "node-32",
      position: { x: 0, y: 0 },
      data: { src: "https://cdn.test/32.png", assetId: "32", status: "done" },
    });
    expect(locations.at(-1)).toBe("/canvas/c9");
  });

  test("sendOutput：任务未成功或产出不可发送时提示且不创建", async () => {
    let ok = true;
    await dom.act(async () => {
      ok = await latest!.sendOutput(record(), task(7, "running", null), output());
    });
    expect(ok).toBe(false);
    expect(toastError).toHaveBeenCalledWith("这个结果不能发到画布");
    expect(lastCreated).toBeNull();
  });

  test("创建失败时返回 false，不跳转，并提示非请求层错误", async () => {
    rejectCreate = new Error("boom");
    const item = record({ tasks: [task(7, "succeeded", [output()])] });
    let ok = true;
    await dom.act(async () => {
      ok = await latest!.send(item);
    });

    expect(ok).toBe(false);
    expect(toastError).toHaveBeenCalledWith("发到画布失败，请稍后重试");
    expect(locations).not.toContain("/canvas/c9");
  });
});
