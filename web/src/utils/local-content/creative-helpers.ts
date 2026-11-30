import type { TaskStatus, TaskView } from "@/api/generation-task/type";
import service from "@/utils/requests/service";

import { LocalContentError } from "./errors";
import { recordOf } from "./request-helpers";
import {
  readLocalRuntimeTask,
  type LocalRuntimeTask,
  type SubmitLocalRuntimeTask,
} from "./runtime";
import type { LocalContentHandler } from "./routes-types";
import type { LocalContentStore } from "./store";

/** 衍生创作处理器可替换的边界依赖。 */
export interface CreativeRouteDependencies {
  /** 读取当前账号的本地内容仓库。 */
  getStore: () => LocalContentStore;
  /** 生成仅用于本地业务记录的十进制 ID。 */
  newId: () => string;
  /** 当前时间。 */
  now: () => string;
  /** 提交一次无历史落库的计算任务。 */
  submitRuntimeTask: SubmitLocalRuntimeTask;
  /** 从本地参考视频提取拆解所需画面；测试可替换。 */
  extractVideoFrames?: (
    blob: Blob,
    duration: number,
    count: number,
  ) => Promise<{ frames: string[]; duration: number }>;
  /** 本地画布请求处理器；测试可替换。 */
  canvasRequest?: LocalContentHandler;
  /** 本地任务请求处理器；测试可替换。 */
  taskRequest?: LocalContentHandler;
  /** 读取当前生效环节技能正文的只读能力；测试可替换。 */
  readStepMethod?: (stepKey: string) => Promise<StepMethodContext | undefined>;
  /** 按技能名读取当前生效版本正文的只读能力；测试可替换。 */
  readSkillText?: (name: string) => Promise<SkillTextContext | undefined>;
}

/** 只读展开后的营销环节方法。 */
export interface StepMethodContext {
  /** 环节 key。 */
  stepKey: string;
  /** 内置或技能。 */
  source: string;
  /** 技能名。 */
  skillName?: string;
  /** 技能显示名。 */
  skillTitle?: string;
  /** 固定技能版本。 */
  version?: number;
  /** 方法正文；后台无权限读取时为空，由 local-runtime 解析引用。 */
  body?: string;
}

/** 只读展开后的技能正文。 */
export interface SkillTextContext {
  /** 技能名。 */
  name: string;
  /** 显示名。 */
  title: string;
  /** 生效版本。 */
  version: number;
  /** SKILL.md 正文。 */
  body: string;
}

/** 短剧相关本地集合名。 */
export const DRAMA_COLLECTION = {
  sources: "drama.sources",
  sourceLinks: "drama.sourceLinks",
  dramas: "drama.dramas",
  episodes: "drama.episodes",
  jobs: "drama.jobs",
  segments: "drama.segments",
  prompts: "drama.prompts",
  assets: "drama.assets",
  assetNodes: "drama.assetNodes",
  assetPrompts: "drama.assetPrompts",
  runtimeTasks: "drama.runtimeTasks",
  canvasHandoffs: "creative.canvasHandoffs",
} as const;

/** 营销工作室相关本地集合名。 */
export const MARKETING_COLLECTION = {
  projects: "marketing.projects",
  rounds: "marketing.rounds",
  scripts: "marketing.scripts",
  prompts: "marketing.prompts",
  runtimeTasks: "marketing.runtimeTasks",
} as const;

/** 单次参考视频拆解允许随请求发送的全部 JPEG base64 字符预算。 */
export const VIDEO_FRAME_BASE64_LIMIT = 8 * 1024 * 1024;

/** 校验参考帧总体积，超出时明确失败而不是发送超大请求。 */
export const assertVideoFrameBudget = (
  frames: readonly string[],
  limit = VIDEO_FRAME_BASE64_LIMIT,
): void => {
  const total = frames.reduce((sum, frame) => sum + frame.length, 0);
  if (total > limit) {
    throw new LocalContentError(
      "参考视频画面压缩后仍超过 8 MiB，请换更短或更简单的视频",
      413,
      68005,
    );
  }
};

