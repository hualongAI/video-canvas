import { describe, expect, test } from "bun:test";

import type { AgentApprovalDto } from "@/api/agent/type";
import { executeApprovedDrama, executeDramaTool } from "@/utils/local-content/agent-tools-drama";
import type { LocalContentStore } from "@/utils/local-content/store";
import { MemoryLocalContentStore } from "./memory-store";

const seedDrama = async () => {
  const store = new MemoryLocalContentStore();
  const drama = {
    id: "d1",
    canvas_id: "c1",
    title: "雨夜",
    status: "outlined",
    phase: "paused",
    outline_md: "旧大纲",
    characters_md: "旧人物",
    revision: 1,
    updated_at: "2026-11-30T00:00:00.000Z",
  };
  await store.put("drama.dramas", "d1", drama);
  await store.put("drama.episodes", "d1:1", {
    drama_id: "d1",
    view: {
      no: 1,
      title: "第一集",
      synopsis: "旧梗概",
      script_md: "旧剧本",
      script_status: "ready",
      locked: false,
      revision: 1,
      updated_at: "2026-11-30T00:00:00.000Z",
      storyboard_status: "empty",
      segment_count: 1,
      segment_seconds: 5,
      done_segment_count: 0,
      final: null,
      final_stale: false,
    },
  });
  await store.put("drama.segments", "s1", {
    drama_id: "d1",
    episode_no: 1,
    view: {
      id: "s1",
      episode_no: 1,
      seq: 1,
      prompt: "旧提示词",
      seconds: 5,
      revision: 1,
      takes: [],
    },
  });
  return {
    store,
    context: {
      store: store as unknown as LocalContentStore,
      runId: "run-drama",
      canvasId: "c1",
      mode: "drama",
      readNodes: new Set<string>(),
    },
  };
};

describe("短剧专用 Agent 工具", () => {
  test("overview / episode / segments 从本地读取", async () => {
    const { context } = await seedDrama();
    const overview = await executeDramaTool(context, "drama_read", { scope: "overview" });
    const episode = await executeDramaTool(context, "drama_read", {
      scope: "episode",
      episode_no: 1,
    });
    const segments = await executeDramaTool(context, "drama_read", {
      scope: "segments",
      episode_no: 1,
    });
    expect(JSON.parse(overview!.content)).toMatchObject({
      project: { id: "d1" },
      episodes: [{ no: 1 }],
    });
    expect(JSON.parse(episode!.content)).toMatchObject({ script_md: "旧剧本" });
    expect(JSON.parse(segments!.content)).toMatchObject({
      segments: [{ id: "s1", prompt: "旧提示词" }],
    });
  });

  test("修改大纲只返回审批，批准后才写本地短剧", async () => {
    const { store, context } = await seedDrama();
    const result = await executeDramaTool(context, "drama_update_outline", {
      reason: "补充主题",
      outline_md: "新大纲",
    });
    expect(result).toMatchObject({
      pause: true,
      approval: {
        kind: "edit",
        payload: {
          before: expect.stringContaining("旧大纲"),
          after: expect.stringContaining("新大纲"),
        },
      },
    });
    const before = await store.get<{ outline_md: string }>("drama.dramas", "d1");
    expect(before?.outline_md).toBe("旧大纲");

    const payload = result!.approval!.payload;
    const approval = {
      id: "a1",
      run_id: "run-drama",
      kind: "edit",
      status: "pending",
      payload,
      quote_credits: 0,
      decision: null,
      result: null,
      expires_at: "2026-12-01T00:00:00.000Z",
    } as AgentApprovalDto;
    await executeApprovedDrama(context, "run-drama", approval);
    const after = await store.get<{ outline_md: string; revision: number }>("drama.dramas", "d1");
    expect(after?.outline_md).toBe("新大纲");
    expect(after?.revision).toBe(2);
  });

  test("锁定集拒绝通过审批修改剧本或梗概", async () => {
    const { store, context } = await seedDrama();
    const row = await store.get<{
      view: Record<string, unknown>;
    }>("drama.episodes", "d1:1");
    if (!row) throw new Error("fixture missing");
    row.view.locked = true;
    await store.put("drama.episodes", "d1:1", row);
    await expect(
      executeDramaTool(context, "drama_update_episode", {
        episode_no: 1,
        script_md: "新剧本",
      }),
    ).rejects.toMatchObject({ status: 409, code: 67005 });
  });
});
