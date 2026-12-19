import { useEffect, useMemo } from "react";

import type { ConversationDto, RecordDto } from "@/api/conversation/type";
import { useConversationRecordsStore } from "@/store/conversation-records";
import { useConversationsStore } from "@/store/conversations";

/** 最近生成的加载状态 */
export type RecentRecordsStatus = "idle" | "loading" | "ready" | "error";

/** 最近生成区块需要的数据 */
export type RecentRecordsResult = {
  /** 最近多段对话合并后的记录，最新在前，最多 limit 条 */
  records: RecordDto[];
  /** 最最近一段对话的 ID；没有对话时为 null */
  conversationId: string | null;
  /** 加载状态 */
  status: RecentRecordsStatus;
};

const timeValue = (iso: string | null): number => {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? Number.NEGATIVE_INFINITY : value;
};

const compareTimeDesc = (a: string | null, b: string | null) => {
  const left = timeValue(a);
  const right = timeValue(b);
  if (left === right) return 0;
  return right > left ? 1 : -1;
};

const compareConversations = (a: ConversationDto, b: ConversationDto) =>
  compareTimeDesc(a.lastRecordAt, b.lastRecordAt) || compareTimeDesc(a.createdAt, b.createdAt);

const clampCount = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);

/**
 * 从对话列表里挑最近一段：按最近记录时间倒序，没有记录的排后面，再按创建时间倒序。
 * @param conversations 对话列表
 * @returns 最近一段对话；空列表返回 null
 */
export function pickRecentConversation(conversations: ConversationDto[]): ConversationDto | null {
  if (conversations.length === 0) return null;
  return [...conversations].sort(compareConversations)[0] ?? null;
}

/**
 * 首页「作品墙」：取最近几段有记录的对话，合并各自已加载的记录并跨对话按时间倒序。
 * 挂载时刷新对话列表；最近 N 段对话的 ID 变化时加载它们，避免 store 更新引起重复请求。
 * @param limit 最多返回几条记录，默认 16
 * @param conversationLimit 最多聚合几段对话，默认 8
 * @returns 合并后的最近记录、最最近对话 ID 和加载状态
 */
export function useRecentRecords(limit = 16, conversationLimit = 8): RecentRecordsResult {
  const conversations = useConversationsStore((state) => state.items);
  const conversationsStatus = useConversationsStore((state) => state.status);
  const loadConversations = useConversationsStore((state) => state.load);
  const loadRecords = useConversationRecordsStore((state) => state.load);
  const byId = useConversationRecordsStore((state) => state.byId);

  const recordLimit = clampCount(limit);
  const conversationCount = clampCount(conversationLimit);
  const conversationId = pickRecentConversation(conversations)?.id ?? null;

  const recentIds = useMemo(() => {
    if (conversationCount === 0) return [];
    return conversations
      .filter((item) => item.recordCount > 0 && Boolean(item.lastRecordAt))
      .sort(compareConversations)
      .slice(0, conversationCount)
      .map((item) => item.id);
  }, [conversations, conversationCount]);
  const recentKey = recentIds.join(",");

  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    if (!recentKey) return;
    for (const id of recentKey.split(",")) void loadRecords(id);
  }, [recentKey, loadRecords]);

  const records = useMemo(() => {
    if (recordLimit === 0 || recentIds.length === 0) return [];
    const merged: RecordDto[] = [];
    for (const id of recentIds) {
      const items = byId[id]?.items ?? [];
      for (let index = items.length - 1; index >= 0; index -= 1) {
        const item = items[index];
        if (item) merged.push(item);
      }
    }
    merged.sort((a, b) => compareTimeDesc(a.createdAt, b.createdAt));
    return merged.slice(0, recordLimit);
  }, [byId, recentIds, recordLimit]);

  let status: RecentRecordsStatus;
  if (conversations.length === 0 || recentIds.length === 0) {
    status = conversationsStatus;
  } else {
    const entries = recentIds.map((id) => byId[id]);
    if (entries.some((entry) => entry?.status === "ready")) status = "ready";
    else if (entries.some((entry) => !entry || entry.status === "loading")) status = "loading";
    else status = "error";
  }

  return { records, conversationId, status };
}