/** 分镜拆分相关本地集合名。 */
export const STORYBOARD_COLLECTION = {
  jobs: "storyboard.jobs",
  runtimeTasks: "storyboard.runtimeTasks",
} as const;

/** 本地素材引用按稳定展示协议返回给现有 API 层。 */
export const localAssetRef = (id: string | number) => ({
  id: Number(id),
  url: `local-asset:${id}`,
});

/** 把运行时状态转换成生成任务状态。 */
export const taskStatus = (status: string): TaskStatus => {
  const normalized = status.toLowerCase();
  if (normalized === "pending") return "pending";
  if (normalized === "queued") return "queued";
  if (normalized === "finalizing") return "finalizing";
  if (normalized === "succeeded" || normalized === "completed" || normalized === "done")
    return "succeeded";
  if (normalized === "failed" || normalized === "error") return "failed";
  if (normalized === "canceled" || normalized === "cancelled") return "canceled";
  if (normalized === "expired" || normalized === "timeout") return "expired";
  return "running";
};

/** 从运行时响应读取任务 ID。 */
export const runtimeTaskId = (task: LocalRuntimeTask, fallback: string): string =>
  task.id || fallback;

/** 根据运行时结果构造现有任务 DTO；服务端给完整 task 时优先保留。 */
export const runtimeTaskView = (
  raw: unknown,
  task: LocalRuntimeTask,
  fallback: {
    id: string;
    canvasId: string;
    nodeId: string;
    kind: string;
    modelId: string;
    createdAt: string;
  },
): TaskView => {
  const root =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const supplied =
    typeof root.task === "object" && root.task !== null && !Array.isArray(root.task)
      ? (root.task as TaskView)
      : undefined;
  if (supplied?.id !== undefined) return supplied;
  if (typeof root.id === "string" || (typeof root.id === "number" && Number.isFinite(root.id))) {
    return {
      id: root.id,
      canvas_id: typeof root.canvas_id === "string" ? root.canvas_id : fallback.canvasId,
      node_id: typeof root.node_id === "string" ? root.node_id : fallback.nodeId,
      kind: typeof root.kind === "string" ? root.kind : fallback.kind,
      model_id: typeof root.model_id === "string" ? root.model_id : fallback.modelId,
      status: taskStatus(stringValue(root.status) || task.status || "queued"),
      progress:
        typeof root.progress === "number" && Number.isFinite(root.progress) ? root.progress : 0,
      outputs: Array.isArray(root.outputs) ? (root.outputs as TaskView["outputs"]) : null,
      error_code: typeof root.error_code === "string" ? root.error_code : null,
      error_message: typeof root.error_message === "string" ? root.error_message : null,
      task_ref: typeof root.task_ref === "string" ? root.task_ref : undefined,
      credits: numberValue(root.credits),
      charged_credits: typeof root.charged_credits === "number" ? root.charged_credits : null,
      version: numberValue(root.version, 1),
      deadline_at: typeof root.deadline_at === "string" ? root.deadline_at : null,
      created_at: typeof root.created_at === "string" ? root.created_at : fallback.createdAt,
      submitted_at: typeof root.submitted_at === "string" ? root.submitted_at : null,
      finished_at: typeof root.finished_at === "string" ? root.finished_at : null,
    };
  }
  return {
    id: runtimeTaskId(task, fallback.id),
    canvas_id: fallback.canvasId,
    node_id: fallback.nodeId,
    kind: fallback.kind,
    model_id: fallback.modelId,
    status: taskStatus(task.status || "queued"),
    progress: 0,
    outputs: null,
    error_code: null,
    error_message: null,
    credits: 0,
    charged_credits: null,
    version: 1,
    deadline_at: null,
    created_at: fallback.createdAt,
    submitted_at: null,
    finished_at: null,
  };
};

