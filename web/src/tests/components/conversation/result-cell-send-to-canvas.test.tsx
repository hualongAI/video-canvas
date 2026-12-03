import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MemoryRouter } from "react-router";

import type { RecordDto } from "@/api/conversation/type";
import type { TaskOutput, TaskView } from "@/api/generation-task/type";
import type { ResultCell as ResultCellType } from "@/components/conversation/result-cell";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

// bun 的 mock.module 对整个测试进程生效：这里不替换 hook 模块，让真的 useSendToCanvas 跑起来，
// 只拦住底层 service.post（createCanvas 的出口）记录新建画布的请求，用完还原。
const service = (await import("@/utils/requests/service")).default;
let lastCreated: { url: string; data: { payload_json?: unknown } } | null = null;
const postSpy = spyOn(service, "post").mockImplementation((async (url: string, data: unknown) => {
  lastCreated = { url, data: data as { payload_json?: unknown } };
  return {
    id: "c9",
    title: "新画布",
    payload_json: (data as { payload_json?: unknown }).payload_json,
    revision: 1,
    created_at: "2026-12-02T08:00:00Z",
    updated_at: "2026-12-02T08:00:00Z",
  };
}) as never);

let ResultCell: typeof ResultCellType;
let dom: DomEnv;

beforeAll(async () => {
  dom = await installDom();
  // 结果格子的宽高探测会 new Image()，jsdom 的 Image 要挂到全局
  Object.defineProperty(globalThis, "Image", { configurable: true, value: dom.win.Image });
  ResultCell = (await import("@/components/conversation/result-cell")).ResultCell;
});

afterAll(() => {
  postSpy.mockRestore();
  Reflect.deleteProperty(globalThis, "Image");
  dom.restore();
});

beforeEach(() => {
  lastCreated = null;
});

const output = (overrides: Partial<TaskOutput> = {}): TaskOutput => ({
  asset_id: 31,
  url: "https://cdn.test/31.png",
  media_type: "image",
  width: 1024,
  height: 1024,
  ...overrides,
});

const task = (status: TaskView["status"], outputs: TaskOutput[] | null): TaskView => ({
  id: 7,
  canvas_id: null,
  node_id: "rec:r1:7",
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

const recordWith = (view: TaskView): RecordDto => ({
  id: "r1",
  conversationId: "c1",
  kind: view.kind,
  modelId: "gpt-image",
  prompt: "海边日落",
  input: {},
  count: 1,
  tasks: [view],
  submitErrors: [],
  quoteCredits: 0,
  createdAt: "2026-12-02T08:00:00Z",
});

const render = (record: RecordDto) =>
  dom.mount(
    <MemoryRouter>
      <ResultCell
        record={record}
        index={0}
        onPreview={() => {}}
        onRetry={() => {}}
        onUseAsRef={() => {}}
      />
    </MemoryRouter>,
  );

describe("ResultCell 的「发到画布」", () => {
  test("成功的图片结果有「发到画布」，点击后用这一份产出新建画布", async () => {
    const view = task("succeeded", [output()]);
    const mounted = await render(recordWith(view));
    const button = mounted.container.querySelector('button[aria-label="发到画布"]');
    expect(button).not.toBeNull();
    await dom.click(button);
    await dom.flush();
    expect(lastCreated?.url).toBe("/canvas");
    const graph = lastCreated?.data.payload_json as {
      nodes: Array<{ data: Record<string, unknown> }>;
    };
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]?.data).toMatchObject({
      src: "https://cdn.test/31.png",
      assetId: "31",
      status: "done",
    });
    await mounted.unmount();
  });

  test("音频结果没有「发到画布」", async () => {
    const view = task("succeeded", [
      output({ media_type: "audio", url: "https://cdn.test/31.mp3" }),
    ]);
    const mounted = await render(recordWith({ ...view, kind: "audio" }));
    expect(mounted.container.querySelector('button[aria-label="发到画布"]')).toBeNull();
    expect(lastCreated).toBeNull();
    await mounted.unmount();
  });

  test("还在生成中的格子没有「发到画布」", async () => {
    const mounted = await render(recordWith(task("running", null)));
    expect(mounted.container.querySelector('button[aria-label="发到画布"]')).toBeNull();
    await mounted.unmount();
  });
});
