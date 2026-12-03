import { describe, expect, test } from "bun:test";

import type { RecordDto } from "@/api/conversation/type";
import type { TaskOutput, TaskView } from "@/api/generation-task/type";
import {
  buildOutputCanvasGraph,
  buildRecordCanvasGraph,
  recordCanvasTitle,
  sendableOutput,
} from "@/utils/conversation/to-canvas";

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
  width: 1024,
  height: 1024,
  ...overrides,
});

const task = (
  id: number,
  status: TaskView["status"],
  outputs: TaskOutput[] | null,
  overrides: Partial<TaskView> = {},
): TaskView => ({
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
  ...overrides,
});

describe("buildRecordCanvasGraph：把成功产出转成画布节点", () => {
  test("没有成功产出时返回空节点", () => {
    const graph = buildRecordCanvasGraph(record(), [
      task(1, "failed", [output()]),
      task(2, "running", null),
      task(3, "succeeded", []),
    ]);

    expect(graph).toEqual({ nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
  });

  test("单张图片：节点带完成态、镜像字段、产物和任务", () => {
    const graph = buildRecordCanvasGraph(record(), [task(7, "succeeded", [output()])]);
    const node = graph.nodes[0];
    if (node.type !== "canvas") throw new Error("应当生成画布节点");

    expect(node.type).toBe("canvas");
    expect(node.position).toEqual({ x: 0, y: 0 });
    expect(node.data).toMatchObject({
      kind: "image",
      label: "海边日落",
      prompt: "海边日落",
      model: "gpt-image",
      status: "done",
      src: "https://cdn.test/31.png",
      mediaType: "image",
      assetId: "31",
      taskId: "7",
      activeOutputId: "31",
    });
    expect(node.data.outputs).toHaveLength(1);
    expect(node.data.outputs?.[0]).toMatchObject({
      id: "31",
      src: "https://cdn.test/31.png",
      mediaType: "image",
      assetId: "31",
      taskId: "7",
      model: "gpt-image",
    });
  });

  test("单个视频：节点种类和媒体类型都按产出判断", () => {
    const video = output({
      asset_id: 42,
      url: "https://cdn.test/42.mp4",
      media_type: "video",
      duration_ms: 5000,
    });
    const graph = buildRecordCanvasGraph(record({ kind: "video", modelId: "video-model" }), [
      task(8, "succeeded", [video], { kind: "video", model_id: "video-model" }),
    ]);
    const node = graph.nodes[0];
    if (node.type !== "canvas") throw new Error("应当生成画布节点");

    expect(node.data).toMatchObject({
      kind: "video",
      mediaType: "video",
      src: "https://cdn.test/42.mp4",
      assetId: "42",
      taskId: "8",
    });
    expect(node.data.outputs?.[0]).toMatchObject({ id: "42", mediaType: "video" });
  });

  test("多个产出：节点 id 唯一，横向位置递增", () => {
    const graph = buildRecordCanvasGraph(record(), [
      task(1, "succeeded", [
        output({ asset_id: 31, url: "https://cdn.test/31.png" }),
        output({ asset_id: 32, url: "https://cdn.test/32.png" }),
      ]),
      task(2, "succeeded", [output({ asset_id: 33, url: "https://cdn.test/33.png" })]),
    ]);

    expect(graph.nodes).toHaveLength(3);
    const ids = graph.nodes.map((node) => node.id);
    expect(new Set(ids).size).toBe(3);
    const xs = graph.nodes.map((node) => node.position.x);
    expect(xs[1]).toBeGreaterThan(xs[0]!);
    expect(xs[2]).toBeGreaterThan(xs[1]!);
    expect(graph.nodes.every((node) => node.position.y === 0)).toBe(true);
  });

  test("提示词超过 40 字时节点标题截断到 40 字", () => {
    const prompt = "一".repeat(60);
    const graph = buildRecordCanvasGraph(record({ prompt }), [task(1, "succeeded", [output()])]);
    const node = graph.nodes[0];
    if (node.type !== "canvas") throw new Error("应当生成画布节点");

    expect(node.data.label).toBe(prompt.slice(0, 40));
    expect(node.data.label).toHaveLength(40);
    expect(node.data.prompt).toBe(prompt);
  });

  test("缺少素材地址或素材 id 的产出跳过", () => {
    const graph = buildRecordCanvasGraph(record(), [
      task(1, "succeeded", [
        output({ url: undefined }),
        output({ asset_id: undefined }),
        output({ media_type: "text", url: undefined, asset_id: undefined, text: "正文" }),
      ]),
    ]);

    expect(graph.nodes).toEqual([]);
  });
});

describe("recordCanvasTitle：画布标题", () => {
  test("用提示词前 30 字", () => {
    const prompt = "二".repeat(50);
    expect(recordCanvasTitle(record({ prompt }))).toBe(prompt.slice(0, 30));
  });

  test("短提示词原样使用", () => {
    expect(recordCanvasTitle(record({ prompt: "雪夜街头" }))).toBe("雪夜街头");
  });

  test("空提示词回退「对话生成」", () => {
    expect(recordCanvasTitle(record({ prompt: "" }))).toBe("对话生成");
    expect(recordCanvasTitle(record({ prompt: "   " }))).toBe("对话生成");
  });
});

describe("buildOutputCanvasGraph：单份产出转成画布图", () => {
  test("成功的图片产出放在原点，只有一个节点", () => {
    const done = task(7, "succeeded", [output()]);
    const graph = buildOutputCanvasGraph(record(), done, output());
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]).toMatchObject({
      id: "node-31",
      position: { x: 0, y: 0 },
      data: { kind: "image", src: "https://cdn.test/31.png", assetId: "31", status: "done" },
    });
    expect(graph.edges).toEqual([]);
  });

  test("视频产出的节点种类是 video", () => {
    const clip = output({ media_type: "video", url: "https://cdn.test/31.mp4" });
    const graph = buildOutputCanvasGraph(record(), task(7, "succeeded", [clip]), clip);
    expect(graph.nodes[0]?.data).toMatchObject({ kind: "video", mediaType: "video" });
  });

  test("任务未成功或产出缺地址时返回空图", () => {
    expect(buildOutputCanvasGraph(record(), task(7, "failed", [output()]), output()).nodes).toEqual(
      [],
    );
    expect(
      buildOutputCanvasGraph(record(), task(7, "succeeded", [output()]), output({ url: undefined }))
        .nodes,
    ).toEqual([]);
  });
});

describe("sendableOutput：判断单份产出能否发到画布", () => {
  test("成功任务的图片、视频可发送", () => {
    expect(sendableOutput(task(7, "succeeded", [output()]), output())?.mediaType).toBe("image");
    expect(
      sendableOutput(task(7, "succeeded", [output()]), output({ media_type: "video" }))?.mediaType,
    ).toBe("video");
  });

  test("进行中的任务、音频产出不能发送", () => {
    expect(sendableOutput(task(7, "running", null), output())).toBeNull();
    expect(
      sendableOutput(task(7, "succeeded", [output()]), output({ media_type: "audio" })),
    ).toBeNull();
  });
});
