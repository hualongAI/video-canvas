import { describe, expect, test } from "bun:test";
import { createAssetHandler } from "@/utils/local-content/asset-routes";

/** 模拟可跨处理器实例重新打开的本机记录与文件存储。 */
function storage() {
  const records = new Map<string, unknown>();
  const files = new Map<string, Blob>();
  return {
    records,
    files,
    store: {
      async get<T>(collection: string, id: string) {
        return records.get(`${collection}/${id}`) as T | undefined;
      },
      async put<T>(collection: string, id: string, value: T) {
        records.set(`${collection}/${id}`, structuredClone(value));
      },
      async remove(collection: string, id: string) {
        records.delete(`${collection}/${id}`);
      },
      async list<T>(collection: string) {
        return [...records.entries()]
          .filter(([key]) => key.startsWith(`${collection}/`))
          .map(([key, value]) => ({ id: key.slice(collection.length + 1), value: value as T }));
      },
      async putFile(id: string, blob: Blob, metadata?: { fileName?: string }) {
        files.set(id, blob);
        return {
          id,
          mimeType: blob.type,
          byteSize: blob.size,
          fileName: metadata?.fileName ?? "",
          createdAt: "2026-11-30T00:00:00.000Z",
        };
      },
      async readFile(id: string) {
        return files.get(id);
      },
      async deleteFile(id: string) {
        files.delete(id);
      },
      async fileUrl(id: string) {
        return `blob:local-${id}`;
      },
    },
  };
}

