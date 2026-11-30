import type {
  StoryboardSplitJob,
  StoryboardSplitShotDto,
  StoryboardSplitStatus,
} from "@/api/storyboard/type";

import { STORYBOARD_COLLECTION, type CreativeRouteDependencies } from "./creative-helpers";
import {
  fail,
  localResponse,
  pathParts,
  queryString,
  recordOf,
  stringField,
} from "./request-helpers";
import { readLocalRuntimeTask, runtimeText } from "./runtime";
import type { LocalContentRequest } from "./routes-types";

/** 本地保存的拆分镜任务和定位字段。 */
interface StoredStoryboardJob {
  /** 所属画布 ID。 */
  canvas_id: string;
  /** 分镜表节点 ID。 */
  node_id: string;
  /** 现有接口任务快照。 */
  view: StoryboardSplitJob;
}

const status = (value: string): StoryboardSplitStatus => {
  const normalized = value.toLowerCase();
  if (normalized === "pending" || normalized === "queued") return "pending";
  if (normalized === "succeeded" || normalized === "completed" || normalized === "done")
    return "succeeded";
  if (normalized === "failed" || normalized === "error") return "failed";
  return "running";
};

const shotsFromResult = (result: Record<string, unknown> | undefined): StoryboardSplitShotDto[] => {
  const shots = result?.shots;
  if (!Array.isArray(shots)) return [];
  return shots.flatMap((item): StoryboardSplitShotDto[] => {
    const shot = recordOf(item);
    if (!shot) return [];
    return [
      {
        scene: stringField(shot, "scene"),
        shot: stringField(shot, "shot"),
        camera: stringField(shot, "camera"),
        action: stringField(shot, "action"),
        dialogue: stringField(shot, "dialogue"),
        duration:
          typeof shot.duration === "number" && Number.isFinite(shot.duration) ? shot.duration : 5,
      },
    ];
  });
};

/**
 * 处理分镜表拆分镜任务的提交和补查。
 * @returns 已处理时返回现有任务 DTO，未认领路径返回 undefined
 */
export const handleStoryboardRequest = async (
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
) => {
  if (request.url.startsWith("/storyboards")) return undefined;
  const store = dependencies.getStore();
  const parts = pathParts(request.url);
  if (parts[0] !== "canvas" || parts[2] !== "storyboard" || parts[3] !== "split") return undefined;
  const canvasId = parts[1] ?? "";
  if (parts.length === 4 && request.method === "post") {
    const data = recordOf(request.data) ?? {};
    const nodeId = stringField(data, "node_id");
    if (!nodeId) fail("分镜表节点不能为空", 400, 30001);
    const active = (await store.list<StoredStoryboardJob>(STORYBOARD_COLLECTION.jobs))
      .map((row) => row.value)
      .find(
        (row) =>
          row.canvas_id === canvasId &&
          row.node_id === nodeId &&
          (row.view.status === "pending" || row.view.status === "running"),
      );
    if (active) fail("这张分镜表正在拆分", 409, 30014);
    const localId = dependencies.newId();
    const raw = await dependencies.submitRuntimeTask(
      {
        action: "storyboard.split",
        idempotency_key: localId,
        payload: { canvas_id: canvasId, node_id: nodeId, ...data },
      },
      request.signal,
    );
    const task = readLocalRuntimeTask(raw);
    const taskStatus = status(task.status);
    const job: StoryboardSplitJob = {
      id: task.id || localId,
      canvas_id: canvasId,
      node_id: nodeId,
      status: taskStatus,
      model: stringField(data, "model"),
      ...(taskStatus === "succeeded" && { shots: shotsFromResult(task.result) }),
      credits:
        typeof task.result?.credits === "number" && Number.isFinite(task.result.credits)
          ? task.result.credits
          : 0,
      ...(taskStatus === "failed" && {
        error: runtimeText(task.result) || "拆分镜失败",
      }),
    };
    await store.put<StoredStoryboardJob>(STORYBOARD_COLLECTION.jobs, job.id, {
      canvas_id: canvasId,
      node_id: nodeId,
      view: job,
    });
    await store.put(STORYBOARD_COLLECTION.runtimeTasks, localId, {
      job_id: job.id,
      task_id: task.id,
      canvas_id: canvasId,
      node_id: nodeId,
      idempotency_key: localId,
    });
    return localResponse(job);
  }
  if (parts.length === 5 && request.method === "get") {
    const jobId = parts[4] ?? "";
    const row = await store.get<StoredStoryboardJob>(STORYBOARD_COLLECTION.jobs, jobId);
    if (!row || row.canvas_id !== canvasId) return fail("任务不存在", 404, 30017);
    return localResponse(row.view);
  }
  if (parts.length === 5 && parts[4] === "active" && request.method === "get") {
    const nodeId = queryString(request, "node_id") ?? "";
    const active = (await store.list<StoredStoryboardJob>(STORYBOARD_COLLECTION.jobs))
      .map((row) => row.value)
      .find(
        (row) =>
          row.canvas_id === canvasId &&
          row.node_id === nodeId &&
          (row.view.status === "pending" || row.view.status === "running"),
      );
    return localResponse(active?.view ?? null);
  }
  return undefined;
};
