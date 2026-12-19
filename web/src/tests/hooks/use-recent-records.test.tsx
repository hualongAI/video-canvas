import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { useEffect } from "react";

import type { ConversationDto, RecordDto } from "@/api/conversation/type";
import type {
  pickRecentConversation as PickRecentConversationType,
  useRecentRecords as UseRecentRecordsType,
} from "@/hooks/use-recent-records";
import type { RecordsEntry } from "@/store/conversation-records";
import { useConversationRecordsStore } from "@/store/conversation-records";
import { useConversationsStore } from "@/store/conversations";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

// bun 的 mock.module 对整个测试进程生效，换掉 store 模块会让别的测试文件拿到假的 store；
// 这里直接给真 store 写状态，只把 load 换成计数实现，用完还原。
let conversationLoads = 0;
let recordLoads: string[] = [];
const originalConversationLoad = useConversationsStore.getState().load;
const originalRecordsLoad = useConversationRecordsStore.getState().load;

let dom: DomEnv;
let useRecentRecords: typeof UseRecentRecordsType;
let pickRecentConversation: typeof PickRecentConversationType;

beforeAll(async () => {
  dom = await installDom();
  ({ useRecentRecords, pickRecentConversation } = await import("@/hooks/use-recent-records"));
});

beforeEach(() => {
  conversationLoads = 0;
  recordLoads = [];
  useConversationsStore.setState({
    items: [],
    status: "ready",
    load: async () => {
      conversationLoads += 1;
    },
  });
  useConversationRecordsStore.setState({
    byId: {},
    load: async (conversationId) => {
      recordLoads.push(conversationId);
    },
  });
});

afterAll(() => {
  useConversationsStore.setState({ load: originalConversationLoad });
  useConversationRecordsStore.setState({ load: originalRecordsLoad });
  dom.restore();
});

const conversation = (
  id: string,
  lastRecordAt: string | null,
  createdAt = "2026-12-01T00:00:00Z",
): ConversationDto => ({
  id,
  title: id,
  recordCount: 1,
  lastRecordAt,
  active: false,
  createdAt,
});

const record = (id: string, conversationId = "c1"): RecordDto => ({
  id,
  conversationId,
  kind: "image",
  modelId: "m",
  prompt: id,
  input: {},
  count: 1,
  tasks: [null],
  submitErrors: [],
  quoteCredits: 0,
  createdAt: "2026-12-01T00:00:00Z",
});

const entry = (items: RecordDto[], status: RecordsEntry["status"] = "ready"): RecordsEntry => ({
  items,
  next: null,
  status,
  loadingMore: false,
});

const renderProbe = async (limit?: number) => {
  const current: { value: ReturnType<typeof useRecentRecords> | null } = { value: null };

  function Probe() {
    const result = useRecentRecords(limit);
    useEffect(() => {
      current.value = result;
    });
    return null;
  }

  const mounted = await dom.mount(<Probe />);
  await dom.flush();
  return { current, mounted };
};

describe("pickRecentConversation", () => {
  test("空列表返回 null", () => {
    expect(pickRecentConversation([])).toBeNull();
  });

  test("按最近记录时间倒序；没有记录的排后面，再按创建时间倒序", () => {
    const older = conversation("older", "2026-12-01T08:00:00Z", "2026-12-01T07:00:00Z");
    const latest = conversation("latest", "2026-12-01T10:00:00Z", "2026-11-30T07:00:00Z");
    const emptyOlder = conversation("empty-older", null, "2026-12-01T09:00:00Z");
    const emptyLatest = conversation("empty-latest", null, "2026-12-01T11:00:00Z");

    expect(pickRecentConversation([older, emptyOlder, latest, emptyLatest])?.id).toBe("latest");
    expect(pickRecentConversation([emptyOlder, emptyLatest])?.id).toBe("empty-latest");
  });
});

describe("useRecentRecords", () => {
  test("没有对话时两条 load 都不越界，返回空记录和 null 对话", async () => {
    const { current, mounted } = await renderProbe();

    expect(conversationLoads).toBe(1);
    expect(recordLoads).toEqual([]);
    expect(current.value).toEqual({
      records: [],
      conversationId: null,
      status: "ready",
    });

    await mounted.unmount();
  });

  test("聚合最近几段对话的记录并按最新在前返回；conversationId 仍是最最近那段", async () => {
    useConversationsStore.setState({
      items: [
        conversation("older", "2026-12-01T08:00:00Z"),
        conversation("latest", "2026-12-01T10:00:00Z"),
      ],
    });
    useConversationRecordsStore.setState({
      byId: {
        latest: entry([record("r1", "latest"), record("r2", "latest"), record("r3", "latest")]),
        older: entry([{ ...record("old", "older"), createdAt: "2026-11-30T00:00:00Z" }]),
      },
    });

    const { current, mounted } = await renderProbe();

    expect(recordLoads).toEqual(["latest", "older"]);
    expect(current.value?.conversationId).toBe("latest");
    expect(current.value?.records.map((item) => item.id)).toEqual(["r3", "r2", "r1", "old"]);
    expect(current.value?.status).toBe("ready");

    await mounted.unmount();
  });

  test("没有记录的对话不加载", async () => {
    useConversationsStore.setState({
      items: [
        conversation("empty", null),
        { ...conversation("few", "2026-12-01T10:00:00Z"), recordCount: 0 },
        conversation("c1", "2026-12-01T09:00:00Z"),
      ],
    });
    useConversationRecordsStore.setState({ byId: {} });

    const { current, mounted } = await renderProbe();

    expect(recordLoads).toEqual(["c1"]);
    expect(current.value?.conversationId).toBe("few");
    expect(current.value?.status).toBe("loading");

    await mounted.unmount();
  });

  test("limit 截断到最新几条，仍是最新在前", async () => {
    useConversationsStore.setState({
      items: [conversation("c1", "2026-12-01T10:00:00Z")],
    });
    useConversationRecordsStore.setState({
      byId: {
        c1: entry([record("r1"), record("r2"), record("r3"), record("r4"), record("r5")]),
      },
    });

    const { current, mounted } = await renderProbe(2);

    expect(current.value?.records.map((item) => item.id)).toEqual(["r5", "r4"]);

    await mounted.unmount();
  });

  test("记录加载失败时返回 error，不保留半截记录", async () => {
    useConversationsStore.setState({
      items: [conversation("c1", "2026-12-01T10:00:00Z")],
    });
    useConversationRecordsStore.setState({ byId: { c1: entry([], "error") } });

    const { current, mounted } = await renderProbe();

    expect(recordLoads).toEqual(["c1"]);
    expect(current.value).toEqual({
      records: [],
      conversationId: "c1",
      status: "error",
    });

    await mounted.unmount();
  });
});
