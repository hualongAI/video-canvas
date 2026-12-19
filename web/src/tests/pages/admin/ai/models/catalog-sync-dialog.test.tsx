import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import type {
  CatalogSyncApplyResult,
  CatalogSyncPreview,
  CatalogSyncRollbackResult,
  ChannelOption,
} from "@/api/admin/ai/type";
import type { CatalogSyncDialog as CatalogSyncDialogType } from "@/pages/admin/ai/models/catalog-sync-dialog";
import { installDom, type DomEnv } from "@/tests/helpers/dom";
import { ApiError } from "@/utils/requests/request";
import service from "@/utils/requests/service";

let CatalogSyncDialog: typeof CatalogSyncDialogType;

const channel = (): ChannelOption => ({
  key: "main",
  name: "主渠道",
  base_url: "https://gw.example.com",
  headers: {},
  rate_limit: null,
  sort: 1,
  enabled: true,
  secret_set: true,
  secret_key_set: false,
  updated_by: 1,
  updated_at: "2026-12-18T00:00:00Z",
  created_at: "2026-12-18T00:00:00Z",
  health: { tone: "ok", label: "可用", reason: "" },
});

const preview = (kind: CatalogSyncPreview["kind"] = "video"): CatalogSyncPreview => ({
  token: "preview-token-secret",
  expires_at: "2026-12-18T12:00:00Z",
  channel: "main",
  kind,
  catalog_revision: 5,
  summary: { create: 1, update: 1, unchanged: 1, skipped: 1 },
  models: [
    {
      action: "create",
      key: "grok-imagine-video",
      upstream_model: "grok-imagine-video",
      display_name: "Grok 视频",
      after: {
        label: "Grok 视频",
        enabled: false,
        sort: 10,
        plugin: "new-api-video",
        plugin_version: "3.0.0",
        upstream_model: "grok-imagine-video",
        ops: ["edit", "extend"],
        param_names: ["resolution"],
      },
    },
    {
      action: "update",
      key: "existing-video",
      upstream_model: "video-b",
      before: {
        label: "已有视频",
        enabled: true,
        sort: 20,
        plugin: "new-api-video",
        plugin_version: "3.0.0",
        upstream_model: "video-b",
        ops: ["t2v"],
        param_names: ["duration"],
      },
      after: {
        label: "已有视频",
        enabled: true,
        sort: 20,
        plugin: "new-api-video",
        plugin_version: "3.0.0",
        upstream_model: "video-b",
        ops: ["t2v", "edit"],
        param_names: ["duration", "resolution"],
      },
    },
    {
      action: "unchanged",
      key: "same-video",
      upstream_model: "same-video",
    },
    {
      action: "skipped",
      key: "not-video",
      upstream_model: "not-video",
      issue: "同名上游模型不是视频类型，拒绝覆盖",
    },
  ],
});

const applyResult = (): CatalogSyncApplyResult => ({
  applied: 2,
  created: 1,
  updated: 1,
  skipped: 0,
  catalog_revision: 5,
  models: [
    {
      action: "create",
      key: "grok-imagine-video",
      upstream_model: "grok-imagine-video",
      status: "applied",
    },
    {
      action: "update",
      key: "existing-video",
      upstream_model: "video-b",
      status: "applied",
    },
  ],
});

const rollbackResult = (): CatalogSyncRollbackResult => ({
  restored: 1,
  deleted: 1,
  skipped: 0,
  models: [
    {
      action: "create",
      key: "grok-imagine-video",
      upstream_model: "grok-imagine-video",
      status: "deleted",
    },
    {
      action: "update",
      key: "existing-video",
      upstream_model: "video-b",
      status: "restored",
    },
  ],
});

