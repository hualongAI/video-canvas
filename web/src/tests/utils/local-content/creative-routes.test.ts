import { describe, expect, test } from "bun:test";

import { createCreativeRequestHandler } from "@/utils/local-content/creative-routes";
import { dramaPromptForJob } from "@/utils/local-content/drama-routes";
import { createLocalContentRouter } from "@/utils/local-content/router-core";
import {
  assertVideoFrameBudget,
  VIDEO_FRAME_BASE64_LIMIT,
} from "@/utils/local-content/creative-helpers";
import type { LocalContentStore } from "@/utils/local-content/store";

type MemoryStore = LocalContentStore & { values: Map<string, unknown> };

const memoryStore = (): MemoryStore => {
  const values = new Map<string, unknown>();
  const keyOf = (collection: string, id: string) => `${collection}:${id}`;
  return {
    values,
    get: async <T>(collection: string, id: string) =>
      structuredClone(values.get(keyOf(collection, id)) as T | undefined),
    put: async <T>(collection: string, id: string, value: T) => {
      values.set(keyOf(collection, id), structuredClone(value));
    },
    remove: async (collection, id) => {
      values.delete(keyOf(collection, id));
    },
    list: async <T>(collection: string) =>
      [...values.entries()]
        .filter(([key]) => key.startsWith(`${collection}:`))
        .map(([key, value]) => ({
          id: key.slice(collection.length + 1),
          value: structuredClone(value as T),
        })),
    update: async <T>(
      collection: string,
      id: string,
      change: (current: T | undefined) => T | undefined,
    ) => {
      const key = keyOf(collection, id);
      const next = change(structuredClone(values.get(key) as T | undefined));
      if (next === undefined) values.delete(key);
      else values.set(key, structuredClone(next));
      return structuredClone(next);
    },
    putFile: async (id, blob, metadata) => ({
      id,
      fileName: metadata?.fileName ?? id,
      mimeType: metadata?.mimeType ?? blob.type,
      byteSize: blob.size,
      createdAt: "2026-11-30T00:00:00.000Z",
    }),
    readFile: async () => new Blob(["image"], { type: "image/png" }),
    deleteFile: async () => undefined,
    fileUrl: async (id) => `blob:${id}`,
  };
};

describe("短剧提示词 v0.7.5 环节映射", () => {
  test("规划、剧本与故事板分别选择独立提示词，不再共用旧 adapt", () => {
    expect(dramaPromptForJob("plan")).toBe("plan");
    expect(dramaPromptForJob("scripts")).toBe("scripts");
    expect(dramaPromptForJob("storyboard")).toBe("video");
    expect(dramaPromptForJob("plan")).not.toBe(dramaPromptForJob("scripts"));
  });
});

