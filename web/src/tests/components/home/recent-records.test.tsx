import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MemoryRouter } from "react-router";

import type { RecentRecords as RecentRecordsType } from "@/components/home/recent-records";
import { useConversationRecordsStore } from "@/store/conversation-records";
import { useConversationsStore } from "@/store/conversations";
import { useTasksStore } from "@/store/tasks";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

/** 拦住底层 GET，让真 store 走完整加载流程 */
const service = (await import("@/utils/requests/service")).default;
const backendConversation = {
  id: "c1",
  title: "海边",
  record_count: 3,
  last_record_at: "2026-12-01T10:00:00Z",
  active: false,
  created_at: "2026-12-01T09:00:00Z",
};
const secondConversation = {
  id: "c2",
  title: "山脉",
  record_count: 1,
  last_record_at: "2026-12-01T10:04:00Z",
  active: false,
  created_at: "2026-12-01T09:30:00Z",
};
const backendRecord = (
  id: string,
  conversationId = "c1",
  kind: "image" | "video" = "image",
  createdAt = "2026-12-01T10:00:00Z",
  count = 1,
) => ({
  id,
  conversation_id: conversationId,
  kind,
  model_id: "m",
  prompt: `提示词-${id}`,
  input: {},
  count,
  tasks: null,
  submit_errors: null,
  quote_credits: 0,
  created_at: createdAt,
});

let withRecords = true;
let withSecondConversation = false;
let recordCounts: Record<string, number> = {};
const getSpy = spyOn(service, "get").mockImplementation((async (url: string) => {
  if (url === "/conversations") {
    if (!withRecords) return [];
    return withSecondConversation
      ? [backendConversation, secondConversation]
      : [backendConversation];
  }
  if (url === "/conversations/c1/records") {
    return {
      items: [
        backendRecord("r1", "c1", "image", "2026-12-01T10:03:00Z", recordCounts.r1 ?? 1),
        backendRecord("r2", "c1", "video", "2026-12-01T10:02:00Z", recordCounts.r2 ?? 1),
        backendRecord("r3", "c1", "image", "2026-12-01T10:01:00Z", recordCounts.r3 ?? 1),
      ],
      next: null,
    };
  }
  if (url === "/conversations/c2/records") {
    return {
      items: [backendRecord("r4", "c2", "image", "2026-12-01T10:04:00Z")],
      next: null,
    };
  }
  return [];
}) as never);

let dom: DomEnv;
let RecentRecords: typeof RecentRecordsType;

beforeAll(async () => {
  dom = await installDom();
  RecentRecords = (await import("@/components/home/recent-records")).RecentRecords;
});

beforeEach(() => {
  withRecords = true;
  withSecondConversation = false;
  recordCounts = {};
  useConversationsStore.setState({ items: [], status: "idle" });
  useConversationRecordsStore.setState({ byId: {} });
  useTasksStore.setState({ tasks: {} });
});

afterAll(() => {
  getSpy.mockRestore();
  dom.restore();
});

const render = async (filter: "all" | "video" | "image" = "all") => {
  const mounted = await dom.mount(
    <MemoryRouter>
      <RecentRecords filter={filter} />
    </MemoryRouter>,
  );
  await dom.flush();
  await dom.flush();
  const html = mounted.container.innerHTML;
  await mounted.unmount();
  mounted.container.remove();
  return html;
};

describe("RecentRecords", () => {
  test("没有对话时渲染空状态", async () => {
    withRecords = false;

    const html = await render();

    expect(html).toContain('data-slot="work-wall-empty"');
    expect(html).toContain("还没有作品，在下方描述一个画面试试");
    expect(html).not.toContain('data-slot="work-card"');
  });

  test("空状态文案跟着筛选变化", async () => {
    withRecords = false;

    expect(await render("video")).toContain("还没有视频作品");
    expect(await render("image")).toContain("还没有图片作品");
  });

  test("有记录时渲染 3 张作品卡、提示词和作品墙容器", async () => {
    const html = await render();

    expect(html).toContain('data-slot="work-wall"');
    expect(html.split('data-slot="work-card"').length - 1).toBe(3);
    expect(html).toContain("提示词-r1");
    expect(html).toContain("提示词-r2");
    expect(html).toContain("提示词-r3");
    expect(html).not.toContain("最近生成");
  });

  test("filter=video 时图片记录不出现", async () => {
    const html = await render("video");

    expect(html.split('data-slot="work-card"').length - 1).toBe(1);
    expect(html).toContain("提示词-r2");
    expect(html).not.toContain("提示词-r1");
    expect(html).not.toContain("提示词-r3");
  });

  test("一条记录有多个结果时按结果格拆成多张卡", async () => {
    recordCounts = { r1: 2 };

    const html = await render();

    expect(html.split('data-slot="work-card"').length - 1).toBe(4);
  });

  test("跨对话聚合记录并按时间倒序铺卡", async () => {
    withSecondConversation = true;

    const html = await render();

    expect(html.split('data-slot="work-card"').length - 1).toBe(4);
    expect(html).toContain("提示词-r4");
    expect(html.indexOf("提示词-r4")).toBeLessThan(html.indexOf("提示词-r1"));
  });
});
