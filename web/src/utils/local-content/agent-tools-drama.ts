import type { AgentApprovalDto, AgentEditPayload } from "@/api/agent/type";
import type { BackendDramaView, BackendEpisodeView, BackendSegmentView } from "@/api/drama/type";

import { LocalContentError } from "./errors";
import { DRAMA_COLLECTION, type CreativeRouteDependencies } from "./creative-helpers";
import { handleDramaRequest } from "./drama-routes";
import { arrayField, numberField, recordOf, stringField } from "./request-helpers";
import { submitLocalRuntimeTask } from "./runtime";
import { newLocalId } from "./store";
import { agentTool } from "./agent-tools-schema";
import type { AgentToolContext, AgentToolResult } from "./agent-tools-schema";

/** 短剧专用工具声明。 */
export const dramaAgentTools = [
  agentTool(
    "drama_read",
    "读取当前短剧：overview 为项目、大纲、人物和各集摘要；episode 为单集全文；segments 为单集片段列表。修改前先读相关范围。",
    {
      scope: { type: "string", enum: ["overview", "episode", "segments"] },
      episode_no: { type: "integer", minimum: 1, maximum: 100000 },
    },
    ["scope"],
  ),
  agentTool(
    "drama_update_outline",
    "申请修改当前短剧大纲或人物传记。必须经用户审批后才能写入本地短剧。",
    {
      reason: { type: "string", maxLength: 500 },
      outline_md: { type: "string" },
      characters_md: { type: "string" },
    },
  ),
  agentTool(
    "drama_update_episode",
    "申请修改指定集的标题、梗概或剧本。必须审批；锁定集只能改标题。",
    {
      reason: { type: "string", maxLength: 500 },
      episode_no: { type: "integer", minimum: 1, maximum: 100000 },
      title: { type: "string", maxLength: 255 },
      synopsis: { type: "string" },
      script_md: { type: "string" },
    },
    ["episode_no"],
  ),
  agentTool(
    "drama_update_segment",
    "申请修改当前短剧片段的提示词或秒数。必须审批。",
    {
      reason: { type: "string", maxLength: 500 },
      segment_id: { type: "string" },
      prompt: { type: "string" },
      seconds: { type: "integer", minimum: 1 },
    },
    ["segment_id"],
  ),
  agentTool(
    "drama_run_job",
    "申请运行短剧任务。先估价并展示积分，用户批准后才提交本地短剧任务。",
    {
      reason: { type: "string", maxLength: 500 },
      step: {
        type: "string",
        enum: ["scripts", "breakdown", "asset_prompts", "storyboard", "compose"],
      },
      episodes: {
        type: "array",
        maxItems: 200,
        items: { type: "integer", minimum: 1, maximum: 100000 },
      },
      ratio: { type: "string", enum: ["9:16", "16:9", "21:9", "3:4", "4:3", "1:1"] },
      max_seconds: { type: "integer", minimum: 4, maximum: 60 },
    },
    ["step", "episodes"],
  ),
];

/** 本地集记录。 */
interface StoredEpisode {
  /** 所属短剧。 */
  drama_id: string;
  /** 集视图。 */
  view: BackendEpisodeView;
}

/** 本地片段记录。 */
interface StoredSegment {
  /** 所属短剧。 */
  drama_id: string;
  /** 集号。 */
  episode_no: number;
  /** 片段视图。 */
  view: BackendSegmentView;
}

/** 审批中保存的本地短剧操作。 */
interface LocalDramaOperation {
  /** 操作类型。 */
  operation: "outline" | "episode" | "segment" | "job";
  /** 短剧 ID。 */
  drama_id: string;
  /** 集号。 */
  episode_no?: number;
  /** 片段 ID。 */
  segment_id?: string;
  /** 写请求正文。 */
  body: Record<string, unknown>;
  /** 创建审批时的 revision。 */
  revision?: number;
}

