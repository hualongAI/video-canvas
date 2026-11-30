import { useEffect } from "react";

import { getWsTicket } from "@/api/ws";
import { useAgentStore } from "@/store/agent";
import { useCreditsStore } from "@/store/credits";
import { usePaymentStore } from "@/store/payment";
import { publishCanvasPatch } from "@/utils/agent/patch-bus";
import { useWsStore } from "@/store/ws";
import { getToken } from "@/utils/storage/token";

import { handleDramaEpisodeEvent, handleDramaEvent } from "@/utils/drama/episode-events";
import { handleDramaJobEvent, reconcileWatchedDramas } from "@/utils/drama/job-events";
import { handleDramaSegmentEvent, reconcileWatchedSegments } from "@/utils/drama/segment-events";
import {
  handleMarketingRoundEvent,
  handleMarketingScriptEvent,
  reconcileWatchedMarketing,
} from "@/utils/marketing/events";

import {
  handleStoryboardSplitEvent,
  reconcileStoryboardSplit,
} from "@/utils/storyboard/split-sync";

import { handleTaskView, reconcileActiveTasks } from "./task-events";
import { buildWsUrl, TaskSocketClient } from "./socket-client";

/** 拿 ticket 遇到 401 说明登录已失效，重试没有意义 */
const isUnauthorized = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { status?: unknown }).status === 401;

/**
 * 登录后在应用根部建立唯一一条用户级 WebSocket：
 * 列表页、画布页共用。连接成功（含重连）与页面回到前台都会对账一次。
 * 组件卸载（离开登录态的路由）时关闭。
 */
export function useTaskSocket() {
  useEffect(() => {
    const setConnection = useWsStore.getState().setConnection;
    const client = new TaskSocketClient({
      fetchTicket: async () => (await getWsTicket()).ticket,
      buildUrl: (ticket) => buildWsUrl(import.meta.env.VITE_API_BASE_URL, ticket),
      createSocket: (url) => new WebSocket(url),
      onTask: (view) => handleTaskView(view, "live"),
      onCanvasPatch: publishCanvasPatch,
      onAgentEvent: (event) => useAgentStore.getState().handleEvent(event, { live: true }),
      onPayment: (update) => usePaymentStore.getState().handleWsUpdate(update),
      onDramaJob: handleDramaJobEvent,
      onDrama: handleDramaEvent,
      onDramaEpisode: handleDramaEpisodeEvent,
      onDramaSegment: handleDramaSegmentEvent,
      onMarketingRound: handleMarketingRoundEvent,
      onMarketingScript: handleMarketingScriptEvent,
      onStoryboardSplit: handleStoryboardSplitEvent,
      onOpen: () => {
        void reconcileStoryboardSplit();
        void reconcileActiveTasks();
        void reconcileWatchedDramas();
        void reconcileWatchedSegments();
        void reconcileWatchedMarketing();
        void useCreditsStore.getState().refresh();
        // 断线期间可能漏了 Agent 事件：把已经打开过的会话补齐
        const { sessions, sync } = useAgentStore.getState();
        for (const id of Object.keys(sessions)) void sync(id).catch(() => undefined);
      },
      onState: setConnection,
      canConnect: () => !!getToken(),
      isFatal: isUnauthorized,
    });
    client.start();
    // 本地运行时不向旧持久化任务频道写事件；唯一的根层定时器负责领取结果及刷新本地创作状态。
    let stopped = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    const pollLocal = async () => {
      if (stopped) return;
      if (document.visibilityState === "visible" && getToken()) {
        await Promise.allSettled([
          reconcileActiveTasks(),
          reconcileWatchedDramas(),
          reconcileWatchedSegments(),
          reconcileWatchedMarketing(),
          reconcileStoryboardSplit(),
          ...Object.keys(useAgentStore.getState().sessions).map((id) =>
            useAgentStore.getState().sync(id),
          ),
        ]);
      }
      if (!stopped) pollTimer = setTimeout(() => void pollLocal(), 2500);
    };
    void pollLocal();

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      client.reconnectNow();
      void reconcileActiveTasks();
      void reconcileWatchedDramas();
      void reconcileWatchedSegments();
      void reconcileWatchedMarketing();
      void reconcileStoryboardSplit();
    };
    const onOnline = () => client.reconnectNow();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);

    return () => {
      stopped = true;
      clearTimeout(pollTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      client.stop();
      setConnection("idle");
    };
  }, []);
}