/** 读取对象里的字符串字段。 */
export const stringValue = (value: unknown): string => (typeof value === "string" ? value : "");

/** 读取对象里的数字字段。 */
export const numberValue = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

/** 任务适配器保存在本机的任务状态。 */
export interface LocalTaskState {
  /** 任务 ID。 */
  id: string;
  /** 任务状态。 */
  status: string;
  /** 进度。 */
  progress?: number | null;
  /** 产物。 */
  outputs?: Array<{
    url?: string;
    poster_url?: string;
    posterUrl?: string;
    asset_id?: string | number;
  }> | null;
  /** 错误。 */
  error_message?: string | null;
  /** 上游生成状态，与是否已保存到本机分开。 */
  generation_status?: string;
  /** 本机保存状态。 */
  local_save_status?: string;
}

/** 读取任务适配器保存在本机的最新快照。 */
export const localTaskStates = async (
  store: LocalContentStore,
): Promise<Map<string, LocalTaskState>> =>
  new Map(
    (await store.list<LocalTaskState>("tasks")).map((row) => [
      String(row.value.id ?? row.id),
      row.value,
    ]),
  );

/** 对指定的未完成本地任务走统一 task handler 对账，再返回最新快照。 */
export const reconcileLocalTaskStates = async (
  store: LocalContentStore,
  ids: Iterable<string>,
  taskRequest?: LocalContentHandler,
): Promise<Map<string, LocalTaskState>> => {
  const unique = [...new Set([...ids].filter(Boolean))];
  if (unique.length === 0) return localTaskStates(store);
  const current = await localTaskStates(store);
  const request = taskRequest ?? (await import("./task-routes")).handleTaskRequest;
  for (const id of unique) {
    const task = current.get(id);
    if (task && ["succeeded", "failed", "canceled", "expired"].includes(task.status)) continue;
    try {
      await request({
        url: `/generation-tasks/${encodeURIComponent(id)}`,
        method: "get",
      });
    } catch {
      // 遗留任务可能不在本地任务库；保留现有快照，页面显示当前可证明状态。
    }
  }
  return localTaskStates(store);
};

/** 从本地视频提取等间隔画面；画面只在浏览器内生成。 */
export const extractVideoFrames = async (
  blob: Blob,
  fallbackDuration: number,
  count: number,
): Promise<{ frames: string[]; duration: number }> => {
  if (typeof document === "undefined")
    throw new LocalContentError("当前环境无法提取参考视频画面", 409, 68004);
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.src = url;
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error("参考视频无法读取"));
    });
    const duration =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : fallbackDuration;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new LocalContentError("浏览器无法提取参考视频画面", 409, 68004);
    const attempts = [
      { edge: 960, quality: 0.72 },
      { edge: 800, quality: 0.62 },
      { edge: 640, quality: 0.54 },
      { edge: 480, quality: 0.46 },
    ];
    let frames: string[] = [];
    for (const attempt of attempts) {
      const size = fitVideoFrame(video.videoWidth || 720, video.videoHeight || 1280, attempt.edge);
      canvas.width = size.width;
      canvas.height = size.height;
      frames = [];
      let total = 0;
      let exceeded = false;
      for (let index = 0; index < Math.max(1, count); index += 1) {
        const at = duration * ((index + 0.5) / Math.max(1, count));
        await seekVideo(video, Math.min(duration - 0.01, Math.max(0, at)));
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const frame = canvas.toDataURL("image/jpeg", attempt.quality);
        total += frame.length;
        if (total > VIDEO_FRAME_BASE64_LIMIT) {
          exceeded = true;
          break;
        }
        frames.push(frame);
      }
      if (!exceeded) {
        assertVideoFrameBudget(frames);
        return { frames, duration };
      }
    }
    throw new LocalContentError(
      "参考视频画面压缩后仍超过 8 MiB，请换更短或更简单的视频",
      413,
      68005,
    );
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
};