describe("衍生创作结构化结果落本地", () => {
  test("总路由在本机预估营销设置，不把商品描述交给旧云端接口", async () => {
    const store = memoryStore();
    let runtimeCalls = 0;
    const route = createLocalContentRouter([
      createCreativeRequestHandler({
        getStore: () => store,
        newId: () => "100",
        now: () => "2026-11-30T00:00:00.000Z",
        currentUserId: () => "7",
        submitRuntimeTask: async () => {
          runtimeCalls += 1;
          throw new Error("预估不应调用模型");
        },
      }),
    ]);
    const result = await route({
      method: "post",
      url: "/marketing/quote",
      data: {
        project_id: "100",
        has_ref: true,
        settings: { auto_count: 2, description: "仅存在本机的商品描述" },
      },
    });
    expect(result).toBeDefined();
    expect(result?.data).toMatchObject({
      credits: expect.any(Number),
      steps: expect.arrayContaining([
        { step: "reverse", credits: expect.any(Number) },
        { step: "create", credits: expect.any(Number) },
      ]),
    });
    expect(runtimeCalls).toBe(0);
    expect(await route({ method: "get", url: "/marketing/options" })).toBeUndefined();
  });

  test("参考帧总体积超限时明确拒绝", () => {
    expect(() =>
      assertVideoFrameBudget([`data:image/jpeg;base64,${"x".repeat(VIDEO_FRAME_BASE64_LIMIT)}`]),
    ).toThrow("8 MiB");
  });

  test("原文预检、短剧研读和分镜结果写回本地", async () => {
    const store = memoryStore();
    let id = 100;
    const handler = createCreativeRequestHandler({
      getStore: () => store,
      newId: () => String(id++),
      now: () => "2026-11-30T00:00:00.000Z",
      currentUserId: () => "7",
      submitRuntimeTask: async (request) => {
        if (request.action === "drama.start") {
          return {
            status: "succeeded",
            result: {
              step: "analyze",
              output: {
                source_kind: "novel",
                summary: "雨夜故事",
                characters_md: "林晚：主角",
                outline_md: "第一集：雨夜归来",
              },
            },
          };
        }
        if (request.action === "drama.job") {
          return {
            status: "succeeded",
            result: {
              step: "storyboard",
              episodes: [1],
              output: {
                segments: [{ seconds: 5, prompt: "雨夜，林晚推门进屋" }],
              },
            },
          };
        }
        if (request.action === "storyboard.split") {
          return {
            status: "succeeded",
            result: {
              shots: [
                {
                  scene: "林晚推门进屋",
                  shot: "中景",
                  camera: "跟",
                  action: "推门进入",
                  dialogue: "",
                  duration: 4,
                },
              ],
            },
          };
        }
        throw new Error(`未预期动作 ${request.action}`);
      },
    });
    const preflight = await handler({
      url: "/drama-sources/preflight",
      method: "post",
      data: { text: "雨夜，林晚推门进屋。", filename: "雨夜.txt" },
    });
    if (!preflight) throw new Error("预检未返回");
    const sourceToken = (preflight.data as { source_token: string }).source_token;
    const created = await handler({
      url: "/dramas",
      method: "post",
      data: {
        source_token: sourceToken,
        source_kind: "novel",
        range_end: 1,
        ratio: "9:16",
        style_key: "realistic",
        episode_seconds: 60,
        text_model: "agent-1",
      },
    });
    if (!created) throw new Error("短剧未创建");
    const drama = created.data as {
      id: string;
      outline_md: string;
      characters_md: string;
    };
    expect(drama.outline_md).toBe("第一集：雨夜归来");
    expect(drama.characters_md).toBe("林晚：主角");

    const job = await handler({
      url: `/dramas/${drama.id}/jobs`,
      method: "post",
      data: { step: "storyboard", episodes: [1], max_seconds: 10 },
    });
    expect(job?.data).toMatchObject({ status: "succeeded" });
    const segments = await handler({
      url: `/dramas/${drama.id}/episodes/1/segments`,
      method: "get",
    });
    if (!segments) throw new Error("片段未返回");
    expect((segments.data as { items: unknown[] }).items).toHaveLength(1);

    const split = await handler({
      url: "/canvas/c1/storyboard/split",
      method: "post",
      data: { node_id: "sb1", script: "林晚推门进屋", model: "agent-1" },
    });
    if (!split) throw new Error("拆分镜未返回");
    expect((split.data as { shots: unknown[] }).shots).toHaveLength(1);
  });

  test("商品图和营销脚本由真实结构化步骤落本地", async () => {
    const store = memoryStore();
    let id = 1;
    const actions: string[] = [];
    let reconciled = 0;
    const handler = createCreativeRequestHandler({
      getStore: () => store,
      newId: () => String(id++),
      now: () => "2026-11-30T00:00:00.000Z",
      currentUserId: () => "7",
      taskRequest: async (request) => {
        reconciled += 1;
        const taskId = request.url.split("/").at(-1) ?? "";
        await store.put("tasks", taskId, {
          id: taskId,
          status: "succeeded",
          progress: 100,
          outputs: [],
          error_message: null,
          generation_status: "succeeded",
          local_save_status: "succeeded",
        });
        return { data: await store.get("tasks", taskId) };
      },
      submitRuntimeTask: async (request) => {
        actions.push(request.action);
        if (request.action === "marketing.facts") {
          return {
            status: "succeeded",
            result: {
              step: "facts",
              output: {
                name: "测试面霜",
                category: "护肤",
                anchors: ["白色瓶身"],
                selling_points: [{ text: "清爽", proof: "质地展示", source: "description" }],
                prohibited: ["不编造功效"],
                audience: "通勤人群",
                cta: "立即体验",
              },
            },
          };
        }
        if (request.action === "marketing.create") {
          return {
            status: "succeeded",
            result: {
              step: "create",
              output: {
                scripts: [
                  {
                    angle: "feature",
                    title: "清爽一整天",
                    hook: "上脸不黏",
                    shots: [
                      {
                        start: 0,
                        end: 5,
                        purpose: "hook",
                        shot: "近景",
                        camera: "推",
                        scene: "面霜特写",
                        narration: "清爽一整天",
                      },
                    ],
                    music: "轻快",
                    voice: "自然女声",
                  },
                ],
              },
            },
          };
        }
        if (request.action === "marketing.render") {
          return { id: "task-render-1", status: "queued", result: {} };
        }
        throw new Error(`未预期动作 ${request.action}`);
      },
    });
    const response = await handler({
      url: "/marketing-projects",
      method: "post",
      data: {
        product_asset_ids: [9],
        settings: {
          platform: "douyin",
          language: "zh",
          angles: ["feature"],
          auto_count: 1,
          video_model: "video-1",
          text_model: "agent-1",
          params: { duration: 5, aspect_ratio: "9:16" },
          description: "清爽面霜",
        },
      },
    });
    const project = response?.data as {
      id: string;
      title: string;
      rounds: Array<{ scripts: unknown[] }>;
    };
    expect(project.title).toBe("测试面霜");
    expect(project.rounds[0]?.scripts).toHaveLength(1);
    expect(actions).toEqual(["marketing.facts", "marketing.create"]);
    const script = project.rounds[0]?.scripts[0] as {
      id: string;
    };
    const rendered = await handler({
      url: `/marketing-scripts/${script.id}/render`,
      method: "post",
      data: { idempotency_key: "render-1" },
    });
    expect(rendered?.data).toMatchObject({
      status: "rendering",
      takes: [{ id: "task-render-1", status: "queued" }],
    });
    await store.put("tasks", "task-render-1", {
      id: "task-render-1",
      status: "running",
      progress: 20,
      outputs: null,
      error_message: null,
    });
    const refreshed = await handler({
      url: `/marketing-projects/${project.id}`,
      method: "get",
    });
    if (!refreshed) throw new Error("刷新项目未返回");
    const refreshedScript = (
      refreshed.data as {
        rounds: Array<{ scripts: Array<{ takes: Array<{ status: string }> }> }>;
      }
    ).rounds[0]?.scripts[0];
    expect(refreshedScript?.takes[0]?.status).toBe("succeeded");
    expect(reconciled).toBeGreaterThan(0);
  });

  test("异步创作切号后不提交下一次付费步骤", async () => {
    const store = memoryStore();
    let currentUser = "7";
    let releaseFacts = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFacts = resolve;
    });
    let runtimeCalls = 0;
    const handler = createCreativeRequestHandler({
      getStore: () => store,
      newId: (() => {
        let id = 1;
        return () => String(id++);
      })(),
      now: () => "2026-11-30T00:00:00.000Z",
      currentUserId: () => currentUser,
      submitRuntimeTask: async () => {
        runtimeCalls += 1;
        await gate;
        return {
          status: "succeeded",
          result: {
            output: {
              name: "面霜",
              category: "护肤",
              anchors: ["白瓶"],
              selling_points: [{ text: "清爽", proof: "展示", source: "image" }],
              prohibited: ["不夸大"],
              audience: "通勤人群",
              cta: "立即体验",
            },
          },
        };
      },
    });
    const pending = handler({
      url: "/marketing-projects",
      method: "post",
      data: {
        product_asset_ids: [9],
        settings: {
          platform: "douyin",
          language: "zh",
          angles: ["feature"],
          auto_count: 1,
          video_model: "video-1",
          text_model: "agent-1",
          params: {},
          description: "",
        },
      },
    });
    await Bun.sleep(5);
    currentUser = "8";
    releaseFacts();
    const response = await pending;
    const project = response?.data as {
      rounds: Array<{ status: string }>;
    };
    expect(project.rounds[0]?.status).toBe("failed");
    expect(runtimeCalls).toBe(1);
  });

  test("营销参考视频完成拆解、跟拍和创意脚本", async () => {
    const store = memoryStore();
    let id = 1;
    const actions: string[] = [];
    const handler = createCreativeRequestHandler({
      getStore: () => store,
      newId: () => String(id++),
      now: () => "2026-11-30T00:00:00.000Z",
      currentUserId: () => "7",
      extractVideoFrames: async (_blob, duration) => ({
        frames: ["data:image/jpeg;base64,ZnJhbWU="],
        duration,
      }),
      submitRuntimeTask: async (request) => {
        actions.push(request.action);
        if (request.action === "marketing.facts") {
          return {
            status: "succeeded",
            result: {
              output: {
                name: "测试面霜",
                category: "护肤",
                anchors: ["白色瓶身"],
                selling_points: [{ text: "清爽", proof: "质地展示", source: "image" }],
                prohibited: ["不夸大"],
                audience: "通勤人群",
                cta: "立即体验",
              },
            },
          };
        }
        if (request.action === "marketing.reverse") {
          return {
            status: "succeeded",
            result: {
              output: {
                overall: {
                  style: "快节奏",
                  narrative_arc: "痛点到解决",
                  why_viral: "前三秒强钩子",
                  transcript: "",
                  category: "护肤",
                },
                shots: [
                  {
                    id: 1,
                    start: 0,
                    end: 5,
                    is_opening_3s: true,
                    shot_size: "近景",
                    camera: "推",
                    subject: "面霜",
                    action: "挤出膏体",
                    scene: "浴室",
                    lighting: "柔光",
                    person: "",
                    product_in_frame: "居中",
                    product_role: "hero_real",
                    dialogue: "",
                    onscreen_text: "",
                    key_colors: ["白色"],
                  },
                ],
                brands: [],
                claims: [],
              },
              warnings: [],
            },
          };
        }
        if (request.action === "marketing.follow") {
          return {
            status: "succeeded",
            result: {
              output: {
                title: "跟拍版",
                hook: "清爽上脸",
                shots: [
                  {
                    start: 0,
                    end: 2.5,
                    shot: "近景",
                    camera: "推",
                    scene: "面霜特写",
                    narration: "上脸就清爽",
                  },
                  {
                    start: 2.5,
                    end: 5,
                    shot: "中景",
                    camera: "固定",
                    scene: "通勤出门",
                    narration: "通勤不黏腻",
                  },
                ],
                music: "轻快",
                voice: "自然女声",
                follow_map: [{ ref_shot: 1, shot: 0 }],
              },
            },
          };
        }
        if (request.action === "marketing.create") {
          return {
            status: "succeeded",
            result: {
              output: {
                scripts: [
                  {
                    angle: "feature",
                    title: "清爽卖点",
                    hook: "不黏",
                    shots: [
                      {
                        start: 0,
                        end: 5,
                        purpose: "proof",
                        shot: "近景",
                        camera: "推",
                        scene: "面霜展示",
                        narration: "清爽质地",
                      },
                    ],
                    music: "轻快",
                    voice: "自然女声",
                  },
                ],
              },
            },
          };
        }
        throw new Error(`未预期动作 ${request.action}`);
      },
    });
    const response = await handler({
      url: "/marketing-projects",
      method: "post",
      data: {
        product_asset_ids: [9],
        ref_video_asset_id: 8,
        settings: {
          platform: "douyin",
          language: "zh",
          angles: ["feature"],
          auto_count: 1,
          video_model: "video-1",
          text_model: "agent-1",
          params: { duration: 5, aspect_ratio: "9:16" },
          description: "清爽面霜",
        },
      },
    });
    const project = response?.data as {
      id: string;
      rounds: Array<{
        reverse: unknown;
        scripts: Array<{ kind: string; shots: unknown[] }>;
        steps: Array<{ step: string; status: string }>;
      }>;
    };
    expect(actions).toEqual([
      "marketing.facts",
      "marketing.reverse",
      "marketing.follow",
      "marketing.create",
    ]);
    expect(project.rounds[0]?.reverse).not.toBeNull();
    expect(project.rounds[0]?.scripts.map((script) => script.kind)).toEqual(["follow", "create"]);
    expect(project.rounds[0]?.steps.find((step) => step.step === "reverse")?.status).toBe(
      "succeeded",
    );
    actions.length = 0;
    const nextRound = await handler({
      url: `/marketing-projects/${project.id}/rounds`,
      method: "post",
      data: {
        ref_video_asset_id: 8,
        settings: {
          platform: "douyin",
          language: "zh",
          angles: ["feature"],
          auto_count: 1,
          video_model: "video-1",
          text_model: "agent-1",
          params: { duration: 5, aspect_ratio: "9:16" },
          description: "清爽面霜",
        },
      },
    });
    expect(actions).toEqual(["marketing.reverse", "marketing.follow", "marketing.create"]);
    expect(nextRound?.data).toMatchObject({
      status: "ready",
      scripts: [{ kind: "follow" }, { kind: "create" }],
    });
  });

  test("短剧拆解资产写入本地画布并关联图片提示词", async () => {
    const store = memoryStore();
    let id = 1;
    let canvas: Record<string, unknown> | undefined;
    let promptPayload: { assets?: Array<{ node_id: string }> } | undefined;
    const canvasRequest = async (request: { url: string; method: string; data?: unknown }) => {
      if (request.method === "get") return { data: structuredClone(canvas) };
      const data = request.data as {
        revision: number;
        payload_json: Record<string, unknown>;
      };
      canvas = {
        ...(canvas ?? {}),
        id: request.url.split("/").at(-1),
        title: "短剧画布",
        revision: data.revision + 1,
        payload_json: structuredClone(data.payload_json),
        created_at: "2026-11-30T00:00:00.000Z",
        updated_at: "2026-11-30T00:00:00.000Z",
      };
      return { data: structuredClone(canvas) };
    };
    const handler = createCreativeRequestHandler({
      getStore: () => store,
      newId: () => String(id++),
      now: () => "2026-11-30T00:00:00.000Z",
      currentUserId: () => "7",
      canvasRequest,
      submitRuntimeTask: async (request) => {
        if (request.action === "drama.start") {
          return {
            status: "succeeded",
            result: {
              output: {
                source_kind: "novel",
                summary: "雨夜故事",
                characters_md: "林晚：主角",
                outline_md: "第一集",
              },
            },
          };
        }
        if (request.action === "drama.job" && request.payload.step === "breakdown") {
          return {
            status: "succeeded",
            result: {
              episodes: [1],
              output: {
                assets: [
                  {
                    type: "character",
                    name: "林晚",
                    look: "雨夜造型",
                    aliases: ["阿晚"],
                    episodes: [1],
                    description: "黑色长发，米色风衣",
                    voice_prompt: "清冷女声",
                  },
                  {
                    type: "scene",
                    name: "旧街",
                    look: "",
                    aliases: [],
                    episodes: [1],
                    description: "雨夜石板路",
                    voice_prompt: "",
                  },
                ],
              },
            },
          };
        }
        if (request.action === "drama.job" && request.payload.step === "asset_prompts") {
          promptPayload = request.payload as typeof promptPayload;
          return {
            status: "succeeded",
            result: {
              episodes: [1],
              output: {
                prompts: (promptPayload?.assets ?? []).map((asset) => ({
                  node_id: asset.node_id,
                  prompt: `提示词 ${asset.node_id}`,
                })),
              },
            },
          };
        }
        throw new Error(`未预期动作 ${request.action}`);
      },
    });
    const preflight = await handler({
      url: "/drama-sources/preflight",
      method: "post",
      data: { text: "雨夜，林晚走进旧街。", filename: "雨夜.txt" },
    });
    if (!preflight) throw new Error("预检未返回");
    const created = await handler({
      url: "/dramas",
      method: "post",
      data: {
        source_token: (preflight.data as { source_token: string }).source_token,
        source_kind: "novel",
        range_end: 1,
        ratio: "9:16",
        style_key: "realistic",
        episode_seconds: 60,
        text_model: "agent-1",
        image_models: {
          character: "image-character",
          scene: "image-scene",
          prop: "image-prop",
        },
      },
    });
    if (!created) throw new Error("短剧未创建");
    const drama = created.data as { id: string; canvas_id: string };
    canvas = {
      id: drama.canvas_id,
      title: "短剧画布",
      revision: 1,
      payload_json: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      created_at: "2026-11-30T00:00:00.000Z",
      updated_at: "2026-11-30T00:00:00.000Z",
    };
    await handler({
      url: `/dramas/${drama.id}/jobs`,
      method: "post",
      data: { step: "breakdown", episodes: [1] },
    });
    let nodes = (
      canvas as { payload_json: { nodes: Array<{ id: string; data: Record<string, unknown> }> } }
    ).payload_json.nodes;
    expect(nodes).toHaveLength(2);
    expect(nodes[0]?.data.kind).toBe("character");
    expect(nodes[0]?.data.drama).toMatchObject({
      name: "林晚",
      type: "character",
    });
    await handler({
      url: `/dramas/${drama.id}/jobs`,
      method: "post",
      data: { step: "asset_prompts", episodes: [1] },
    });
    expect(promptPayload?.assets).toHaveLength(2);
    expect(promptPayload?.assets?.every((asset) => asset.node_id)).toBe(true);
    nodes = (
      canvas as { payload_json: { nodes: Array<{ id: string; data: Record<string, unknown> }> } }
    ).payload_json.nodes;
    expect(
      nodes.every(
        (node) => (node.data.params as { prompt?: string }).prompt === `提示词 ${node.id}`,
      ),
    ).toBe(true);
    await handler({
      url: `/dramas/${drama.id}/episodes/1`,
      method: "delete",
    });
    nodes = (
      canvas as { payload_json: { nodes: Array<{ id: string; data: Record<string, unknown> }> } }
    ).payload_json.nodes;
    expect(nodes).toHaveLength(2);
    expect(
      nodes.every((node) => (node.data.drama as { episodes?: unknown }).episodes === null),
    ).toBe(true);
  });

  test("短剧自定义提示词和技能正文会改变实际模型请求", async () => {
    const store = memoryStore();
    let id = 1;
    const promptPayloads: Array<Record<string, unknown>> = [];
    const handler = createCreativeRequestHandler({
      getStore: () => store,
      newId: () => String(id++),
      now: () => "2026-11-30T00:00:00.000Z",
      currentUserId: () => "7",
      readSkillText: async () => undefined,
      submitRuntimeTask: async (request) => {
        if (request.action === "agent.tool" && request.payload.name === "skill_read") {
          const name = String((request.payload.args as { name?: unknown } | undefined)?.name ?? "");
          return {
            status: "succeeded",
            result: {
              text: "技能正文",
              data: {
                Name: name,
                Version: 3,
                Body: "SKILL_CUSTOM_BODY：先用动作写开场。",
              },
            },
          };
        }
        if (request.action === "drama.start") {
          return {
            status: "succeeded",
            result: {
              output: {
                source_kind: "novel",
                summary: "概要",
                characters_md: "人物",
                outline_md: "大纲",
              },
            },
          };
        }
        if (request.action === "drama.job") {
          promptPayloads.push(request.payload);
          return {
            status: "succeeded",
            result: {
              episodes: request.payload.episodes,
              output: { script_md: "# 第一集\n生成剧本" },
            },
          };
        }
        throw new Error(`未预期动作 ${request.action}`);
      },
    });
    const mine = await handler({
      url: "/drama-prompts",
      method: "post",
      data: {
        step: "adapt",
        name: "我的改写法",
        bodies: { scripts: "MINE_CUSTOM_BODY：先写人物动机。" },
      },
    });
    if (!mine) throw new Error("我的提示词未创建");
    const mineId = (mine.data as { id: string }).id;

    const createWithPrompt = async (prompts: Record<string, unknown>) => {
      const preflight = await handler({
        url: "/drama-sources/preflight",
        method: "post",
        data: { text: "雨夜，林晚回家。", filename: "雨夜.txt" },
      });
      if (!preflight) throw new Error("预检未返回");
      const created = await handler({
        url: "/dramas",
        method: "post",
        data: {
          source_token: (preflight.data as { source_token: string }).source_token,
          source_kind: "novel",
          range_end: 1,
          ratio: "9:16",
          style_key: "realistic",
          episode_seconds: 60,
          text_model: "agent-1",
          prompts,
        },
      });
      if (!created) throw new Error("短剧未创建");
      const drama = created.data as { id: string };
      await handler({
        url: `/dramas/${drama.id}/jobs`,
        method: "post",
        data: { step: "scripts", episodes: [1] },
      });
    };

    await createWithPrompt({ adapt: { source: "mine", id: mineId } });
    await createWithPrompt({
      adapt: { source: "skill", skill: "imported-writing-method" },
    });

    expect(promptPayloads).toHaveLength(2);
    expect(promptPayloads[0]?.prompt_binding).toMatchObject({
      source: "mine",
      prompt_id: mineId,
    });
    expect(promptPayloads[0]?.prompt_body).toContain("MINE_CUSTOM_BODY");
    expect(promptPayloads[1]?.prompt_binding).toMatchObject({
      source: "skill",
      skill_name: "imported-writing-method",
      version: 3,
    });
    expect(promptPayloads[1]?.prompt_body).toContain("SKILL_CUSTOM_BODY");
    expect(promptPayloads[1]?.prompt_body).not.toBe(promptPayloads[0]?.prompt_body);
  });

  test("营销导入技能正文会进入实际计算请求", async () => {
    const store = memoryStore();
    let id = 1;
    let methodBody = "MARKETING_SKILL_A：强化前三秒钩子。";
    const createPayloads: Array<Record<string, unknown>> = [];
    const handler = createCreativeRequestHandler({
      getStore: () => store,
      newId: () => String(id++),
      now: () => "2026-11-30T00:00:00.000Z",
      currentUserId: () => "7",
      readStepMethod: async (stepKey) =>
        stepKey === "marketing.create"
          ? {
              stepKey,
              source: "skill",
              skillName: "marketing-skill",
              skillTitle: "营销导入技能",
              version: 4,
            }
          : undefined,
      readSkillText: async () => undefined,
      submitRuntimeTask: async (request) => {
        if (request.action === "agent.tool" && request.payload.name === "skill_read") {
          return {
            status: "succeeded",
            result: {
              text: "技能正文",
              data: {
                Name: "marketing-skill",
                Version: 4,
                Body: methodBody,
              },
            },
          };
        }
        if (request.action === "marketing.facts") {
          return {
            status: "succeeded",
            result: {
              output: {
                name: "面霜",
                category: "护肤",
                anchors: ["白瓶"],
                selling_points: [{ text: "清爽", proof: "质地图", source: "image" }],
                prohibited: ["不夸大"],
                audience: "通勤人群",
                cta: "购买",
              },
            },
          };
        }
        if (request.action === "marketing.create") {
          createPayloads.push(request.payload);
          return {
            status: "succeeded",
            result: {
              output: {
                scripts: [
                  {
                    angle: "feature",
                    title: "脚本",
                    hook: "不黏",
                    shots: [
                      {
                        start: 0,
                        end: 5,
                        purpose: "hook",
                        shot: "近景",
                        camera: "推",
                        scene: "面霜",
                        narration: "清爽",
                      },
                    ],
                    music: "轻快",
                    voice: "女声",
                  },
                ],
              },
            },
          };
        }
        throw new Error(`未预期动作 ${request.action}`);
      },
    });
    const createProject = () =>
      handler({
        url: "/marketing-projects",
        method: "post",
        data: {
          product_asset_ids: [9],
          settings: {
            platform: "douyin",
            language: "zh",
            angles: ["feature"],
            auto_count: 1,
            video_model: "video-1",
            text_model: "agent-1",
            params: { duration: 5 },
            description: "",
          },
        },
      });
    await createProject();
    methodBody = "MARKETING_SKILL_B：先展示产品质感。";
    await createProject();

    expect(createPayloads).toHaveLength(2);
    expect(createPayloads[0]?.method_binding).toMatchObject({
      step_key: "marketing.create",
      source: "skill",
      skill_name: "marketing-skill",
      version: 4,
    });
    expect(createPayloads[0]?.method_body).toContain("MARKETING_SKILL_A");
    expect(createPayloads[1]?.method_body).toContain("MARKETING_SKILL_B");
    expect(createPayloads[1]?.method_body).not.toBe(createPayloads[0]?.method_body);
  });
});
