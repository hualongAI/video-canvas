import type { MigrationPage, MigrationRemoteFile, MigrateRemoteContentSource } from "./migration";
import { readLegacyContent, readLegacyFile } from "./remote";

/** 旧云端只读请求能力。 */
export interface LegacyReader {
  /**
   * 读取旧业务接口。
   * @param url 本站相对地址。
   * @param params 查询参数。
   * @param signal 取消信号。
   */
  read<T>(url: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<T>;
  /**
   * 读取旧素材文件。
   * @param id 素材 ID。
   * @param signal 取消信号。
   */
  file(id: string, signal?: AbortSignal): Promise<Blob>;
}

/** 默认旧数据读取器。 */
const DEFAULT_READER: LegacyReader = {
  read: readLegacyContent,
  file: readLegacyFile,
};

/** 旧数据迁移实际覆盖范围。 */
export const LEGACY_MIGRATION_COVERAGE = {
  /** 会迁入的本地集合。 */
  collections: [
    "canvas-projects",
    "assets",
    "folders",
    "library",
    "generated",
    "conversations",
    "conversation-records",
    "agent.sessions",
    "agent.events",
    "agent.runs",
    "agent.approvals",
    "agent.watches",
    "agent.feedback",
    "drama.dramas",
    "drama.episodes",
    "drama.jobs",
    "drama.segments",
    "drama.prompts",
    "marketing.projects",
    "marketing.rounds",
    "marketing.scripts",
  ],
  /** 是否迁移文档引用到的旧素材文件。 */
  files: true,
  /** 旧接口没有可靠全量入口而明确不迁移的内容。 */
  omitted: [
    "短剧原始长文：迁移剧本、大纲、分集和片段，不复制只存在于旧 source_token 的原文单元缓存",
    "短剧专属资产目录与资产提示词缓存：旧接口没有与本地 drama.assets / drama.assetPrompts 对应的全量读取入口",
    "分镜拆分历史：旧接口只能按画布和节点查询，没有全量列表",
    "不在资产库、生成历史或任何作品中出现的孤立素材：旧接口没有全量素材列表",
    "已完成短剧任务、Agent 运行时内部快照：只迁移可从事件和历史接口还原的可见内容",
    "旧云端仍在运行的生成任务：保留历史快照，但新本地 runtime 不能续查旧任务 ID",
    "生成运行时快照：服务器任务回执不包含提示词或作品正文",
    "账户、API Key、Token、Cookie 和权限数据",
  ],
} as const;

/** 创建默认迁移源的可选依赖。 */
export interface LegacyMigrationSourceOptions {
  /** 替换旧内容读取器；默认使用 remote.ts。 */
  readContent?: LegacyReader["read"];
  /** 替换旧文件读取器；默认使用 remote.ts。 */
  readFile?: LegacyReader["file"];
  /** 远端数据的幂等来源标识。 */
  sourceKey?: string;
}

/**
 * 使用 remote.ts 的只读函数构建完整本地迁移源。
 * 不调用任何旧写接口，也不删除旧数据。
 * @param options 可替换的只读函数和幂等来源标识。
 * @returns 可交给本地存储管理组件的迁移配置。
 */
export function createLegacyMigrationSource(
  options: LegacyMigrationSourceOptions = {},
): MigrateRemoteContentSource {
  const reader: LegacyReader = {
    read: options.readContent ?? DEFAULT_READER.read,
    file: options.readFile ?? DEFAULT_READER.file,
  };
  return {
    sourceKey: options.sourceKey ?? "legacy-cloud-v1",
    remoteRead: async ({ signal }) => loadLegacyPage(reader, signal),
    remoteFile: (file, signal) => reader.file(assetIdFromReference(file.sourceUrl), signal),
  };
}

/** 读取并组合有全量旧接口入口的创作内容。 */
async function loadLegacyPage(reader: LegacyReader, signal?: AbortSignal): Promise<MigrationPage> {
  const collections = new Map<string, Map<string, unknown>>();
  const put = (collection: string, id: string, value: unknown) => {
    const records = collections.get(collection) ?? new Map<string, unknown>();
    records.set(id, value);
    collections.set(collection, records);
  };

  const canvases = await loadCanvases(reader, signal);
  for (const canvas of canvases) {
    put("canvas-projects", String(canvas.id ?? ""), canvas);
  }
  await loadConversations(reader, collections, signal);
  await loadAssetLibrary(reader, collections, signal);
  await loadAgentContent(reader, collections, canvases, signal);
  await loadDramas(reader, collections, signal);
  await loadMarketing(reader, collections, signal);
  await loadDramaPrompts(reader, collections, signal);

  const values = Array.from(collections, ([name, records]) => ({
    name,
    records: Array.from(records, ([id, value]) => ({ id, value })).filter((record) => record.id),
  }));
  return {
    collections: values,
    files: collectRemoteFiles(values),
    nextCursor: null,
  };
}

/** 分页读取画布详情。 */
async function loadCanvases(
  reader: LegacyReader,
  signal?: AbortSignal,
): Promise<Record<string, unknown>[]> {
  return readAllPaginated(
    reader,
    "/canvas",
    100,
    async (summary, readSignal) =>
      reader.read<Record<string, unknown>>(
        `/canvas/${encodeURIComponent(String(summary.id ?? ""))}`,
        undefined,
        readSignal,
      ),
    signal,
  );
}

/** 迁移首页对话和全部记录。 */
async function loadConversations(
  reader: LegacyReader,
  target: Map<string, Map<string, unknown>>,
  signal?: AbortSignal,
): Promise<void> {
  const conversations = await reader.read<Array<Record<string, unknown>> | null>(
    "/conversations",
    undefined,
    signal,
  );
  for (const conversation of conversations ?? []) {
    const id = String(conversation.id ?? "");
    if (!id) continue;
    putRecord(target, "conversations", id, conversation);
    let before: string | undefined;
    do {
      const page = await reader.read<{
        items: Array<Record<string, unknown>> | null;
        next?: string | null;
      }>(
        `/conversations/${encodeURIComponent(id)}/records`,
        { ...(before ? { before } : {}), limit: 100 },
        signal,
      );
      for (const record of page.items ?? []) {
        const recordId = String(record.id ?? "");
        if (!recordId) continue;
        putRecord(target, "conversation-records", recordId, {
          ...record,
          input: record.input ?? {},
          tasks: record.tasks ?? [],
          submit_errors: record.submit_errors ?? [],
        });
      }
      before = page.next ?? undefined;
    } while (before);
  }
}

/** 迁移资产文件夹、资产库归属和生成历史，不要求素材还被画布引用。 */
async function loadAssetLibrary(
  reader: LegacyReader,
  target: Map<string, Map<string, unknown>>,
  signal?: AbortSignal,
): Promise<void> {
  const folderResponse = await reader.read<{ items: Array<Record<string, unknown>> | null }>(
    "/asset-folders",
    undefined,
    signal,
  );
  for (const folder of folderResponse.items ?? []) {
    const id = String(folder.id ?? "");
    if (id) putRecord(target, "folders", id, folder);
  }

  await readCursorPages(reader, "/asset-library/items", {}, signal, (item) => {
    const id = String(item.id ?? "");
    if (id) putRecord(target, "library", id, item);
    const asset = isObject(item.asset) ? item.asset : undefined;
    const assetId = firstId(asset?.id);
    if (asset && assetId) putRecord(target, "assets", assetId, asset);
  });

  for (const kind of ["image", "video", "audio"] as const) {
    await readCursorPages(reader, "/assets/generated", { kind }, signal, (item) => {
      const asset = isObject(item.asset) ? item.asset : undefined;
      const assetId = firstId(asset?.id);
      if (!asset || !assetId) return;
      putRecord(target, "assets", assetId, asset);
      putRecord(target, "generated", assetId, item);
    });
  }
}

/** 迁移每个画布的 Agent 会话和完整事件历史。 */
async function loadAgentContent(
  reader: LegacyReader,
  target: Map<string, Map<string, unknown>>,
  canvases: readonly Record<string, unknown>[],
  signal?: AbortSignal,
): Promise<void> {
  for (const canvas of canvases) {
    const canvasId = String(canvas.id ?? "");
    if (!canvasId) continue;
    const sessions = await reader.read<Array<Record<string, unknown>> | null>(
      `/canvas/${encodeURIComponent(canvasId)}/agent/sessions`,
      undefined,
      signal,
    );
    for (const session of sessions ?? []) {
      const sessionId = String(session.id ?? "");
      if (!sessionId) continue;
      putRecord(target, "agent.sessions", sessionId, session);
      const events: Record<string, unknown>[] = [];
      let before = 0;
      do {
        const page = await reader.read<{
          events?: Array<Record<string, unknown>> | null;
          has_more?: boolean;
        }>(`/agent/sessions/${encodeURIComponent(sessionId)}/history`, { before }, signal);
        const pageEvents = page.events ?? [];
        for (const event of pageEvents) {
          const seq = Number(event.seq);
          if (!Number.isSafeInteger(seq)) continue;
          putRecord(target, "agent.events", `${sessionId}:${seq}`, event);
          events.push(event);
        }
        if (!page.has_more || pageEvents.length === 0) break;
        before = Math.min(...pageEvents.map((event) => Number(event.seq)).filter(Number.isFinite));
      } while (before > 0);
      deriveAgentState(target, session, events);
    }
  }
}

/** 迁移短剧详情、分集正文、任务和片段。 */
async function loadDramas(
  reader: LegacyReader,
  target: Map<string, Map<string, unknown>>,
  signal?: AbortSignal,
): Promise<void> {
  const dramas = await readAllPaginated(
    reader,
    "/dramas",
    50,
    async (summary, readSignal) =>
      reader.read<Record<string, unknown>>(
        `/dramas/${encodeURIComponent(String(summary.id ?? ""))}`,
        undefined,
        readSignal,
      ),
    signal,
  );
  for (const drama of dramas) {
    const dramaId = String(drama.id ?? "");
    if (!dramaId) continue;
    putRecord(target, "drama.dramas", dramaId, drama);
    for (const job of arrayOfRecords(drama.active_jobs)) {
      putRecord(target, "drama.jobs", String(job.id), { drama_id: dramaId, view: job });
    }
    for (const summary of arrayOfRecords(drama.episodes)) {
      const no = Number(summary.no);
      if (!Number.isSafeInteger(no)) continue;
      const episode = await reader.read<Record<string, unknown>>(
        `/dramas/${encodeURIComponent(dramaId)}/episodes/${no}`,
        undefined,
        signal,
      );
      putRecord(target, "drama.episodes", `${dramaId}:${no}`, {
        drama_id: dramaId,
        view: episode,
      });
      const page = await reader.read<{ items: Array<Record<string, unknown>> | null }>(
        `/dramas/${encodeURIComponent(dramaId)}/episodes/${no}/segments`,
        undefined,
        signal,
      );
      for (const segment of page.items ?? []) {
        const segmentId = String(segment.id ?? "");
        if (!segmentId) continue;
        putRecord(target, "drama.segments", segmentId, {
          drama_id: dramaId,
          episode_no: no,
          view: segment,
        });
      }
    }
  }
}

/** 迁移营销项目和项目详情内的轮次、脚本。 */
async function loadMarketing(
  reader: LegacyReader,
  target: Map<string, Map<string, unknown>>,
  signal?: AbortSignal,
): Promise<void> {
  const projects = await readAllPaginated(
    reader,
    "/marketing-projects",
    50,
    async (summary, readSignal) =>
      reader.read<Record<string, unknown>>(
        `/marketing-projects/${encodeURIComponent(String(summary.id ?? ""))}`,
        undefined,
        readSignal,
      ),
    signal,
  );
  for (const project of projects) {
    const projectId = String(project.id ?? "");
    if (!projectId) continue;
    putRecord(target, "marketing.projects", projectId, { view: project });
    for (const round of arrayOfRecords(project.rounds)) {
      const roundId = String(round.id ?? "");
      if (!roundId) continue;
      putRecord(target, "marketing.rounds", roundId, {
        project_id: projectId,
        view: round,
        ...(round.reverse === undefined ? {} : { original_reverse: round.reverse }),
      });
      for (const script of arrayOfRecords(round.scripts)) {
        const scriptId = String(script.id ?? "");
        if (!scriptId) continue;
        putRecord(target, "marketing.scripts", scriptId, {
          project_id: projectId,
          round_id: roundId,
          view: script,
          original_shots: script.shots ?? [],
          original_flags: script.flags ?? [],
        });
      }
    }
  }
}

/** 迁移用户自建短剧提示词。 */
async function loadDramaPrompts(
  reader: LegacyReader,
  target: Map<string, Map<string, unknown>>,
  signal?: AbortSignal,
): Promise<void> {
  const response = await reader.read<{ items: Array<Record<string, unknown>> | null }>(
    "/drama-prompts",
    undefined,
    signal,
  );
  for (const prompt of response.items ?? []) {
    const id = String(prompt.id ?? "");
    if (id) putRecord(target, "drama.prompts", id, prompt);
  }
}

/** 读取标准 `{list,total,page,page_size}` 接口并取详情。 */
async function readAllPaginated(
  reader: LegacyReader,
  url: string,
  pageSize: number,
  detail: (
    summary: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  let pageNumber = 1;
  for (;;) {
    const page = await reader.read<{
      list: Array<Record<string, unknown>> | null;
      total?: number;
      page?: number;
      page_size?: number;
    }>(url, { page: pageNumber, page_size: pageSize }, signal);
    const summaries = page.list ?? [];
    for (const summary of summaries) {
      signal?.throwIfAborted();
      if (!String(summary.id ?? "")) continue;
      rows.push(await detail(summary, signal));
    }
    const total = Number(page.total ?? rows.length);
    if (summaries.length === 0 || rows.length >= total) break;
    pageNumber += 1;
  }
  return rows;
}

/** 读取游标分页接口直到 next_cursor 为空。 */
async function readCursorPages(
  reader: LegacyReader,
  url: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  consume: (item: Record<string, unknown>) => void,
): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await reader.read<{
      items: Array<Record<string, unknown>> | null;
      next_cursor?: string | null;
    }>(
      url,
      {
        ...params,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      },
      signal,
    );
    for (const item of page.items ?? []) consume(item);
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
}

/** 从持久化事件推导运行、审批、等待和评价，恢复历史不依赖旧运行时缓存。 */
function deriveAgentState(
  target: Map<string, Map<string, unknown>>,
  session: Record<string, unknown>,
  events: readonly Record<string, unknown>[],
) {
  const sessionId = String(session.id ?? "");
  const canvasId = String(session.canvas_id ?? "");
  const mode = String(session.mode ?? "all");
  const runs = new Map<string, Record<string, unknown>>();
  const ensureRun = (runId: string, createdAt: string) => {
    const current = runs.get(runId);
    if (current) return current;
    const run: Record<string, unknown> = {
      id: runId,
      session_id: sessionId,
      canvas_id: canvasId,
      status: "interrupted",
      mode,
      spent_credits: 0,
      context_tokens: 0,
      steps: 0,
      max_steps: 0,
      error_code: "",
      error_message: "",
      created_at: createdAt,
      ended_at: null,
    };
    runs.set(runId, run);
    return run;
  };

  const ordered = [...events].sort((left, right) => Number(left.seq) - Number(right.seq));
  for (const event of ordered) {
    const data = isObject(event.data) ? event.data : {};
    const runId = firstId(event.run_id, data.run_id);
    const createdAt = String(event.created_at ?? session.created_at ?? "");
    if (event.type === "approval.created" || event.type === "approval.decided") {
      const approvalId = firstId(data.id);
      if (approvalId) putRecord(target, "agent.approvals", approvalId, data);
      if (runId) {
        const run = ensureRun(runId, createdAt);
        if (data.status === "pending") run.status = "waiting_approval";
      }
    }
    if (event.type === "watch.updated") {
      const batchId = firstId(data.batch_id);
      if (batchId) putRecord(target, "agent.watches", batchId, data);
    }
    if (event.type === "feedback.set") {
      if (runId) putRecord(target, "agent.feedback", runId, data);
    }
    if (event.type === "feedback.cleared" && runId) {
      target.get("agent.feedback")?.delete(runId);
    }
    if (!runId) continue;
    const run = ensureRun(runId, createdAt);
    if (event.type === "run.status") {
      run.status = String(data.status ?? run.status);
      run.error_message = String(data.error ?? "");
      run.error_code = String(data.error_code ?? data.code ?? "");
      if (data.max_steps !== undefined) run.max_steps = Number(data.max_steps);
      if (TERMINAL_AGENT_STATUS.has(String(run.status))) run.ended_at = createdAt;
    }
    if (event.type === "run.usage") {
      if (data.spent_credits !== undefined) run.spent_credits = Number(data.spent_credits);
      if (data.context_tokens !== undefined) run.context_tokens = Number(data.context_tokens);
    }
    if (event.type === "tool.end") run.steps = Number(run.steps ?? 0) + 1;
  }
  for (const [runId, run] of runs) putRecord(target, "agent.runs", runId, run);
}

/** Agent 已结束状态。 */
const TERMINAL_AGENT_STATUS = new Set([
  "succeeded",
  "failed",
  "canceled",
  "budget_exhausted",
  "step_limit",
  "timeout",
  "interrupted",
  "expired",
]);

/** 从全部文档里提取可经旧素材接口读取的引用。 */
function collectRemoteFiles(
  collections: readonly {
    name: string;
    records: Array<{ id: string; value: unknown }>;
  }[],
): MigrationRemoteFile[] {
  const references = new Map<string, Set<string>>();
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!isObject(value)) {
      if (typeof value === "string") addReference(value, undefined, references);
      return;
    }
    const assetId = firstId(
      value.asset_id,
      value.assetId,
      nestedAssetId(value.asset),
      typeof value.url === "string" ? value.id : undefined,
    );
    const url = firstString(value.url, value.src, value.cover_url, value.poster_url);
    if (assetId && /^\d+$/.test(assetId))
      addReference(url ?? `legacy-asset:${assetId}`, assetId, references);
    Object.values(value).forEach(visit);
  };
  collections.forEach((collection) => collection.records.forEach((record) => visit(record.value)));
  return Array.from(references, ([id, urls]) => {
    const ordered = Array.from(urls);
    return {
      key: id,
      sourceUrl: ordered[0] ?? `legacy-asset:${id}`,
      references: ordered,
      fileName: `legacy-${id}`,
      mimeType: "application/octet-stream",
    };
  });
}

