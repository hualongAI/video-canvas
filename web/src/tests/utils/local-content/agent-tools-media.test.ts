import { describe, expect, test } from "bun:test";

import {
  MAX_LOCAL_AGENT_IMAGES_BYTES,
  MAX_LOCAL_IMAGE_DATA_URL_BYTES,
  MAX_LOCAL_TOOL_IMAGES_BYTES,
  fitWithin,
  packLocalImageDataUrls,
  utf8Bytes,
} from "@/utils/local-content/agent-tools-media";

describe("Agent 图片附件预算", () => {
  test("单次和总轮次预算低于后端请求上限", () => {
    expect(MAX_LOCAL_TOOL_IMAGES_BYTES).toBeLessThan(16 << 20);
    expect(MAX_LOCAL_AGENT_IMAGES_BYTES).toBeLessThan(128 << 20);
  });

  test("缩略图保持比例且最长边不超过 1024", () => {
    expect(fitWithin(4096, 2048)).toEqual({ width: 1024, height: 512 });
    expect(fitWithin(300, 600)).toEqual({ width: 300, height: 600 });
  });

  test("超单图或聚合预算时明确失败", () => {
    const small = `data:image/jpeg;base64,${"A".repeat(1000)}`;
    const overLimit = `data:image/jpeg;base64,${"B".repeat(MAX_LOCAL_IMAGE_DATA_URL_BYTES + 1)}`;
    expect(() => packLocalImageDataUrls([small, overLimit, small])).toThrow("第 2 张图片");

    const medium = `data:image/jpeg;base64,${"C".repeat(1_000_000)}`;
    expect(() => packLocalImageDataUrls([medium, medium], 1_500_000)).toThrow("累计超过");
    expect(packLocalImageDataUrls([medium], 1_500_000)).toEqual([medium]);
    expect(utf8Bytes(medium)).toBeLessThan(1_500_000);
  });
});
