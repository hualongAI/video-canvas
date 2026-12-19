import { describe, expect, test } from "bun:test";

import type { CatalogSyncModelSummary } from "@/api/admin/ai/type";
import {
  catalogSyncActionLabel,
  catalogSyncChanges,
  catalogSyncHasChanges,
  catalogSyncIssue,
  catalogSyncStatusLabel,
} from "@/utils/admin/catalog-sync";

const summary = (patch: Partial<CatalogSyncModelSummary> = {}): CatalogSyncModelSummary => ({
  label: "视频模型",
  enabled: false,
  sort: 10,
  plugin: "new-api-video",
  plugin_version: "3.0.0",
  upstream_model: "video-a",
  ops: ["t2v"],
  param_names: ["duration"],
  ...patch,
});

describe("目录同步展示逻辑", () => {
  test("动作与执行状态有中文标签，未知值原样展示", () => {
    expect(catalogSyncActionLabel("create")).toBe("新增");
    expect(catalogSyncActionLabel("update")).toBe("更新");
    expect(catalogSyncActionLabel("unchanged")).toBe("未变化");
    expect(catalogSyncActionLabel("skipped")).toBe("跳过");
    expect(catalogSyncActionLabel("future")).toBe("future");
    expect(catalogSyncStatusLabel("applied")).toBe("已应用");
    expect(catalogSyncStatusLabel("restored")).toBe("已恢复");
    expect(catalogSyncStatusLabel("deleted")).toBe("已删除");
    expect(catalogSyncStatusLabel("skipped")).toBe("已跳过");
  });

  test("新建模型展示目标摘要，生成方式翻成中文", () => {
    const changes = catalogSyncChanges(
      undefined,
      summary({
        label: "Grok 视频",
        ops: ["edit", "extend", "upscale"],
        param_names: ["resolution", "duration"],
      }),
    );
    expect(changes).toContainEqual({
      field: "label",
      label: "展示名",
      before: "",
      after: "Grok 视频",
    });
    expect(changes).toContainEqual({
      field: "ops",
      label: "生成方式",
      before: "",
      after: "视频编辑、视频延展、视频超分",
    });
    expect(changes).toContainEqual({
      field: "params",
      label: "参数",
      before: "",
      after: "resolution、duration",
    });
  });

  test("更新模型只列实际变化的字段", () => {
    const before = summary({ ops: ["t2v"], param_names: ["duration"] });
    const after = summary({
      enabled: true,
      plugin_version: "3.0.1",
      ops: ["t2v", "edit"],
      param_names: ["duration", "resolution"],
    });
    const changes = catalogSyncChanges(before, after);
    expect(changes).toEqual([
      { field: "enabled", label: "启用状态", before: "未启用", after: "已启用" },
      { field: "plugin_version", label: "协议版本", before: "3.0.0", after: "3.0.1" },
      {
        field: "ops",
        label: "生成方式",
        before: "文生视频",
        after: "文生视频、视频编辑",
      },
      {
        field: "params",
        label: "参数",
        before: "duration",
        after: "duration、resolution",
      },
    ]);
  });

  test("是否可应用与脱敏 issue 文案", () => {
    expect(catalogSyncHasChanges({ create: 1, update: 0, unchanged: 2, skipped: 0 })).toBe(true);
    expect(catalogSyncHasChanges({ create: 0, update: 1, unchanged: 0, skipped: 0 })).toBe(true);
    expect(catalogSyncHasChanges({ create: 0, update: 0, unchanged: 2, skipped: 1 })).toBe(false);
    expect(catalogSyncIssue({ issue: "  同名模型不是视频类型  " })).toBe("同名模型不是视频类型");
    expect(catalogSyncIssue({})).toBe("");
  });
});