/**
 * 为一次工具调用创建短剧处理器依赖。
 * @param context Agent 工具上下文
 * @returns 本地短剧处理器依赖
 */
const dramaDependencies = (context: AgentToolContext): CreativeRouteDependencies => ({
  getStore: () => context.store,
  newId: newLocalId,
  now: () => new Date().toISOString(),
  submitRuntimeTask: (task, signal) => submitLocalRuntimeTask(task, signal),
});

/**
 * 找当前画布对应的短剧。
 * @param context 工具上下文
 * @returns 本地短剧
 */
const currentDrama = async (context: AgentToolContext): Promise<BackendDramaView> => {
  const rows = await context.store.list<BackendDramaView>(DRAMA_COLLECTION.dramas);
  const drama = rows.map((row) => row.value).find((item) => item.canvas_id === context.canvasId);
  if (!drama) throw new LocalContentError("当前画布不是短剧项目", 404, 67001);
  return drama;
};

/**
 * 读取一集。
 * @param context 工具上下文
 * @param dramaId 短剧 ID
 * @param episodeNo 集号
 * @returns 集视图
 */
const requireEpisode = async (
  context: AgentToolContext,
  dramaId: string,
  episodeNo: number,
): Promise<StoredEpisode> => {
  const row = await context.store.get<StoredEpisode>(
    DRAMA_COLLECTION.episodes,
    `${dramaId}:${episodeNo}`,
  );
  if (!row || row.drama_id !== dramaId) {
    throw new LocalContentError("这一集不存在", 404, 67001);
  }
  return row;
};

/**
 * 执行 drama_read。
 * @param context 工具上下文
 * @param args 工具参数
 * @returns 只读结果
 */
const readDrama = async (
  context: AgentToolContext,
  args: Record<string, unknown>,
): Promise<AgentToolResult> => {
  const drama = await currentDrama(context);
  const scope = stringField(args, "scope");
  if (scope === "overview") {
    const episodes = (await context.store.list<StoredEpisode>(DRAMA_COLLECTION.episodes))
      .filter((row) => row.value.drama_id === drama.id)
      .map((row) => row.value.view)
      .sort((left, right) => left.no - right.no)
      .map((episode) => ({
        no: episode.no,
        title: episode.title,
        synopsis: episode.synopsis,
        locked: episode.locked,
        script_status: episode.script_status,
        segment_count: episode.segment_count,
      }));
    return {
      content: JSON.stringify({
        project: drama,
        episodes,
      }),
    };
  }
  const episodeNo = numberField(args, "episode_no");
  if (!episodeNo || !Number.isInteger(episodeNo) || episodeNo < 1) {
    throw new LocalContentError("episode_no 必须是从 1 开始的整数", 400, 59012);
  }
  const episode = await requireEpisode(context, drama.id, episodeNo);
  if (scope === "episode") return { content: JSON.stringify(episode.view) };
  if (scope === "segments") {
    const segments = (await context.store.list<StoredSegment>(DRAMA_COLLECTION.segments))
      .filter(
        (row) => row.value.drama_id === drama.id && row.value.episode_no === Number(episodeNo),
      )
      .map((row) => row.value.view)
      .sort((left, right) => left.seq - right.seq);
    return { content: JSON.stringify({ episode: episode.view, segments }) };
  }
  throw new LocalContentError("scope 只能是 overview / episode / segments", 400, 59012);
};

/**
 * 构造通用修改审批。
 * @param title 标题
 * @param reason 理由
 * @param before 修改前
 * @param after 修改后
 * @param local 本地执行数据
 * @param quoteCredits 预估积分
 * @returns 工具结果
 */
