import { describe, expect, test } from "bun:test";

import {
  executeCaptureFrame,
  executeInspectVideo,
  sampleFrameTimes,
} from "@/utils/local-content/agent-tools-video";
import type { VideoFrameExtractor } from "@/utils/local-content/agent-tools-video";
import { MAX_LOCAL_IMAGE_DATA_URL_BYTES } from "@/utils/local-content/agent-tools-media";
import type { LocalContentStore } from "@/utils/local-content/store";
import { MemoryLocalContentStore } from "./memory-store";

const videoContext = async () => {
  const store = new MemoryLocalContentStore();
  await store.putFile("11", new Blob(["video"], { type: "video/mp4" }), {
    fileName: "source.mp4",
  });
  await store.put("canvas-projects", "c1", {
    id: "c1",
    title: "视频工具",
    revision: 1,
    created_at: "2026-11-30T00:00:00.000Z",
    updated_at: "2026-11-30T00:00:00.000Z",
    payload_json: {
      nodes: [
        {
          id: "v1",
          type: "canvas",
          position: { x: 0, y: 0 },
          data: { kind: "video", label: "原视频", assetId: "11", src: "local-asset:11" },
        },
        {
          id: "n2",
          type: "canvas",
          position: { x: 800, y: 0 },
          data: { kind: "video", label: "下一镜" },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
  });
  return {
    store,
    context: {
      store: store as unknown as LocalContentStore,
      runId: "run-video",
      canvasId: "c1",
      mode: "all",
      readNodes: new Set<string>(),
    },
  };
};

const extractor: VideoFrameExtractor = async (_blob, positions) => ({
  duration: 10,
  width: 1280,
  height: 720,
  frames: positions.map((position) => ({
    at: position === "last" ? 9.95 : position === "first" ? 0 : position,
    blob: new Blob([`frame-${String(position)}`], { type: "image/jpeg" }),
  })),
});

describe("本地视频 Agent 工具", () => {
  test("采样包含首尾并限制六帧", () => {
    expect(sampleFrameTimes(10, 3)).toEqual([0, 4.975, 9.95]);
    expect(sampleFrameTimes(10, 99)).toHaveLength(6);
  });

  test("查看视频返回本地帧 data URL", async () => {
    const { context } = await videoContext();
    const result = await executeInspectVideo(context, { nodeId: "v1", count: 2 }, extractor);
    expect(result.images).toHaveLength(2);
    expect(result.content).toContain("未分析音频");
  });

  test("视频缩略图超过预算时明确失败，不静默少帧", async () => {
    const { context } = await videoContext();
    await expect(
      executeInspectVideo(
        context,
        { nodeId: "v1", count: 2 },
        extractor,
        async () => `data:image/jpeg;base64,${"A".repeat(MAX_LOCAL_IMAGE_DATA_URL_BYTES + 1)}`,
      ),
    ).rejects.toMatchObject({ status: 413, code: 59014 });
  });

  test("截帧写本地文件、创建图片节点并连接下一镜", async () => {
    const { store, context } = await videoContext();
    const result = await executeCaptureFrame(
      context,
      {
        nodeId: "v1",
        frames: [{ at: "last", connectTo: ["n2"] }, { at: 3 }],
      },
      extractor,
    );
    const data = JSON.parse(result.content) as {
      frames: Array<{ node_id: string; at: number }>;
      revision: number;
    };
    expect(data.revision).toBe(2);
    expect(data.frames).toHaveLength(2);
    expect(store.files.size).toBe(3);
    const canvas = await store.get<{ payload_json: { nodes: unknown[]; edges: unknown[] } }>(
      "canvas-projects",
      "c1",
    );
    expect(canvas?.payload_json.nodes).toHaveLength(4);
    expect(canvas?.payload_json.edges).toHaveLength(3);
  });
});
