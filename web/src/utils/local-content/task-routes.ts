import type { CreateTaskRequest, TaskView } from "@/api/generation-task/type";
import { credentialIdForModelKind } from "@/store/models";
import { getCurrentUserId } from "@/utils/storage/user-id";
import { LocalContentError } from "./errors";
import type { LocalContentHandler } from "./routes-types";
import type { LocalContentStore } from "./store";
import { prepareRuntimeInput, saveTaskOutput, type RuntimeRequest } from "./task-media";

/** 计算状态与设备保存状态分别记录，任务上下文只保存在设备。 */
interface LocalTask extends TaskView {
  /** 上游生成结果，与设备写入状态分别记录。 */
  generation_status?: string;
  /** 当前设备的持久化状态。 */
  local_save_status?: string;
  /** 服务器临时产物是否已经完整就绪。 */
  memory_status?: string;
  /** 临时产物领取失败后是否仍可重试。 */
  recoverable?: boolean;
  /** 仅保存在设备上的原始输入。 */
  input?: Record<string, unknown>;
}
/** 付费提交前持久化的恢复上下文。 */
interface Submission {
  /** 参考文件替换为临时运行时编号后的输入。 */
  runtimeInput?: Record<string, unknown>;
  /** 已受理的服务器回执编号。 */
  taskId?: string;
  /** 仅保存在设备上的原始提交正文。 */
  body?: CreateTaskRequest;
  /** 原本绑定的本地节点。 */
  nodeId?: string;
  /** 未能查到回执时下一次只读查询的最早时间。 */
  nextLookupAt?: number;
}
/** 可替换的设备和计算边界，用于验证付费重试及空间不足。 */
export interface TaskRouteDependencies {
  /** 捕获当前账号的存储。 */
  getStore: () => LocalContentStore;
  /** 专用的受限内存计算入口。 */
  request: RuntimeRequest;
  /** 只下载绑定产物的入口。 */
  download?: (id: string, signal?: AbortSignal) => Promise<Blob>;
  /** 创建本地文件和请求标识。 */
  nextId?: () => string;
}
const terminal = (task: LocalTask) =>
  ["succeeded", "failed", "canceled", "expired"].includes(task.status);
const publicTask = (task: LocalTask) => {
  const { input: _input, ...view } = task;
  return view;
};
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** 将运行时最小快照补全为现有任务 DTO，保留画布/节点与本机提示词。 */
function mergeRuntime(current: LocalTask, raw: unknown): LocalTask {
  const runtime = asObject(raw);
  const status = runtime.status === "unknown" ? "failed" : runtime.status;
  return {
    ...current,
    ...runtime,
    id: String(runtime.id ?? current.id),
    status: (status ?? current.status) as LocalTask["status"],
    canvas_id: current.canvas_id,
    node_id: current.node_id,
    kind: current.kind,
    input: current.input,
    prompt: current.prompt,
    version: Math.max(current.version + 1, Number(runtime.version ?? 0)),
  };
}

/** 从设备上已确认保存的上下文恢复任务，服务端回执不保存提示词或画布。 */
function restoreTask(body: CreateTaskRequest, nodeId: string, raw: Partial<LocalTask>): LocalTask {
  const task = mergeRuntime(
    {
      id: String(raw.id),
      canvas_id: body.canvas_id || null,
      node_id: nodeId,
      kind: body.kind,
      model_id: body.model_id,
      status: "pending",
      progress: null,
      outputs: null,
      error_code: null,
      error_message: null,
      credits: 0,
      charged_credits: null,
      version: 0,
      deadline_at: null,
      created_at: new Date().toISOString(),
      submitted_at: null,
      finished_at: null,
      input: body.input,
      prompt: typeof body.input.prompt === "string" ? body.input.prompt : "",
    },
    raw,
  );
  /** 上游完成也须经过领取；不能把服务器内存里的完成状态当作本机保存成功。 */
  task.status = task.status === "succeeded" ? "finalizing" : task.status;
  return task;
}

