import { describe, expect, test } from "bun:test";

import { executeInspectImage } from "@/utils/local-content/agent-tools-image";
import { MAX_LOCAL_IMAGE_DATA_URL_BYTES } from "@/utils/local-content/agent-tools-media";
import type { LocalContentStore } from "@/utils/local-content/store";
import { MemoryLocalContentStore } from "./memory-store";

const seed = async () => {
  const store = new MemoryLocalContentStore();
  await store.putFile("1", new Blob(["source-full-image"], { type: "image/png" }));
  await store.put("canvas-projects", "c1", {
    id: "c1",
    payload_json: {
      nodes: [
        {
          id: "n1",
          data: { kind: "image", assetId: "1", src: "local-asset:1" },
        },
      ],
      edges: [],
    },
  });
  return {
    store,
    context: {
      store: store as unknown as LocalContentStore,
      runId: "run-image",
      canvasId: "c1",
      mode: "all",
      readNodes: new Set<string>(),
    },
  };
};

describe("本地图片查看工具", () => {
  test("返回缩略图而不是原始文件 base64，原图保持不变", async () => {
    const { store, context } = await seed();
    const result = await executeInspectImage(
      context,
      { nodeIds: ["n1"] },
      async () => "data:image/jpeg;base64,thumb",
    );
    expect(result.images).toEqual(["data:image/jpeg;base64,thumb"]);
    expect(await store.readFile("1")).toMatchObject({ size: 17, type: "image/png" });
  });

  test("缩略图超过单图预算时明确失败，不静默漏图", async () => {
    const { context } = await seed();
    await expect(
      executeInspectImage(
        context,
        { nodeIds: ["n1"] },
        async () => `data:image/jpeg;base64,${"A".repeat(MAX_LOCAL_IMAGE_DATA_URL_BYTES + 1)}`,
      ),
    ).rejects.toMatchObject({ status: 413, code: 59014 });
  });
});