/** 记录一个素材引用。 */
function addReference(
  url: string,
  explicitId: string | undefined,
  target: Map<string, Set<string>>,
) {
  const id = explicitId ?? /\/assets\/(\d+)/.exec(url)?.[1];
  if (!id || !/^\d+$/.test(id)) return;
  const urls = target.get(id) ?? new Set<string>();
  urls.add(url);
  target.set(id, urls);
}

/** 从兼容引用中取旧素材 ID。 */
function assetIdFromReference(reference: string): string {
  const explicit = /^legacy-asset:(\d+)$/.exec(reference)?.[1];
  const fromPath = /\/assets\/(\d+)/.exec(reference)?.[1];
  const id = explicit ?? fromPath;
  if (!id) throw new Error("旧素材引用缺少素材 ID");
  return id;
}

/** 放一条记录到指定集合。 */
function putRecord(
  target: Map<string, Map<string, unknown>>,
  collection: string,
  id: string,
  value: unknown,
) {
  if (!id) return;
  const rows = target.get(collection) ?? new Map<string, unknown>();
  rows.set(id, value);
  target.set(collection, rows);
}

/** 转对象数组。 */
function arrayOfRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

/** 判断普通对象。 */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 取第一个非空字符串。 */
function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

/** 取第一个字符串或数字 ID。 */
function firstId(...values: unknown[]): string | undefined {
  const value = values.find(
    (item) =>
      (typeof item === "string" && item.length > 0) ||
      (typeof item === "number" && Number.isSafeInteger(item)),
  );
  return value === undefined ? undefined : String(value);
}

/** 取类型为对象的素材 ID。 */
function nestedAssetId(value: unknown): string | undefined {
  return isObject(value) ? firstId(value.id, value.asset_id) : undefined;
}