/** 一个请求内捕获同一用户的仓库；之后的异步写入不能跟随账号变化。 */
export function createTaskHandler(deps: TaskRouteDependencies): LocalContentHandler {
  const nextId =
    deps.nextId ?? (() => String(Date.now() * 1000 + Math.floor(Math.random() * 1000)));
  const download =
    deps.download ??
    (async () => {
      throw new Error("文件领取通道未接通");
    });

  const refresh = async (store: LocalContentStore, current: LocalTask, signal?: AbortSignal) => {
    if (terminal(current)) return current;
    let updated = mergeRuntime(
      current,
      await deps.request({
        url: `/local-runtime/tasks/${current.id}`,
        method: "get",
        signal,
      }),
    );
    if (
      updated.generation_status === "succeeded" &&
      updated.memory_status &&
      updated.memory_status !== "ready"
    ) {
      /** 服务端可能只领取了一部分产物，此时输出数组尚不完整，不能按当前数组下标认领。 */
      updated = {
        ...updated,
        status:
          updated.memory_status === "failed" && updated.recoverable === false
            ? "failed"
            : "finalizing",
        local_save_status: "failed",
        outputs: current.outputs,
      };
    } else if (updated.memory_status === "ready" && !updated.outputs?.length) {
      updated = {
        ...updated,
        status: "failed",
        local_save_status: "failed",
        error_code: "LOCAL_OUTPUT_MISSING",
        error_message: "生成已结束，但没有返回可保存的内容；请联系客服核查，不会自动重新生成",
      };
    } else if (updated.generation_status === "succeeded" || updated.status === "succeeded") {
      try {
        if (!updated.outputs?.length) throw new Error("生成已完成，产物暂不可领取");
        const outputs = [];
        for (const [index, output] of updated.outputs.entries()) {
          outputs.push(
            await saveTaskOutput(store, updated, output, index, nextId, download, signal),
          );
        }
        updated = {
          ...updated,
          outputs,
          status: "succeeded",
          local_save_status: "succeeded",
          error_code: null,
          error_message: null,
          version: updated.version + 1,
        };
      } catch (error) {
        /** 服务器产物仍可领取。保持进行中，下一次只重试下载和设备写入。 */
        updated = {
          ...updated,
          status: "finalizing",
          generation_status: "succeeded",
          local_save_status: "failed",
          outputs: current.outputs,
          error_code: "LOCAL_SAVE_FAILED",
          error_message:
            error instanceof DOMException && error.name === "QuotaExceededError"
              ? "本机空间不足，生成已完成；释放空间后可继续保存，不会重新计费"
              : "生成已完成，保存到本机失败；稍后将继续保存，不会重新计费",
          version: updated.version + 1,
        };
      }
    }
    return (await store.update<LocalTask>("tasks", String(updated.id), (latest) =>
      latest && terminal(latest)
        ? latest
        : {
            ...updated,
            version: Math.max(updated.version, (latest?.version ?? 0) + 1),
          },
    ))!;
  };

  const submitOne = async (
    store: LocalContentStore,
    body: CreateTaskRequest,
    nodeId: string,
    key: string,
    signal?: AbortSignal,
  ) => {
    let pending = await store.get<Submission>("task-submissions", key);
    /** 重试已持久化的同一任务时，模型与凭据必须沿用首次点击时冻结的正文。 */
    if (pending?.body) body = pending.body;
    if (pending?.taskId) {
      const existing = await store.get<LocalTask>("tasks", pending.taskId);
      if (existing) return existing;
    }
    if (!pending?.runtimeInput) {
      pending = {
        runtimeInput: await prepareRuntimeInput(store, body.input, deps.request, signal),
      };
      /** 付费请求前先确认设备可写，并保存恢复重试所需的上下文。 */
      await store.put("task-submissions", key, { ...pending, body, nodeId });
    }
    const raw = await deps.request<Partial<LocalTask>>({
      url: "/local-runtime/tasks",
      method: "post",
      signal,
      idempotencyKey: key,
      data: {
        model_key: body.model_id,
        input: pending.runtimeInput,
        idempotency_key: key,
        ...(body.credential_id ? { credential_ref: body.credential_id } : {}),
      },
    });
    if (!raw.id) throw new LocalContentError("计算服务未返回任务编号，请沿用本次请求重试", 502);
    const task = restoreTask(body, nodeId, raw);
    /** 后台认领可能已推进任务；迟到的受理响应只创建缺失记录，不能覆盖本机的新状态和产物。 */
    const saved = await store.update<LocalTask>(
      "tasks",
      String(task.id),
      (latest) => latest ?? task,
    );
    if (!saved) throw new LocalContentError("本地任务保存失败", 507);
    await store.update<Submission>("task-submissions", key, (current) => {
      const persisted = current ?? pending;
      return {
        ...persisted,
        body: persisted.body ?? body,
        nodeId: persisted.nodeId ?? nodeId,
        runtimeInput: persisted.runtimeInput ?? pending.runtimeInput,
        taskId: String(saved.id),
      };
    });
    return saved;
  };

  const recoverSubmissions = async (store: LocalContentStore, signal?: AbortSignal) => {
    for (const { id: key, value: pending } of await store.list<Submission>("task-submissions")) {
      if (!pending.body || !pending.nodeId) continue;
      if (pending.taskId && (await store.get("tasks", pending.taskId))) continue;
      if ((pending.nextLookupAt ?? 0) > Date.now()) continue;
      try {
        /** 只认领此前已受理的任务。未找到回执时不自动创建新的付费请求。 */
        const found = await deps.request<Partial<LocalTask>[]>({
          url: "/local-runtime/tasks",
          method: "get",
          params: { idempotency_key: key },
          signal,
        });
        const raw = found[0];
        if (!raw?.id) {
          await store.put("task-submissions", key, {
            ...pending,
            nextLookupAt: Date.now() + 30_000,
          });
          continue;
        }
        const task = restoreTask(pending.body, pending.nodeId, raw);
        const saved = await store.update<LocalTask>(
          "tasks",
          String(task.id),
          (latest) => latest ?? task,
        );
        if (!saved) throw new LocalContentError("本地任务保存失败", 507);
        await store.update<Submission>("task-submissions", key, (current) => ({
          ...(current ?? pending),
          body: current?.body ?? pending.body,
          nodeId: current?.nodeId ?? pending.nodeId,
          runtimeInput: current?.runtimeInput ?? pending.runtimeInput,
          taskId: String(saved.id),
        }));
      } catch {
        signal?.throwIfAborted();
        /** 网络恢复或释放本机空间后再认领，原始上下文与幂等键继续保留。 */
      }
    }
  };

  return async (req) => {
    if (!/^\/generation-tasks(?:\/|$)/.test(req.url)) return undefined;
    req.signal?.throwIfAborted();
    const store = deps.getStore();
    if (req.url === "/generation-tasks" && req.method === "post") {
      const body = req.data as CreateTaskRequest;
      if (!body?.model_id || !body.kind || !body.node_id || !body.input) {
        throw new LocalContentError("生成参数不完整", 400);
      }
      const nodes = body.node_ids?.length ? body.node_ids : [body.node_id];
      if (nodes.length > 4) throw new LocalContentError("一次最多生成四份作品", 400);
      const credentialId = body.credential_id ?? credentialIdForModelKind(body.kind) ?? undefined;
      const pinnedBody = credentialId ? { ...body, credential_id: credentialId } : body;
      const click = req.idempotencyKey ?? nextId();
      const items = [];
      for (const [index, nodeId] of nodes.entries()) {
        try {
          const task = await submitOne(store, pinnedBody, nodeId, `${click}:${index}`, req.signal);
          items.push({ node_id: nodeId, task: publicTask(task) });
        } catch (error) {
          const failure = error as { status?: number; code?: unknown; message?: string };
          /** 网络或服务暂不可用交由统一入口沿用同键重试，确定的业务拒绝按节点返回。 */
          if (!failure.status || failure.status >= 500) throw error;
          items.push({
            node_id: nodeId,
            error: {
              status: failure.status,
              code: typeof failure.code === "number" ? failure.code : 59001,
              message: failure.message ?? "任务未能提交",
            },
          });
        }
      }
      return { data: { items } };
    }
    const one = /^\/generation-tasks\/([^/]+)(\/cancel)?$/.exec(req.url);
    if (one) {
      const current = await store.get<LocalTask>("tasks", one[1]!);
      if (!current) throw new LocalContentError("本机找不到此生成记录，请先迁移旧记录", 404);
      if (one[2] && req.method === "post") {
        const updated = terminal(current)
          ? current
          : mergeRuntime(
              current,
              await deps.request({
                url: `/local-runtime/tasks/${current.id}/cancel`,
                method: "post",
                signal: req.signal,
              }),
            );
        const saved = await store.update<LocalTask>("tasks", String(updated.id), (latest) =>
          latest && terminal(latest)
            ? latest
            : { ...updated, version: Math.max(updated.version, (latest?.version ?? 0) + 1) },
        );
        return { data: publicTask(saved!) };
      }
      if (req.method === "get")
        return { data: publicTask(await refresh(store, current, req.signal)) };
      return undefined;
    }
    if (req.url !== "/generation-tasks" || req.method !== "get") return undefined;
    await recoverSubmissions(store, req.signal);
    const params = req.params ?? {};
    const ids = params.ids ? new Set(String(params.ids).split(",")) : undefined;
    const rows = (await store.list<LocalTask>("tasks"))
      .map(({ value }) => value)
      .filter((task) => !ids || ids.has(String(task.id)))
      .filter((task) => params.status !== "active" || !terminal(task))
      .filter(
        (task) =>
          !params.node_id ||
          (task.node_id === params.node_id && task.canvas_id === params.canvas_project_id),
      )
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const data = [];
    for (const row of rows) {
      try {
        data.push(publicTask(await refresh(store, row, req.signal)));
      } catch {
        req.signal?.throwIfAborted();
        data.push(publicTask(row));
      }
    }
    return { data };
  };
}

/** 浏览器当前账号的生成入口。 */
export const handleTaskRequest: LocalContentHandler = async (request) => {
  const userId = getCurrentUserId();
  const assertUser = () => {
    if (!userId || getCurrentUserId() !== userId) {
      throw new LocalContentError("登录账号已变化，请重新打开作品", 401, 59003);
    }
  };
  assertUser();
  const [{ getLocalContentStore, newLocalId }, { requestLocalRuntime, downloadRuntimeFile }] =
    await Promise.all([import("./store"), import("./remote")]);
  assertUser();
  const store = getLocalContentStore(userId!);
  return createTaskHandler({
    getStore: () => store,
    nextId: newLocalId,
    request: async <T>(runtimeRequest: Parameters<RuntimeRequest>[0]) => {
      assertUser();
      const value = await requestLocalRuntime<T>(runtimeRequest);
      assertUser();
      return value;
    },
    download: async (id, signal) => {
      assertUser();
      const blob = await downloadRuntimeFile(id, signal);
      assertUser();
      return blob;
    },
  })(request);
};
