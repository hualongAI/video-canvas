import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { applyCatalogSync, previewCatalogSync, rollbackCatalogSync } from "@/api/admin/ai";
import service from "@/utils/requests/service";

const preview = {
  token: "preview-token",
  expires_at: "2026-12-18T12:00:00Z",
  channel: "main",
  kind: "video",
  catalog_revision: 5,
  summary: { create: 1, update: 2, unchanged: 3, skipped: 4 },
  models: [],
};

describe("目录同步 API 封装", () => {
  let post: ReturnType<typeof spyOn>;
  beforeEach(() => {
    post = spyOn(service, "post");
  });
  afterEach(() => {
    post.mockRestore();
  });

  test("预览：POST preview，默认按视频类型发送 channel 与 kind", async () => {
    post.mockResolvedValue(preview);
    const result = await previewCatalogSync("main");
    expect(post).toHaveBeenCalledWith("/admin/ai/models/catalog-sync/preview", {
      channel: "main",
      kind: "video",
    });
    expect(result).toMatchObject({
      token: "preview-token",
      channel: "main",
      kind: "video",
      summary: preview.summary,
    });
  });

  test("预览：图片目录发送 kind=image，响应缺失 kind 时沿用请求类型", async () => {
    post.mockResolvedValue({ ...preview, kind: undefined });
    const result = await previewCatalogSync("main", "image");
    expect(post).toHaveBeenCalledWith("/admin/ai/models/catalog-sync/preview", {
      channel: "main",
      kind: "image",
    });
    expect(result.kind).toBe("image");
  });

  test("应用：必须带 confirm: true，计数缺失时补零", async () => {
    post.mockResolvedValue({
      applied: 2,
      created: 1,
      updated: 1,
      skipped: 0,
      catalog_revision: 5,
      models: [],
    });
    const result = await applyCatalogSync("confirm-token");
    expect(post).toHaveBeenCalledWith("/admin/ai/models/catalog-sync/apply", {
      token: "confirm-token",
      confirm: true,
    });
    expect(result).toMatchObject({ applied: 2, created: 1, updated: 1 });

    post.mockResolvedValue(null);
    expect(await applyCatalogSync("confirm-token")).toEqual({
      applied: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      catalog_revision: 0,
      models: [],
    });
  });

  test("回滚：POST rollback，body 只带 token", async () => {
    post.mockResolvedValue({ restored: 1, deleted: 2, skipped: 3, models: [] });
    const result = await rollbackCatalogSync("rollback-token");
    expect(post).toHaveBeenCalledWith("/admin/ai/models/catalog-sync/rollback", {
      token: "rollback-token",
    });
    expect(result).toEqual({ restored: 1, deleted: 2, skipped: 3, models: [] });

    post.mockResolvedValue(null);
    expect(await rollbackCatalogSync("rollback-token")).toEqual({
      restored: 0,
      deleted: 0,
      skipped: 0,
      models: [],
    });
  });
});