const editApproval = (
  title: string,
  reason: string,
  before: string,
  after: string,
  local: LocalDramaOperation,
  quoteCredits = 0,
): AgentToolResult => {
  const payload: AgentEditPayload & {
    local_drama: LocalDramaOperation;
    quote_credits: number;
  } = {
    title,
    reason: reason.slice(0, 500),
    before,
    after,
    local_drama: local,
    quote_credits: quoteCredits,
  };
  return {
    content: "修改已提交给用户确认，批准后才会写入本地短剧。",
    pause: true,
    approval: {
      kind: "edit",
      payload: payload as unknown as Record<string, unknown>,
      local_drama: local as unknown as Record<string, unknown>,
    },
  };
};

/**
 * 执行短剧读取和写审批工具。
 * @param context 工具上下文
 * @param name 工具名
 * @param args 工具参数
 * @returns 工具结果
 */
export const executeDramaTool = async (
  context: AgentToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult | undefined> => {
  if (!name.startsWith("drama_")) return undefined;
  if (context.mode !== "drama") {
    throw new LocalContentError("短剧工具只在短剧助手模式可用", 409, 59012);
  }
  if (name === "drama_read") return readDrama(context, args);
  const drama = await currentDrama(context);
  const reason = stringField(args, "reason").slice(0, 500);
  if (name === "drama_update_outline") {
    const outline = typeof args.outline_md === "string" ? args.outline_md : undefined;
    const characters = typeof args.characters_md === "string" ? args.characters_md : undefined;
    if (outline === undefined && characters === undefined) {
      throw new LocalContentError("outline_md 和 characters_md 至少传一个", 400, 59012);
    }
    return editApproval(
      "修改短剧大纲",
      reason,
      `大纲：${drama.outline_md}\n人物：${drama.characters_md}`,
      `大纲：${outline ?? drama.outline_md}\n人物：${characters ?? drama.characters_md}`,
      {
        operation: "outline",
        drama_id: drama.id,
        revision: drama.revision,
        body: {
          ...(outline !== undefined && { outline_md: outline }),
          ...(characters !== undefined && { characters_md: characters }),
        },
      },
    );
  }
  if (name === "drama_update_episode") {
    const episodeNo = numberField(args, "episode_no");
    if (!episodeNo || !Number.isInteger(episodeNo) || episodeNo < 1) {
      throw new LocalContentError("episode_no 必须是从 1 开始的整数", 400, 59012);
    }
    const episode = (await requireEpisode(context, drama.id, episodeNo)).view;
    const body = {
      ...(typeof args.title === "string" && { title: args.title }),
      ...(typeof args.synopsis === "string" && { synopsis: args.synopsis }),
      ...(typeof args.script_md === "string" && { script_md: args.script_md }),
    };
    if (Object.keys(body).length === 0) {
      throw new LocalContentError("没有要修改的集字段", 400, 59012);
    }
    if (
      episode.locked &&
      (typeof args.script_md === "string" || typeof args.synopsis === "string")
    ) {
      throw new LocalContentError("这一集已拆解资产，剧本和梗概已锁定", 409, 67005);
    }
    return editApproval(
      `修改第 ${episodeNo} 集`,
      reason,
      JSON.stringify({
        title: episode.title,
        synopsis: episode.synopsis,
        script_md: episode.script_md,
      }),
      JSON.stringify({ ...episode, ...body }),
      {
        operation: "episode",
        drama_id: drama.id,
        episode_no: episodeNo,
        revision: episode.revision,
        body,
      },
    );
  }
  if (name === "drama_update_segment") {
    const segmentId = stringField(args, "segment_id");
    const row = await context.store.get<StoredSegment>(DRAMA_COLLECTION.segments, segmentId);
    if (!row || row.drama_id !== drama.id) {
      throw new LocalContentError("片段不存在", 404, 67009);
    }
    const body = {
      ...(typeof args.prompt === "string" && { prompt: args.prompt }),
      ...(typeof args.seconds === "number" && { seconds: args.seconds }),
    };
    if (Object.keys(body).length === 0) {
      throw new LocalContentError("prompt 和 seconds 至少传一个", 400, 59012);
    }
    return editApproval(
      `修改第 ${row.episode_no} 集片段`,
      reason,
      JSON.stringify({ prompt: row.view.prompt, seconds: row.view.seconds }),
      JSON.stringify({ prompt: row.view.prompt, seconds: row.view.seconds, ...body }),
      {
        operation: "segment",
        drama_id: drama.id,
        episode_no: row.episode_no,
        segment_id: segmentId,
        revision: row.view.revision,
        body,
      },
    );
  }
  if (name === "drama_run_job") {
    const step = stringField(args, "step");
    if (!["scripts", "breakdown", "asset_prompts", "storyboard", "compose"].includes(step)) {
      throw new LocalContentError("step 不合法", 400, 59012);
    }
    const episodes = arrayField(args, "episodes").filter(
      (item): item is number => typeof item === "number" && Number.isInteger(item) && item > 0,
    );
    const body = {
      step,
      episodes,
      ...(typeof args.ratio === "string" && { ratio: args.ratio }),
      ...(typeof args.max_seconds === "number" && { max_seconds: args.max_seconds }),
    };
    const response = await handleDramaRequest(dramaDependencies(context), {
      url: `/dramas/${encodeURIComponent(drama.id)}/estimate`,
      method: "post",
      data: body,
      signal: context.signal,
    });
    const quoteCredits = numberField(recordOf(response?.data), "credits");
    return editApproval(
      `运行短剧任务：${step}`,
      reason,
      `项目：${drama.title}\n当前阶段：${drama.phase}\n集：${episodes.join("、") || "自动"}`,
      `提交 ${step} 任务，预计 ${quoteCredits} 积分；批准后才创建任务。`,
      {
        operation: "job",
        drama_id: drama.id,
        body,
      },
      quoteCredits,
    );
  }
  throw new LocalContentError(`不支持的短剧工具：${name}`, 400, 59012);
};

/**
 * 执行已批准的短剧修改；由 Agent routes 审批决定流程调用。
 * @param context 工具上下文
 * @param _runId Agent 运行 ID
 * @param approval 已批准审批
 * @returns 本地处理器原始结果
 */
export const executeApprovedDrama = async (
  context: AgentToolContext,
  _runId: string,
  approval: AgentApprovalDto,
): Promise<unknown> => {
  if (approval.kind !== "edit") {
    throw new LocalContentError("审批类型不是短剧修改", 400, 59012);
  }
  const payload = recordOf(approval.payload) ?? {};
  const raw =
    recordOf(payload.local_drama) ?? recordOf(recordOf(payload.payload)?.local_drama) ?? {};
  const operation = stringField(raw, "operation");
  const dramaId = stringField(raw, "drama_id");
  const body = recordOf(raw.body) ?? {};
  const revision = numberField(raw, "revision");
  let request: { url: string; method: "patch" | "post"; data: Record<string, unknown> };
  if (operation === "outline") {
    request = {
      url: `/dramas/${encodeURIComponent(dramaId)}`,
      method: "patch",
      data: { revision, ...body },
    };
  } else if (operation === "episode") {
    request = {
      url: `/dramas/${encodeURIComponent(dramaId)}/episodes/${numberField(raw, "episode_no") ?? 0}`,
      method: "patch",
      data: { revision, ...body },
    };
  } else if (operation === "segment") {
    request = {
      url: `/drama-segments/${encodeURIComponent(stringField(raw, "segment_id"))}`,
      method: "patch",
      data: { revision, ...body },
    };
  } else if (operation === "job") {
    request = {
      url: `/dramas/${encodeURIComponent(dramaId)}/jobs`,
      method: "post",
      data: body,
    };
  } else {
    throw new LocalContentError("审批缺少可执行的短剧操作", 409, 59012);
  }
  const response = await handleDramaRequest(dramaDependencies(context), {
    ...request,
    signal: context.signal,
  });
  return response?.data;
};
