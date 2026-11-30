import { describe, expect, test } from "bun:test";

import {
  assertAgentRequestBudget,
  localAttachmentContext,
  MAX_AGENT_REQUEST_BYTES,
  stripInlineImageData,
} from "@/utils/local-content/agent-run-media";
import type { LocalContentStore } from "@/utils/local-content/store";

describe("Agent 多模态请求预算", () => {
  test("超过聚合上限时明确失败，不截断图片列表", () => {
    const image = "x".repeat(MAX_AGENT_REQUEST_BYTES);
    expect(() => assertAgentRequestBudget({ images: [image, "second-image"] })).toThrow(
      "超过 15 MiB 上限",
    );
  });

  test("预算内请求正常通过", () => {
    expect(() =>
      assertAgentRequestBudget({
        system: "system",
        messages: [{ role: "user", content: "hello" }],
        images: ["data:image/jpeg;base64,AA=="],
      }),
    ).not.toThrow();
  });

  test("旧检查点里的内嵌图片数据会被替换成占位文本", () => {
    expect(
      stripInlineImageData({
        role: "user",
        content: [{ type: "image", data: "data:image/jpeg;base64,AAAA" }],
      }),
    ).toEqual({
      role: "user",
      content: [{ type: "image", data: "[图片内容已从运行检查点省略]" }],
    });
  });

  test("9 张图片和 3 个文档全部进入上下文", async () => {
    const attachments = [
      ...Array.from({ length: 9 }, (_, index) => ({ asset_id: `image-${index}` })),
      ...Array.from({ length: 3 }, (_, index) => ({
        asset_id: `document-${index}`,
        name: `文档 ${index}`,
      })),
    ];
    const files = new Map<string, Blob>([
      ...attachments
        .slice(0, 9)
        .map(
          (item, index) =>
            [item.asset_id, new Blob([`image-${index}`], { type: "image/png" })] as const,
        ),
      ...attachments
        .slice(9)
        .map(
          (item, index) =>
            [item.asset_id, new Blob([`document-${index}`], { type: "text/plain" })] as const,
        ),
    ]);
    const store = {
      readFile: async (id: string) => files.get(id),
    } as LocalContentStore;
    let encoded = 0;
    const context = await localAttachmentContext(store, attachments, {
      encodeImage: async () => {
        encoded += 1;
        return "data:image/jpeg;base64,AA==";
      },
    });

    expect(encoded).toBe(9);
    expect(context.images).toHaveLength(9);
    expect(context.documents).toHaveLength(3);
    expect(context.attachmentIds).toHaveLength(12);
    expect(context.documents.join("\n")).toContain("document-2");
  });

  test("超过 9 张图片、3 个文档或合计 12 个时明确拒绝", async () => {
    const store = {
      readFile: async (id: string) =>
        new Blob([id], {
          type: id.startsWith("image") ? "image/png" : "text/plain",
        }),
    } as LocalContentStore;
    const encodeImage = async () => "data:image/jpeg;base64,AA==";
    const images = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ asset_id: `image-${index}` }));
    const documents = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ asset_id: `document-${index}` }));

    const tooManyImages = [...images(10), ...documents(2)];
    await expect(localAttachmentContext(store, tooManyImages, { encodeImage })).rejects.toThrow(
      "图片附件最多 9 张",
    );

    const tooManyDocuments = [...images(8), ...documents(4)];
    await expect(localAttachmentContext(store, tooManyDocuments, { encodeImage })).rejects.toThrow(
      "文本附件最多 3 个",
    );

    const tooManyTotal = [...images(9), ...documents(4)];
    await expect(localAttachmentContext(store, tooManyTotal, { encodeImage })).rejects.toThrow(
      "合计最多 12 个",
    );
  });
});
