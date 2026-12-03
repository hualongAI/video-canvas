import { useEffect, useMemo } from "react";

import type { ConversationDto, RecordDto } from "@/api/conversation/type";
import { useConversationRecordsStore } from "@/store/conversation-records";
import { useConversationsStore } from "@/store/conversations";

/** 最近生成的加载状态 */
export type RecentRecordsStatus = "idle" | "loading" | "ready" | "error";

/** 最近生成区块需要的数据 */
export type RecentRecordsResult = {
  /** 最近一段对话里的记录，最新在前，最多 limit 条 */
  records: RecordDto[];
  /** 记录所属的对话 ID；没有对话时为 null */
  conversationId: string | null;
  /** 加载状态 */
  status: RecentRecordsStatus;
};

/**
 * 从对话列表里挑最近一段：按最近记录时间倒序，没有记录的排后面，再按创建时间倒序。
 * @param conversations 对话列表
 * @returns 最近一段对话；空列表返回 null
 */
export function pickRecentConversation(conversations: ConversationDto[]): ConversationDto | null {
  if (conversations.length === 0) return null;
  return [...conversations].sort((a, b) => {
    const aLast = a.lastRecordAt ? Date.parse(a.lastRecordAt) : Number.NEGATIVE_INFINITY;
    const bLast = b.lastRecordAt ? Date.parse(b.lastRecordAt) : Number.NEGATIVE_INFINITY;
    return bLast - aLast || Date.parse(b.createdAt) - Date.parse(a.createdAt);
  })[0];
}

/**
 * 首页「最近生成」：复用对话列表和记录 store，选出最近一段对话并加载它的记录。
 * 挂载时刷新对话列表；最近对话变化时加载它的记录。数据由 store 推送，自动更新。
 * @param limit 最多返回几条，默认 4
 * @returns 最近记录、所属对话和加载状态
 */
export function useRecentRecords(limit = 4): RecentRecordsResult {
  const conversations = useConversationsStore((state) => state.items);
  const conversationsStatus = useConversationsStore((state) => state.status);
  const loadConversations = useConversationsStore((state) => state.load);
  const loadRecords = useConversationRecordsStore((state) => state.load);

  const recent = pickRecentConversation(conversations);
  const conversationId = recent?.id ?? null;
  const entry = useConversationRecordsStore((state) =>
    conversationId ? state.byId[conversationId] : undefined,
  );

  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    if (conversationId) void loadRecords(conversationId);
  }, [conversationId, loadRecords]);

  const records = useMemo(() => {
    if (!entry || entry.items.length === 0) return [];
    const count = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
    return count === 0 ? [] : entry.items.slice(-count).reverse();
  }, [entry, limit]);

  const status: RecentRecordsStatus = conversationId
    ? entry?.status === "error"
      ? "error"
      : entry?.status === "ready"
        ? "ready"
        : "loading"
    : conversationsStatus;

  return { records, conversationId, status };
}