const fitVideoFrame = (
  width: number,
  height: number,
  maxEdge: number,
): { width: number; height: number } => {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
};

const seekVideo = async (video: HTMLVideoElement, at: number): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    video.onseeked = () => resolve();
    video.onerror = () => reject(new LocalContentError("参考视频跳转失败", 409, 68004));
    video.currentTime = at;
  });
};

/** 通过现有后台只读接口读取技能当前生效正文；无后台权限时返回 undefined。 */
export const readSkillText = async (name: string): Promise<SkillTextContext | undefined> => {
  try {
    const encoded = encodeURIComponent(name);
    const detail = await service.get<{
      name?: string;
      title?: string;
      body?: string;
      active_version?: number | null;
    } | null>(`/admin/agent/skills/${encoded}`, undefined, { silent: true });
    if (detail?.body) {
      return {
        name: detail.name ?? name,
        title: detail.title ?? name,
        version: detail.active_version ?? 0,
        body: detail.body,
      };
    }
    const version = detail?.active_version;
    if (!version) return undefined;
    const view = await service.get<{
      name?: string;
      title?: string;
      version?: number;
      body?: string;
    } | null>(`/admin/agent/skills/${encoded}/versions/${version}`, undefined, {
      silent: true,
    });
    if (!view?.body) return undefined;
    return {
      name: view.name ?? name,
      title: view.title ?? name,
      version: view.version ?? version,
      body: view.body,
    };
  } catch {
    return undefined;
  }
};

/** 先用后台只读接口取正文；普通用户无权限时走 local-runtime 的 skill_read。 */
export const resolveSkillText = async (
  dependencies: CreativeRouteDependencies,
  name: string,
): Promise<SkillTextContext | undefined> => {
  const direct = dependencies.readSkillText
    ? await dependencies.readSkillText(name)
    : await readSkillText(name);
  if (direct?.body) return direct;
  const raw = await dependencies.submitRuntimeTask({
    action: "agent.tool",
    idempotency_key: `skill-read:${name}`,
    payload: {
      name: "skill_read",
      args: { name },
      mode: "all",
    },
  });
  const result = readLocalRuntimeTask(raw).result;
  const data = recordOf(result?.data);
  const body = stringValue(data?.Body) || stringValue(data?.body) || stringValue(result?.text);
  if (!body) return undefined;
  return {
    name: stringValue(data?.Name) || stringValue(data?.name) || name,
    title: stringValue(data?.Title) || stringValue(data?.title) || name,
    version: numberValue(data?.Version ?? data?.version),
    body,
  };
};

/** 读取营销环节当前 effective 方法及其技能正文；无后台权限时返回 undefined。 */
export const readStepMethod = async (stepKey: string): Promise<StepMethodContext | undefined> => {
  try {
    const encoded = encodeURIComponent(stepKey);
    const detail = await service.get<{
      effective?: {
        source?: string;
        skill_name?: string;
        skill_title?: string;
        version?: number;
      };
      binding?: {
        source?: string;
        skill_name?: string;
        skill_title?: string;
        version?: number;
      };
    } | null>(`/admin/steps/${encoded}`, undefined, { silent: true });
    const effective = detail?.effective ?? detail?.binding;
    if (!effective) return undefined;
    const source = effective.source === "skill" ? "skill" : "builtin";
    const skillName = effective.skill_name ?? "";
    const skill = source === "skill" && skillName ? await readSkillText(skillName) : undefined;
    return {
      stepKey,
      source,
      ...(skillName && { skillName }),
      ...(effective.skill_title && { skillTitle: effective.skill_title }),
      ...(effective.version && { version: effective.version }),
      ...(skill?.body && { body: skill.body }),
    };
  } catch {
    return undefined;
  }
};