describe("CatalogSyncDialog 从主站同步视频或图片模型", () => {
  let dom: DomEnv;
  let post: ReturnType<typeof spyOn>;
  let calls: Array<{ url: string; body: unknown }>;
  let failPreview: boolean;
  let failApply: boolean;
  let failRollback: boolean;
  let loseApplyResponse: boolean;
  let loseRollbackResponse: boolean;

  beforeAll(async () => {
    dom = await installDom();
    CatalogSyncDialog = (await import("@/pages/admin/ai/models/catalog-sync-dialog"))
      .CatalogSyncDialog;
  });
  afterAll(() => dom.restore());

  beforeEach(() => {
    calls = [];
    failPreview = false;
    failApply = false;
    failRollback = false;
    loseApplyResponse = false;
    loseRollbackResponse = false;
    post = spyOn(service, "post").mockImplementation((async (url: string, body: unknown) => {
      calls.push({ url, body });
      if (url.endsWith("/preview")) {
        if (failPreview) throw new Error("渠道 main 不存在，请重新预览");
        return preview((body as { kind?: "video" | "image" }).kind ?? "video");
      }
      if (url.endsWith("/apply")) {
        if (loseApplyResponse) {
          loseApplyResponse = false;
          throw new ApiError("网络异常，请检查后端服务", "NETWORK_ERROR", 0);
        }
        if (failApply) throw new Error("目录同步 token 已过期，请重新预览");
        return applyResult();
      }
      if (url.endsWith("/rollback")) {
        if (loseRollbackResponse) {
          loseRollbackResponse = false;
          throw new ApiError("网络异常，请检查后端服务", "NETWORK_ERROR", 0);
        }
        if (failRollback) throw new Error("模型在同步后已被修改，拒绝覆盖");
        return rollbackResult();
      }
      throw new Error(`unexpected ${url}`);
    }) as never);
  });
  afterEach(() => post.mockRestore());

  const dialog = () => dom.win.document.querySelector<HTMLElement>('[data-slot="dialog-content"]');
  const dialogText = () => dialog()?.textContent ?? "";
  const footerButton = (text: string) =>
    [
      ...(dialog()?.querySelectorAll<HTMLButtonElement>('[data-slot="dialog-footer"] button') ??
        []),
    ].find((button) => button.textContent?.includes(text));

  const mount = (onClose = () => {}, onSynced = () => {}) =>
    dom.mount(<CatalogSyncDialog open channel={channel()} onClose={onClose} onSynced={onSynced} />);

  test("打开不自动预览；预览后展示差异，确认才应用，应用后可回滚并刷新列表", async () => {
    let closed = 0;
    let synced = 0;
    const mounted = await mount(
      () => {
        closed += 1;
      },
      () => {
        synced += 1;
      },
    );
    try {
      expect(calls).toEqual([]);
      expect(dialogText()).toContain("主渠道");
      expect(dialogText()).toContain("main");
      expect(dialogText()).toContain("新模型先以未启用创建");
      expect(dialog()?.querySelector('[role="switch"]')).toBeNull();

      await dom.click(footerButton("预览差异"));
      await dom.flush();
      expect(calls).toEqual([
        {
          url: "/admin/ai/models/catalog-sync/preview",
          body: { channel: "main", kind: "video" },
        },
      ]);
      const text = dialogText();
      expect(text).toContain("新增");
      expect(text).toContain("更新");
      expect(text).toContain("未变化");
      expect(text).toContain("跳过");
      expect(text).toContain("grok-imagine-video");
      expect(text).toContain("Grok 视频");
      expect(text).toContain("视频编辑、视频延展");
      expect(text).toContain("resolution");
      expect(text).toContain("同名上游模型不是视频类型，拒绝覆盖");
      expect(text).toContain("视频编辑");
      expect(text).not.toContain("preview-token-secret");
      expect(calls).toHaveLength(1);

      await dom.click(footerButton("确认应用"));
      await dom.flush();
      expect(calls[1]).toEqual({
        url: "/admin/ai/models/catalog-sync/apply",
        body: { token: "preview-token-secret", confirm: true },
      });
      expect(synced).toBe(1);
      expect(dialogText()).toContain("同步已应用");
      expect(dialogText()).toContain("已应用 2 个");
      expect(dialogText()).toContain("新增 1");
      expect(dialogText()).toContain("模型列表已刷新");
      expect(footerButton("回滚本次同步")).toBeDefined();

      await dom.click(footerButton("回滚本次同步"));
      await dom.flush();
      expect(calls[2]).toEqual({
        url: "/admin/ai/models/catalog-sync/rollback",
        body: { token: "preview-token-secret" },
      });
      expect(synced).toBe(2);
      expect(dialogText()).toContain("本次同步已回滚");
      expect(dialogText()).toContain("已恢复 1 个，删除 1 个");
      expect(footerButton("回滚本次同步")).toBeUndefined();

      await dom.click(footerButton("关闭"));
      expect(closed).toBe(1);
    } finally {
      await mounted.unmount();
    }
  });

  test("预览请求带 channel 与 kind，弹窗不提供未生效的启用开关", async () => {
    const mounted = await mount();
    try {
      expect(dialog()?.querySelector('[role="switch"]')).toBeNull();
      await dom.click(footerButton("预览差异"));
      await dom.flush();
      expect(calls[0]).toEqual({
        url: "/admin/ai/models/catalog-sync/preview",
        body: { channel: "main", kind: "video" },
      });
    } finally {
      await mounted.unmount();
    }
  });

  test("可切换图片模型；预览后类型开关锁定并展示图片文案", async () => {
    const mounted = await mount();
    try {
      const kindButton = (text: string) =>
        [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((button) =>
          button.textContent?.includes(text),
        );
      expect(dialogText()).toContain("从主站同步视频模型");
      await dom.click(kindButton("图片模型"));
      await dom.flush();
      expect(dialogText()).toContain("从主站同步图片模型");
      expect(dialogText()).toContain("拉取主站图片目录");

      await dom.click(footerButton("预览差异"));
      await dom.flush();
      expect(calls[0]).toEqual({
        url: "/admin/ai/models/catalog-sync/preview",
        body: { channel: "main", kind: "image" },
      });
      expect(dialogText()).toContain("从主站同步图片模型");
      expect(kindButton("视频模型")?.disabled).toBe(true);
      expect(kindButton("图片模型")?.disabled).toBe(true);
    } finally {
      await mounted.unmount();
    }
  });

  test("应用失败显示后端脱敏错误并要求重新预览，不刷新列表", async () => {
    failApply = true;
    let synced = 0;
    const mounted = await mount(undefined, () => {
      synced += 1;
    });
    try {
      await dom.click(footerButton("预览差异"));
      await dom.flush();
      await dom.click(footerButton("确认应用"));
      await dom.flush();
      expect(synced).toBe(0);
      expect(dialogText()).toContain("应用失败");
      expect(dialogText()).toContain("目录同步 token 已过期，请重新预览");
      expect(dialogText()).toContain("确认令牌可能已过期或已使用");
      expect(footerButton("确认应用")).toBeUndefined();
      expect(footerButton("重新预览")).toBeDefined();
      expect(dialogText()).not.toContain("preview-token-secret");

      await dom.click(footerButton("重新预览"));
      await dom.flush();
      expect(calls.at(-1)?.url).toBe("/admin/ai/models/catalog-sync/preview");
      expect(dialogText()).not.toContain("应用失败");
    } finally {
      await mounted.unmount();
    }
  });

  test("应用响应丢失后保留确认按钮，重试同一 token 幂等恢复为已应用", async () => {
    loseApplyResponse = true;
    let synced = 0;
    const mounted = await mount(undefined, () => {
      synced += 1;
    });
    try {
      await dom.click(footerButton("预览差异"));
      await dom.flush();
      await dom.click(footerButton("确认应用"));
      await dom.flush();
      expect(synced).toBe(0);
      expect(dialogText()).toContain("应用失败");
      expect(dialogText()).toContain("如果请求已提交但响应丢失，可直接重试");
      expect(footerButton("确认应用")).toBeDefined();
      expect(footerButton("重新预览")).toBeDefined();

      await dom.click(footerButton("确认应用"));
      await dom.flush();
      expect(synced).toBe(1);
      expect(calls.filter((call) => call.url.endsWith("/apply"))).toEqual([
        {
          url: "/admin/ai/models/catalog-sync/apply",
          body: { token: "preview-token-secret", confirm: true },
        },
        {
          url: "/admin/ai/models/catalog-sync/apply",
          body: { token: "preview-token-secret", confirm: true },
        },
      ]);
      expect(dialogText()).toContain("同步已应用");
      expect(footerButton("回滚本次同步")).toBeDefined();
    } finally {
      await mounted.unmount();
    }
  });

  test("预览失败提示后端原因；回滚失败显示脱敏错误并保留重试", async () => {
    failPreview = true;
    const first = await mount();
    try {
      await dom.click(footerButton("预览差异"));
      await dom.flush();
      expect(dialogText()).toContain("预览失败");
      expect(dialogText()).toContain("渠道 main 不存在，请重新预览");
      expect(footerButton("重新预览")).toBeDefined();
      failPreview = false;
      await dom.click(footerButton("重新预览"));
      await dom.flush();
      expect(dialogText()).not.toContain("预览失败");
    } finally {
      await first.unmount();
    }

    failPreview = false;
    failRollback = true;
    let synced = 0;
    const second = await mount(undefined, () => {
      synced += 1;
    });
    try {
      await dom.click(footerButton("预览差异"));
      await dom.flush();
      await dom.click(footerButton("确认应用"));
      await dom.flush();
      await dom.click(footerButton("回滚本次同步"));
      await dom.flush();
      expect(synced).toBe(1);
      expect(dialogText()).toContain("回滚失败");
      expect(dialogText()).toContain("模型在同步后已被修改，拒绝覆盖");
      expect(footerButton("回滚本次同步")).toBeDefined();
      expect(dialogText()).not.toContain("preview-token-secret");
    } finally {
      await second.unmount();
    }
  });

  test("回滚响应丢失后允许重试同一 token，并恢复为已回滚", async () => {
    loseRollbackResponse = true;
    let synced = 0;
    const mounted = await mount(undefined, () => {
      synced += 1;
    });
    try {
      await dom.click(footerButton("预览差异"));
      await dom.flush();
      await dom.click(footerButton("确认应用"));
      await dom.flush();
      await dom.click(footerButton("回滚本次同步"));
      await dom.flush();
      expect(synced).toBe(1);
      expect(dialogText()).toContain("回滚失败");
      expect(dialogText()).toContain("后端会返回同一回滚结果");
      expect(footerButton("回滚本次同步")).toBeDefined();

      await dom.click(footerButton("回滚本次同步"));
      await dom.flush();
      expect(synced).toBe(2);
      expect(calls.filter((call) => call.url.endsWith("/rollback"))).toHaveLength(2);
      expect(dialogText()).toContain("本次同步已回滚");
      expect(footerButton("回滚本次同步")).toBeUndefined();
    } finally {
      await mounted.unmount();
    }
  });
});
