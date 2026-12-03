import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { MemoryRouter } from "react-router";

import type { RecentRecords as RecentRecordsType } from "@/components/home/recent-records";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

// bun 的 mock.module 对整个测试进程生效：这里不替换 RecordView 和 store 模块，
// 只拦住底层 GET 喂对话和记录（后端 snake_case 形状），让真 store 的 load 走完整流程，用完还原。
const service = (await import("@/utils/requests/service")).default;
const backendConversation = {
  id: "c1",
  title: "海边",
  record_count: 3,
  last_record_at: "2026-12-01T10:00:00Z",
  active: false,
  created_at: "2026-12-01T09:00:00Z",
};
const backendRecord = (id: string) => ({
  id,
  conversation_id: "c1",
  kind: "image",
  model_id: "m",
  prompt: `提示词-${id}`,
  input: {},
  count: 1,
  tasks: null,
  submit_errors: null,
  quote_credits: 0,
  created_at: "2026-12-01T10:00:00Z",
});
let withRecords = true;
const getSpy = spyOn(service, "get").mockImplementation((async (url: string) => {
  if (url === "/conversations") return withRecords ? [backendConversation] : [];
  if (url === "/conversations/c1/records") {
    return { items: [backendRecord("r1"), backendRecord("r2"), backendRecord("r3")], next: null };
  }
  return [];
}) as never);

let dom: DomEnv;
let RecentRecords: typeof RecentRecordsType;

beforeAll(async () => {
  dom = await installDom();
  RecentRecords = (await import("@/components/home/recent-records")).RecentRecords;
});

afterAll(() => {
  getSpy.mockRestore();
  dom.restore();
});

const render = async () => {
  const mounted = await dom.mount(
    <MemoryRouter>
      <RecentRecords />
    </MemoryRouter>,
  );
  await dom.flush();
  const html = mounted.container.innerHTML;
  await mounted.unmount();
  return html;
};

describe("RecentRecords", () => {
  test("没有对话时不渲染", async () => {
    withRecords = false;
    expect(await render()).toBe("");
  });

  test("有记录时渲染标题、查看对话链接和对应数量的记录卡", async () => {
    withRecords = true;

    const html = await render();

    expect(html).toContain("最近生成");
    expect(html).toContain("查看对话");
    expect(html).toContain('href="/conversations/c1"');
    expect(html.split('data-slot="conversation-record"').length - 1).toBe(3);
    expect(html).toContain("提示词-r3");
    expect(html).toContain("提示词-r1");
  });
});