describe("素材完全保存在本机", () => {
  test("本地导入文件后重新打开仍可读取，记录只含稳定文件引用", async () => {
    const data = storage();
    const handle = createAssetHandler(
      () => data.store,
      () => "101",
    );
    const form = new FormData();
    form.append("file", new File(["picture"], "test.png", { type: "image/png" }));
    const saved = await handle({ url: "/assets", method: "post", data: form });
    expect(saved?.data).toMatchObject({ id: "101", url: "local-asset:101", kind: "image" });
    expect(await data.files.get("101")?.text()).toBe("picture");
    const reopened = createAssetHandler(() => data.store);
    expect((await reopened({ url: "/assets/101", method: "get" }))?.data).toEqual(saved?.data);
  });

  test("空间不足时上传失败且没有伪造成功的素材索引", async () => {
    const data = storage();
    data.store.putFile = async () => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    };
    const form = new FormData();
    form.append("file", new File(["video"], "test.mp4", { type: "video/mp4" }));
    const handle = createAssetHandler(
      () => data.store,
      () => "102",
    );
    await expect(handle({ url: "/assets", method: "post", data: form })).rejects.toMatchObject({
      name: "QuotaExceededError",
    });
    expect(data.records.size).toBe(0);
  });

  test("文件已被清除时返回明确错误而不是失效 URL", async () => {
    const data = storage();
    await data.store.put("assets", "103", {
      id: "103",
      url: "local-asset:103",
      kind: "image",
    });
    const handle = createAssetHandler(() => data.store);
    await expect(handle({ url: "/assets/103", method: "get" })).rejects.toMatchObject({
      status: 410,
    });
  });

  test("同一素材加入资产库幂等，删除文件夹保留文件", async () => {
    const data = storage();
    const handle = createAssetHandler(
      () => data.store,
      () => "104",
    );
    const form = new FormData();
    form.append("file", new File(["picture"], "test.png", { type: "image/png" }));
    await handle({ url: "/assets", method: "post", data: form });
    await handle({ url: "/asset-folders", method: "post", data: { name: "参考" } });
    const request = {
      url: "/asset-library/items",
      method: "post" as const,
      data: { asset_id: 104, folder_id: "104" },
    };
    const first = await handle(request);
    expect(await handle(request)).toEqual(first);
    expect((await data.store.list("library")).length).toBe(1);
    expect((await handle({ url: "/asset-folders/104", method: "delete" }))?.data).toEqual({
      removed: 1,
    });
    expect(data.files.has("104")).toBe(true);
    expect((await data.store.list("library")).length).toBe(0);
  });

  test("资产库保存自定义名称，重命名只改 name 并保持文件夹归属", async () => {
    const data = storage();
    const handle = createAssetHandler(() => data.store);
    await data.store.putFile("108", new Blob(["picture"], { type: "image/png" }), {
      fileName: "original.png",
    });
    await data.store.put("assets", "108", {
      id: "108",
      url: "local-asset:108",
      kind: "image",
      mime_type: "image/png",
      file_name: "original.png",
    });

    const added = await handle({
      url: "/asset-library/items",
      method: "post",
      data: { asset_id: 108, folder_id: null, name: "  自定义名称  " },
    });
    expect(added?.data).toMatchObject({ id: "108", name: "自定义名称", folder_id: null });

    const renamed = await handle({
      url: "/asset-library/items/108/name",
      method: "patch",
      data: { name: "  新名称  " },
    });
    expect(renamed?.data).toEqual({ name: "新名称" });
    expect(await data.store.get("library", "108")).toMatchObject({
      name: "新名称",
      folder_id: null,
    });
  });

  test("从生成历史删除只移除 generated 索引，保留素材记录和文件", async () => {
    const data = storage();
    const handle = createAssetHandler(() => data.store);
    const asset = {
      id: "109",
      url: "local-asset:109",
      kind: "image",
      mime_type: "image/png",
      file_name: "generated.png",
    };
    await data.store.putFile("109", new Blob(["generated"], { type: "image/png" }), {
      fileName: "generated.png",
    });
    await data.store.put("assets", "109", asset);
    await data.store.put("generated", "109", {
      asset,
      prompt: "测试",
      model_label: "模型",
      canvas: null,
      created_at: "2026-11-30T00:00:00.000Z",
      library_item_id: null,
    });

    expect(await handle({ url: "/assets/generated/109", method: "delete" })).toEqual({
      data: null,
    });
    expect(await data.store.get("generated", "109")).toBeUndefined();
    expect(await data.store.get("assets", "109")).toEqual(asset);
    expect(data.files.has("109")).toBe(true);
  });

  test("系统未提供MIME的媒体仍保存到设备，不回退服务器上传", async () => {
    const data = storage();
    const handle = createAssetHandler(
      () => data.store,
      () => "105",
    );
    const form = new FormData();
    form.append("file", new File(["local movie"], "本地.MP4"));
    expect((await handle({ url: "/assets", method: "post", data: form }))?.data).toMatchObject({
      kind: "video",
      mime_type: "video/mp4",
      file_name: "本地.MP4",
      url: "local-asset:105",
    });
    expect(await data.files.get("105")?.text()).toBe("local movie");
  });

  test("故事和剧本文档按UTF-8保存在本机，空MIME的Markdown重开仍可读取", async () => {
    const data = storage();
    const handle = createAssetHandler(
      () => data.store,
      () => "106",
    );
    const form = new FormData();
    form.append("file", new File(["# 故事\n这是本机剧本。"], "故事.md"));
    const saved = await handle({ url: "/assets", method: "post", data: form });
    expect(saved?.data).toMatchObject({
      kind: "document",
      mime_type: "text/markdown",
      file_name: "故事.md",
      url: "local-asset:106",
    });
    expect(await data.files.get("106")?.text()).toBe("# 故事\n这是本机剧本。");
    expect(
      (await createAssetHandler(() => data.store)({ url: "/assets/106", method: "get" }))?.data,
    ).toEqual(saved?.data);
  });

  test("文档超限或不是UTF-8时拒绝保存，保留原有附件校验", async () => {
    const data = storage();
    const handle = createAssetHandler(
      () => data.store,
      () => "107",
    );
    for (const file of [
      new File(["x".repeat(200_001)], "太大.txt", { type: "text/plain" }),
      new File([new Uint8Array([0xff, 0xfe, 0xff])], "伪装.md"),
    ]) {
      const form = new FormData();
      form.append("file", file);
      await expect(handle({ url: "/assets", method: "post", data: form })).rejects.toMatchObject({
        status: 400,
      });
    }
    expect(data.records.size).toBe(0);
    expect(data.files.size).toBe(0);
  });
});
