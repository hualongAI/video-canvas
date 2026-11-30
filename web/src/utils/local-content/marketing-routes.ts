import type {
  BackendProject,
  BackendProjectSummary,
  BackendRound,
  BackendScript,
  BackendScriptPrompt,
  BackendStepRun,
  BackendTaskLite,
  MarketingAngle,
  MarketingPlatform,
  RoundSettings,
  ScriptBar,
} from "@/api/marketing/type";

import {
  MARKETING_COLLECTION,
  assertVideoFrameBudget,
  localAssetRef,
  reconcileLocalTaskStates,
  resolveSkillText,
  type CreativeRouteDependencies,
} from "./creative-helpers";
import {
  arrayField,
  fail,
  localResponse,
  pathParts,
  queryNumber,
  queryString,
  recordOf,
  stringField,
} from "./request-helpers";
import { readLocalRuntimeTask, runtimeText } from "./runtime";
import type { LocalContentRequest } from "./routes-types";
import type { LocalContentStore } from "./store";

/** 本地保存的营销项目和原始项目视图。 */
interface StoredMarketingProject {
  /** 项目详情。 */
  view: BackendProject;
}

/** 本地保存的轮次、原稿拆解和所属项目。 */
interface StoredMarketingRound {
  /** 所属项目 ID。 */
  project_id: string;
  /** 轮次详情。 */
  view: BackendRound;
  /** 模型拆解的本地原稿。 */
  original_reverse?: BackendRound["reverse"];
}

/** 本地保存的脚本、模型原稿和归属。 */
interface StoredMarketingScript {
  /** 所属项目 ID。 */
  project_id: string;
  /** 所属轮次 ID。 */
  round_id: string;
  /** 脚本详情。 */
  view: BackendScript;
  /** 模型原稿镜头。 */
  original_shots: BackendScript["shots"];
  /** 模型原稿问题。 */
  original_flags: BackendScript["flags"];
}

/** 本地保存的脚本提示词预览。 */
interface StoredMarketingPrompt {
  /** 所属项目 ID。 */
  project_id: string;
  /** 所属轮次 ID。 */
  round_id: string;
  /** 提示词预览。 */
  view: BackendScriptPrompt;
}

const platform = (value: unknown): MarketingPlatform =>
  value === "douyin" ||
  value === "xhs" ||
  value === "tmall" ||
  value === "tiktok" ||
  value === "amazon" ||
  value === "reels"
    ? value
    : "generic";

const angles = (value: unknown): MarketingAngle[] => {
  const all: MarketingAngle[] = ["pain", "feature", "lifestyle", "compare", "unbox", "mood"];
  return Array.isArray(value)
    ? value.filter((item): item is MarketingAngle => all.includes(item as MarketingAngle))
    : [];
};

const normalizeSettings = (value: unknown): RoundSettings => {
  const data = recordOf(value) ?? {};
  return {
    platform: platform(data.platform),
    language: data.language === "en" ? "en" : "zh",
    angles: angles(data.angles),
    autoCount:
      typeof data.auto_count === "number"
        ? data.auto_count
        : typeof data.autoCount === "number"
          ? data.autoCount
          : 1,
    videoModel: stringField(data, "video_model") || stringField(data, "videoModel"),
    textModel: stringField(data, "text_model") || stringField(data, "textModel"),
    params: recordOf(data.params) ?? {},
    description: stringField(data, "description"),
  };
};

const settingsDTO = (settings: RoundSettings) => ({
  platform: settings.platform,
  language: settings.language,
  angles: settings.angles,
  auto_count: settings.autoCount,
  video_model: settings.videoModel,
  text_model: settings.textModel,
  params: settings.params,
  description: settings.description,
});

const listRounds = async (store: LocalContentStore, projectId: string): Promise<BackendRound[]> =>
  (await store.list<StoredMarketingRound>(MARKETING_COLLECTION.rounds))
    .filter((row) => row.value.project_id === projectId)
    .map((row) => row.value.view)
    .sort((left, right) => right.no - left.no);

const listScripts = async (
  store: LocalContentStore,
  roundId: string,
  dependencies?: CreativeRouteDependencies,
): Promise<BackendScript[]> => {
  const stored = (await store.list<StoredMarketingScript>(MARKETING_COLLECTION.scripts)).filter(
    (row) => row.value.round_id === roundId,
  );
  const tasks = await reconcileLocalTaskStates(
    store,
    stored.flatMap((row) => (row.value.view.takes ?? []).map((take) => String(take.id))),
    dependencies?.taskRequest,
  );
  return stored
    .map((row) => ({
      ...row.value.view,
      takes: (row.value.view.takes ?? []).map((take) => {
        const task = tasks.get(String(take.id));
        if (!task) return take;
        return {
          ...take,
          status: task.status,
          progress: task.progress,
          outputs:
            task.outputs?.map((output) => ({
              url: output.url,
              poster_url: output.poster_url ?? output.posterUrl,
            })) ?? take.outputs,
          error_message: task.error_message ?? take.error_message,
        };
      }),
    }))
    .sort((left, right) => (left.kind === right.kind ? 0 : left.kind === "follow" ? -1 : 1));
};

const requireProject = async (store: LocalContentStore, id: string): Promise<BackendProject> => {
  const row = await store.get<StoredMarketingProject>(MARKETING_COLLECTION.projects, id);
  if (!row) return fail("营销项目不存在，可能已被删除", 404, 68001);
  return row.view;
};

const requireRound = async (
  store: LocalContentStore,
  id: string,
): Promise<StoredMarketingRound> => {
  const row = await store.get<StoredMarketingRound>(MARKETING_COLLECTION.rounds, id);
  if (!row) return fail("营销轮次不存在，可能已被删除", 404, 68001);
  return row;
};

const requireScript = async (
  store: LocalContentStore,
  id: string,
): Promise<StoredMarketingScript> => {
  const row = await store.get<StoredMarketingScript>(MARKETING_COLLECTION.scripts, id);
  if (!row) return fail("营销脚本不存在，可能已被删除", 404, 68001);
  return row;
};

const hydrateProject = async (
  store: LocalContentStore,
  project: BackendProject,
  dependencies?: CreativeRouteDependencies,
): Promise<BackendProject> => {
  const rounds = await listRounds(store, project.id);
  return {
    ...project,
    rounds: await Promise.all(
      rounds.map(async (round) => ({
        ...round,
        scripts: await listScripts(store, round.id, dependencies),
      })),
    ),
  };
};

const saveProject = async (
  store: LocalContentStore,
  project: BackendProject,
  dependencies: CreativeRouteDependencies,
): Promise<BackendProject> => {
  const next = { ...project, updated_at: dependencies.now() };
  await store.put<StoredMarketingProject>(MARKETING_COLLECTION.projects, next.id, {
    view: next,
  });
  return hydrateProject(store, next, dependencies);
};

const saveRound = async (
  store: LocalContentStore,
  row: StoredMarketingRound,
): Promise<BackendRound> => {
  await store.put(MARKETING_COLLECTION.rounds, row.view.id, row);
  return row.view;
};

const saveScript = async (
  store: LocalContentStore,
  row: StoredMarketingScript,
): Promise<BackendScript> => {
  await store.put(MARKETING_COLLECTION.scripts, row.view.id, row);
  return row.view;
};

const emptyStep = (id: string, step: BackendStepRun["step"]): BackendStepRun => ({
  id,
  step,
  status: "queued",
  method: null,
  text_model: "",
  error: "",
  attempts: 1,
  charged: 0,
});

const createRound = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  projectId: string,
  input: Record<string, unknown>,
  no: number,
): Promise<BackendRound> => {
  const id = dependencies.newId();
  const settings = normalizeSettings(input.settings);
  const modelAssetId = typeof input.model_asset_id === "number" ? String(input.model_asset_id) : "";
  const refVideoId =
    typeof input.ref_video_asset_id === "number" ? String(input.ref_video_asset_id) : "";
  const round: BackendRound = {
    id,
    no,
    status: "scripting",
    stage: "正在写脚本",
    error: "",
    warnings: [],
    settings: settingsDTO(settings),
    ref_video: refVideoId ? { ...localAssetRef(refVideoId), duration: 0 } : null,
    model_asset: modelAssetId ? localAssetRef(modelAssetId) : null,
    steps: [
      emptyStep(dependencies.newId(), "facts"),
      emptyStep(dependencies.newId(), "reverse"),
      emptyStep(dependencies.newId(), "follow"),
      emptyStep(dependencies.newId(), "create"),
    ],
    plan_count: Math.max(1, settings.autoCount) + (refVideoId ? 1 : 0),
    reverse: null,
    reverse_revision: 0,
    reverse_edited: false,
    reverse_dirty: false,
    scripts: null,
    frozen: 0,
    charged: 0,
    created_at: dependencies.now(),
  };
  await store.put<StoredMarketingRound>(MARKETING_COLLECTION.rounds, id, {
    project_id: projectId,
    view: round,
  });
  return round;
};

const startMarketingTask = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  action: string,
  idempotencyKey: string,
  payload: Record<string, unknown>,
) => {
  const method = await marketingMethodBinding(dependencies, action, payload);
  const runtimePayload: Record<string, unknown> = {
    ...payload,
    ...(method && {
      method_binding: method,
      ...(method.body && { method_body: method.body }),
    }),
  };
  const raw = await dependencies.submitRuntimeTask(
    { action, idempotency_key: idempotencyKey, payload: runtimePayload },
    request.signal,
  );
  const task = readLocalRuntimeTask(raw);
  await store.put(MARKETING_COLLECTION.runtimeTasks, idempotencyKey, {
    task_id: task.id,
    action,
    idempotency_key: idempotencyKey,
    result: task.result,
  });
  return task;
};

const marketingMethodBinding = async (
  dependencies: CreativeRouteDependencies,
  action: string,
  payload: Record<string, unknown>,
): Promise<
  | {
      step_key: string;
      source: string;
      resolve_effective: boolean;
      resolve_body?: boolean;
      skill_name?: string;
      skill_title?: string;
      version?: number;
      body?: string;
    }
  | undefined
> => {
  const stepName =
    stringField(payload, "step") ||
    (action === "marketing.refresh-facts" ? "facts" : "") ||
    (action === "marketing.refollow" ? "follow" : "") ||
    action.replace(/^marketing\./, "");
  const stepKey = {
    facts: "marketing.facts",
    reverse: "marketing.reverse",
    follow: "marketing.follow",
    create: "marketing.create",
  }[stepName];
  if (!stepKey) return undefined;
  const method = dependencies.readStepMethod
    ? await dependencies.readStepMethod(stepKey)
    : undefined;
  const skillBody =
    method?.source === "skill" && method.skillName && !method.body
      ? (await resolveSkillText(dependencies, method.skillName))?.body
      : undefined;
  const body = method?.body || skillBody;
  return {
    step_key: stepKey,
    source: method?.source ?? "unknown",
    resolve_effective: !method,
    ...(method?.source === "skill" && !body && { resolve_body: true }),
    ...(method?.skillName && { skill_name: method.skillName }),
    ...(method?.skillTitle && { skill_title: method.skillTitle }),
    ...(method?.version && { version: method.version }),
    ...(body && { body }),
  };
};

const blobDataUrl = async (blob: Blob): Promise<string> => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return `data:${blob.type || "image/png"};base64,${btoa(binary)}`;
};

const productImageData = async (store: LocalContentStore, ids: number[]): Promise<string[]> => {
  const images: string[] = [];
  for (const id of ids) {
    const blob = await store.readFile(String(id));
    if (blob) images.push(await blobDataUrl(blob));
  }
  if (images.length === 0) fail("商品事实卡需要至少一张保存在本机的商品图", 400, 68002);
  return images;
};

const generatedScriptRows = (
  dependencies: CreativeRouteDependencies,
  projectId: string,
  roundId: string,
  output: Record<string, unknown> | undefined,
): StoredMarketingScript[] => {
  const scripts = Array.isArray(output?.scripts) ? output.scripts : [];
  return scripts.flatMap((item): StoredMarketingScript[] => {
    const script = recordOf(item);
    if (!script) return [];
    const id = dependencies.newId();
    const shots = Array.isArray(script.shots)
      ? script.shots.flatMap((rawShot) => {
          const shot = recordOf(rawShot);
          if (!shot) return [];
          return [
            {
              start: numberValue(shot.start),
              end: numberValue(shot.end),
              purpose: stringField(shot, "purpose"),
              shot: stringField(shot, "shot"),
              camera: stringField(shot, "camera"),
              scene: stringField(shot, "scene"),
              narration: stringField(shot, "narration"),
              refShot: typeof shot.ref_shot === "number" ? shot.ref_shot : null,
            },
          ];
        })
      : [];
    if (shots.length === 0) return [];
    const angle = stringField(script, "angle");
    const view: BackendScript = {
      id,
      round_id: roundId,
      kind: angle === "follow" ? "follow" : "create",
      angle:
        angle === "follow" ||
        angle === "pain" ||
        angle === "feature" ||
        angle === "lifestyle" ||
        angle === "compare" ||
        angle === "unbox" ||
        angle === "mood"
          ? angle
          : "feature",
      title: stringField(script, "title") || "未命名脚本",
      hook: stringField(script, "hook"),
      shots,
      music: stringField(script, "music"),
      voice: stringField(script, "voice"),
      flags: [],
      status: "draft",
      edited: false,
      method: null,
      takes: [],
      render_credits: 0,
      error: "",
      revision: 1,
    };
    return [
      {
        project_id: projectId,
        round_id: roundId,
        view,
        original_shots: shots,
        original_flags: [],
      },
    ];
  });
};

const replaceRoundScripts = async (store: LocalContentStore, rows: StoredMarketingScript[]) => {
  const roundId = rows[0]?.round_id;
  if (!roundId) return;
  const existing = await store.list<StoredMarketingScript>(MARKETING_COLLECTION.scripts);
  await Promise.all(
    existing
      .filter((row) => row.value.round_id === roundId)
      .map((row) => store.remove(MARKETING_COLLECTION.scripts, row.id)),
  );
  await Promise.all(rows.map((row) => store.put(MARKETING_COLLECTION.scripts, row.view.id, row)));
};

const followScriptRow = (
  dependencies: CreativeRouteDependencies,
  projectId: string,
  roundId: string,
  output: Record<string, unknown>,
): StoredMarketingScript | undefined => {
  const followMap = arrayField(output, "follow_map").flatMap((raw) => {
    const item = recordOf(raw);
    const refShot = numberValue(item?.ref_shot);
    const shot = numberValue(item?.shot);
    return refShot > 0 && shot >= 0 ? [{ ref_shot: refShot, shot }] : [];
  });
  const rawShots = arrayField(output, "shots");
  const shots = rawShots.flatMap((raw, index) => {
    const shot = recordOf(raw);
    if (!shot) return [];
    return [
      {
        start: numberValue(shot.start),
        end: numberValue(shot.end),
        purpose: stringField(shot, "purpose"),
        shot: stringField(shot, "shot"),
        camera: stringField(shot, "camera"),
        scene: stringField(shot, "scene"),
        narration: stringField(shot, "narration"),
        refShot: followMap.find((item) => item.shot === index)?.ref_shot ?? null,
      },
    ];
  });
  if (shots.length === 0) return undefined;
  const id = dependencies.newId();
  return {
    project_id: projectId,
    round_id: roundId,
    view: {
      id,
      round_id: roundId,
      kind: "follow",
      angle: "follow",
      title: stringField(output, "title") || "跟拍版",
      hook: stringField(output, "hook"),
      shots,
      music: stringField(output, "music"),
      voice: stringField(output, "voice"),
      flags: [],
      status: "draft",
      edited: false,
      method: null,
      takes: [],
      render_credits: 0,
      error: "",
      revision: 1,
    },
    original_shots: shots,
    original_flags: [],
  };
};

const runMarketingReverse = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  project: BackendProject,
  round: BackendRound,
): Promise<{ reverse: BackendRound["reverse"]; warnings: string[] }> => {
  const refId = round.ref_video?.id ? String(round.ref_video.id) : "";
  if (!refId) return { reverse: null, warnings: [] };
  const blob = await store.readFile(refId);
  if (!blob) return fail("本地参考视频已被清除，请重新选择", 410, 68002);
  const asset = await store.get<{ duration_ms?: number }>("assets", refId);
  const fallbackDuration =
    (asset?.duration_ms ?? 0) > 0
      ? (asset?.duration_ms ?? 0) / 1000
      : numberValue(round.settings.params?.duration) || 15;
  const extracted = dependencies.extractVideoFrames
    ? await dependencies.extractVideoFrames(blob, fallbackDuration, 8)
    : { frames: [], duration: fallbackDuration };
  if (extracted.frames.length === 0) return fail("当前浏览器无法提取参考视频画面", 409, 68004);
  assertVideoFrameBudget(extracted.frames);
  const task = await startMarketingTask(
    store,
    dependencies,
    request,
    "marketing.reverse",
    `${project.id}:${round.id}:reverse`,
    {
      step: "reverse",
      settings: round.settings,
      duration: extracted.duration,
      cuts: [],
      frames: extracted.frames,
    },
  );
  const reverse = recordOf(task.result?.output) as BackendRound["reverse"];
  if (!reverse) return fail("参考视频拆解没有返回结构化结果", 502, 68015);
  return {
    reverse,
    warnings: arrayField(task.result, "warnings").map(String),
  };
};

const runMarketingFollow = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  project: BackendProject,
  round: BackendRound,
  facts: NonNullable<BackendProject["product"]>,
  reverse: NonNullable<BackendRound["reverse"]>,
): Promise<StoredMarketingScript> => {
  const task = await startMarketingTask(
    store,
    dependencies,
    request,
    "marketing.follow",
    `${project.id}:${round.id}:follow`,
    {
      step: "follow",
      settings: round.settings,
      facts,
      reverse,
      product_images: project.product_assets?.length ?? 0,
      has_model: !!round.model_asset,
    },
  );
  const row = followScriptRow(
    dependencies,
    project.id,
    round.id,
    recordOf(task.result?.output) ?? {},
  );
  if (!row) return fail("跟拍脚本没有返回有效镜头", 502, 68015);
  return row;
};

const createScriptCount = (round: BackendRound): number =>
  Math.max(1, round.plan_count - (round.ref_video ? 1 : 0));

const generateProjectContent = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  project: BackendProject,
  round: BackendRound,
  productIds: number[],
): Promise<BackendProject> => {
  const images = await productImageData(store, productIds);
  const factsTask = await startMarketingTask(
    store,
    dependencies,
    request,
    "marketing.facts",
    `${project.id}:${round.id}:facts`,
    { step: "facts", settings: round.settings, images },
  );
  const facts = recordOf(factsTask.result?.output) as BackendProject["product"] | undefined;
  if (!facts) return fail("商品事实卡生成失败", 502, 68003);
  let reverse: BackendRound["reverse"] = null;
  let followRow: StoredMarketingScript | undefined;
  const warnings: string[] = [];
  if (round.ref_video) {
    try {
      const outcome = await runMarketingReverse(store, dependencies, request, project, {
        ...round,
        settings: round.settings,
      });
      reverse = outcome.reverse;
      warnings.push(...outcome.warnings);
      await saveRound(store, {
        project_id: project.id,
        view: {
          ...round,
          reverse,
          reverse_revision: 1,
          reverse_edited: false,
          reverse_dirty: false,
        },
        original_reverse: reverse,
      });
      try {
        followRow = await runMarketingFollow(
          store,
          dependencies,
          request,
          project,
          round,
          facts,
          reverse as NonNullable<BackendRound["reverse"]>,
        );
      } catch (error) {
        warnings.push(error instanceof Error ? error.message : "跟拍脚本生成失败");
      }
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : "参考视频拆解失败");
    }
  }
  const createTask = await startMarketingTask(
    store,
    dependencies,
    request,
    "marketing.create",
    `${project.id}:${round.id}:create`,
    {
      step: "create",
      settings: round.settings,
      facts,
      angles: round.settings.angles ?? [],
      count: createScriptCount(round),
      duration: numberValue(round.settings.params?.duration) || 15,
      ...(reverse && { reverse }),
    },
  );
  const rows = [
    ...(followRow ? [followRow] : []),
    ...generatedScriptRows(dependencies, project.id, round.id, recordOf(createTask.result?.output)),
  ];
  if (rows.length === 0) fail("营销脚本生成失败", 502, 68003);
  await replaceRoundScripts(store, rows);
  await saveRound(store, {
    project_id: project.id,
    view: {
      ...round,
      reverse,
      reverse_revision: reverse ? 1 : round.reverse_revision,
      reverse_edited: false,
      reverse_dirty: false,
      status: "ready",
      stage: "",
      error: warnings[0] ?? "",
      warnings,
      steps: (round.steps ?? []).map((step) =>
        step.step === "facts" || step.step === "create"
          ? { ...step, status: "succeeded" as const, attempts: 1 }
          : step.step === "reverse"
            ? {
                ...step,
                status: reverse ? ("succeeded" as const) : ("failed" as const),
                attempts: 1,
                error: reverse ? "" : (warnings[0] ?? "参考视频拆解失败"),
              }
            : step.step === "follow"
              ? {
                  ...step,
                  status: followRow ? ("succeeded" as const) : ("skipped" as const),
                  attempts: 1,
                  error: followRow ? "" : (warnings.at(-1) ?? "跟拍脚本已跳过"),
                }
              : { ...step, status: "skipped" as const },
      ),
      scripts: rows.map((row) => row.view),
    },
  });
  return saveProject(
    store,
    {
      ...project,
      title: stringField(facts, "name") || project.title,
      product: facts,
      revision: project.revision + 1,
    },
    dependencies,
  );
};

const generateExistingProjectRound = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  project: BackendProject,
  round: BackendRound,
): Promise<BackendRound> => {
  if (!project.product) return fail("项目还没有商品事实卡", 409, 68013);
  const facts = project.product;
  let reverse: BackendRound["reverse"] = null;
  let followRow: StoredMarketingScript | undefined;
  const warnings: string[] = [];
  if (round.ref_video) {
    try {
      const outcome = await runMarketingReverse(store, dependencies, request, project, round);
      reverse = outcome.reverse;
      warnings.push(...outcome.warnings);
      await saveRound(store, {
        project_id: project.id,
        view: {
          ...round,
          reverse,
          reverse_revision: 1,
          reverse_edited: false,
          reverse_dirty: false,
        },
        original_reverse: reverse,
      });
      try {
        followRow = await runMarketingFollow(
          store,
          dependencies,
          request,
          project,
          round,
          facts,
          reverse as NonNullable<BackendRound["reverse"]>,
        );
      } catch (error) {
        warnings.push(error instanceof Error ? error.message : "跟拍脚本生成失败");
      }
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : "参考视频拆解失败");
    }
  }
  const createTask = await startMarketingTask(
    store,
    dependencies,
    request,
    "marketing.create",
    `${project.id}:${round.id}:create`,
    {
      step: "create",
      settings: round.settings,
      facts,
      angles: round.settings.angles ?? [],
      count: createScriptCount(round),
      duration: numberValue(round.settings.params?.duration) || 15,
      ...(reverse && { reverse }),
    },
  );
  const rows = [
    ...(followRow ? [followRow] : []),
    ...generatedScriptRows(dependencies, project.id, round.id, recordOf(createTask.result?.output)),
  ];
  if (rows.length === 0) fail("营销脚本生成失败", 502, 68003);
  await replaceRoundScripts(store, rows);
  return saveRound(store, {
    project_id: project.id,
    view: {
      ...round,
      reverse,
      reverse_revision: reverse ? 1 : round.reverse_revision,
      reverse_edited: false,
      reverse_dirty: false,
      status: "ready",
      stage: "",
      error: warnings[0] ?? "",
      warnings,
      steps: (round.steps ?? []).map((step) =>
        step.step === "create" || step.step === "facts"
          ? { ...step, status: "succeeded" as const, attempts: 1 }
          : step.step === "reverse"
            ? {
                ...step,
                status: reverse ? ("succeeded" as const) : ("failed" as const),
                attempts: 1,
                error: reverse ? "" : (warnings[0] ?? "参考视频拆解失败"),
              }
            : step.step === "follow"
              ? {
                  ...step,
                  status: followRow ? ("succeeded" as const) : ("skipped" as const),
                  attempts: 1,
                  error: followRow ? "" : (warnings.at(-1) ?? "跟拍脚本已跳过"),
                }
              : { ...step, status: "skipped" as const },
      ),
      scripts: rows.map((row) => row.view),
    },
  });
};

const createProject = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
) => {
  const data = recordOf(request.data) ?? {};
  const id = dependencies.newId();
  const now = dependencies.now();
  const assetIds = arrayOfCreationAssetIDs(data.product_asset_ids);
  const modelAssetId = typeof data.model_asset_id === "number" ? String(data.model_asset_id) : "";
  const project: BackendProject = {
    id,
    title: "新建营销片",
    product: null,
    product_assets: assetIds.map(localAssetRef),
    model_asset: modelAssetId ? localAssetRef(modelAssetId) : null,
    revision: 1,
    rounds: null,
    created_at: now,
    updated_at: now,
  };
  await store.put<StoredMarketingProject>(MARKETING_COLLECTION.projects, id, {
    view: project,
  });
  const round = await createRound(store, dependencies, id, data, 1);
  try {
    return await generateProjectContent(store, dependencies, request, project, round, assetIds);
  } catch (error) {
    await saveRound(store, {
      project_id: id,
      view: {
        ...round,
        status: "failed",
        error: error instanceof Error ? error.message : "本地计算任务未能启动",
      },
    });
  }
  return hydrateProject(store, project, dependencies);
};

const arrayOfCreationAssetIDs = (value: unknown): number[] =>
  Array.isArray(value)
    ? value.filter((item): item is number => typeof item === "number" && Number.isFinite(item))
    : [];

const listProjectSummaries = async (store: LocalContentStore) => {
  const rows = await store.list<StoredMarketingProject>(MARKETING_COLLECTION.projects);
  return Promise.all(
    rows.map(async ({ value }): Promise<BackendProjectSummary> => {
      const project = value.view;
      const rounds = await listRounds(store, project.id);
      const scripts = (
        await Promise.all(rounds.map((round) => listScripts(store, round.id)))
      ).flat();
      const counts = {
        draft: scripts.filter((script) => script.status === "draft").length,
        rendering: scripts.filter((script) => script.status === "rendering").length,
        done: scripts.filter((script) => script.status === "done").length,
        failed: scripts.filter((script) => script.status === "failed").length,
      };
      const bars: ScriptBar[] = scripts.slice(0, 8).map((script) => {
        if (script.status === "done") return "done";
        if (script.status === "failed") return "failed";
        if (script.status === "rendering" || script.status === "rewriting") return "rendering";
        return "draft";
      });
      return {
        id: project.id,
        title: project.title,
        cover_url: project.product_assets?.[0]?.url ?? "",
        scripting: rounds.some((round) => round.status === "scripting"),
        rendering: counts.rendering,
        last_round_failed: rounds[0]?.status === "failed",
        script_counts: counts,
        bars,
        updated_at: project.updated_at,
      };
    }),
  );
};

const routeProjects = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (parts[0] !== "marketing-projects") return undefined;
  if (parts.length === 1) {
    if (request.method === "post")
      return localResponse(await createProject(store, dependencies, request));
    if (request.method === "get") {
      const keyword = queryString(request, "keyword")?.trim().toLowerCase() ?? "";
      const page = Math.max(1, queryNumber(request, "page", 1));
      const pageSize = Math.max(1, queryNumber(request, "page_size", 20));
      const all = (await listProjectSummaries(store))
        .filter((item) => !keyword || item.title.toLowerCase().includes(keyword))
        .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
      return localResponse({
        list: all.slice((page - 1) * pageSize, page * pageSize),
        total: all.length,
        page,
        page_size: pageSize,
      });
    }
  }
  const id = parts[1] ?? "";
  if (parts.length === 2) {
    if (request.method === "get")
      return localResponse(
        await hydrateProject(store, await requireProject(store, id), dependencies),
      );
    if (request.method === "delete") {
      await requireProject(store, id);
      const [rounds, scripts, prompts, tasks] = await Promise.all([
        store.list<StoredMarketingRound>(MARKETING_COLLECTION.rounds),
        store.list<StoredMarketingScript>(MARKETING_COLLECTION.scripts),
        store.list<StoredMarketingPrompt>(MARKETING_COLLECTION.prompts),
        store.list<Record<string, unknown>>(MARKETING_COLLECTION.runtimeTasks),
      ]);
      await Promise.all([
        ...rounds
          .filter((row) => row.value.project_id === id)
          .map((row) => store.remove(MARKETING_COLLECTION.rounds, row.id)),
        ...scripts
          .filter((row) => row.value.project_id === id)
          .map((row) => store.remove(MARKETING_COLLECTION.scripts, row.id)),
        ...prompts
          .filter((row) => row.value.project_id === id)
          .map((row) => store.remove(MARKETING_COLLECTION.prompts, row.id)),
        ...tasks
          .filter((row) => row.value.project_id === id)
          .map((row) => store.remove(MARKETING_COLLECTION.runtimeTasks, row.id)),
        store.remove(MARKETING_COLLECTION.projects, id),
      ]);
      return localResponse(undefined);
    }
    if (request.method === "put") {
      const project = await requireProject(store, id);
      const data = recordOf(request.data) ?? {};
      if (numberValue(data.revision) !== project.revision) fail("内容已在别处修改", 409, 68009);
      const next: BackendProject = {
        ...project,
        title: typeof data.title === "string" ? data.title : project.title,
        product:
          "product" in data
            ? (recordOf(data.product) as BackendProject["product"])
            : project.product,
        product_assets: Array.isArray(data.product_asset_ids)
          ? data.product_asset_ids
              .filter((item): item is number => typeof item === "number")
              .map(localAssetRef)
          : project.product_assets,
        revision: project.revision + 1,
      };
      return localResponse(await saveProject(store, next, dependencies));
    }
  }
  if (parts.length === 3 && parts[2] === "rounds" && request.method === "post") {
    const project = await requireProject(store, id);
    const rounds = await listRounds(store, id);
    const round = await createRound(
      store,
      dependencies,
      id,
      recordOf(request.data) ?? {},
      (rounds[0]?.no ?? 0) + 1,
    );
    try {
      return localResponse(
        await generateExistingProjectRound(store, dependencies, request, project, round),
      );
    } catch (error) {
      return localResponse(
        await saveRound(store, {
          project_id: id,
          view: {
            ...round,
            status: "failed",
            error: error instanceof Error ? error.message : "本地计算任务未能启动",
          },
        }),
      );
    }
  }
  if (parts.length === 3 && parts[2] === "refresh-facts" && request.method === "post") {
    const project = await requireProject(store, id);
    const round = (await listRounds(store, id))[0];
    if (!round) fail("项目还没有轮次", 404, 68001);
    try {
      const productIds = (project.product_assets ?? [])
        .map((asset) => Number(asset.id))
        .filter(Number.isSafeInteger);
      const task = await startMarketingTask(
        store,
        dependencies,
        request,
        "marketing.refresh-facts",
        `${project.id}:facts:${project.revision}`,
        {
          step: "facts",
          settings: round.settings,
          images: await productImageData(store, productIds),
        },
      );
      const facts = recordOf(task.result?.output) as BackendProject["product"] | undefined;
      if (!facts) fail("商品事实卡生成失败", 502, 68003);
      await saveProject(
        store,
        { ...project, product: facts, revision: project.revision + 1 },
        dependencies,
      );
      return localResponse(
        await saveRound(store, {
          project_id: project.id,
          view: {
            ...round,
            status: "ready",
            stage: "",
            steps: (round.steps ?? []).map((step) =>
              step.step === "facts" ? { ...step, status: "succeeded", attempts: 1 } : step,
            ),
          },
        }),
      );
    } catch {
      await saveRound(store, {
        project_id: id,
        view: { ...round, status: "failed", error: "本地计算任务未能启动" },
      });
    }
    return localResponse({ ...round, status: "failed", error: "商品事实卡生成失败" });
  }
  return undefined;
};

const routeRounds = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (parts[0] !== "marketing-rounds") return undefined;
  const stored = await requireRound(store, parts[1] ?? "");
  const round = stored.view;
  if (parts.length === 3 && parts[2] === "settings" && request.method === "put") {
    const data = recordOf(request.data) ?? {};
    const modelAssetId = typeof data.model_asset_id === "number" ? String(data.model_asset_id) : "";
    const next: BackendRound = {
      ...round,
      settings: {
        ...round.settings,
        video_model:
          typeof data.video_model === "string" ? data.video_model : round.settings.video_model,
        params: recordOf(data.params) ?? round.settings.params,
      },
      model_asset: modelAssetId ? localAssetRef(modelAssetId) : round.model_asset,
    };
    return localResponse(await saveRound(store, { ...stored, view: next }));
  }
  if (parts.length === 3 && parts[2] === "cancel" && request.method === "post") {
    await startMarketingTask(
      store,
      dependencies,
      request,
      "marketing.cancel",
      `${round.id}:cancel`,
      { project_id: stored.project_id, round_id: round.id },
    );
    return localResponse(
      await saveRound(store, {
        ...stored,
        view: { ...round, status: "canceled", stage: "" },
      }),
    );
  }
  if (parts.length === 3 && parts[2] === "reverse" && request.method === "put") {
    const data = recordOf(request.data) ?? {};
    const reverseRevision = round.reverse_revision ?? 0;
    if (numberValue(data.reverse_revision) !== reverseRevision)
      fail("内容已在别处修改", 409, 68009);
    const reverse = recordOf(data.reverse) as BackendRound["reverse"];
    const next: BackendRound = {
      ...round,
      reverse,
      reverse_revision: reverseRevision + 1,
      reverse_edited: true,
      reverse_dirty: true,
    };
    return localResponse(
      await saveRound(store, {
        ...stored,
        view: next,
        original_reverse: stored.original_reverse ?? round.reverse,
      }),
    );
  }
  if (parts.length === 4 && parts[2] === "reverse" && parts[3] === "restore") {
    return localResponse(
      await saveRound(store, {
        ...stored,
        view: {
          ...round,
          reverse: stored.original_reverse ?? null,
          reverse_edited: false,
          reverse_dirty: false,
          reverse_revision: (round.reverse_revision ?? 0) + 1,
        },
      }),
    );
  }
  if (parts.length === 3 && parts[2] === "refollow" && request.method === "post") {
    await startMarketingTask(
      store,
      dependencies,
      request,
      "marketing.refollow",
      `${round.id}:refollow:${round.reverse_revision ?? 0}`,
      { project_id: stored.project_id, round },
    );
    return localResponse(
      await saveRound(store, {
        ...stored,
        view: { ...round, status: "scripting", stage: "正在按拆解重写跟拍版" },
      }),
    );
  }
  if (parts.length === 3 && parts[2] === "render" && request.method === "post") {
    const data = recordOf(request.data) ?? {};
    const scripts = await listScripts(store, round.id, dependencies);
    const skipped: Array<{ script_id: string; reason: string }> = [];
    for (const script of scripts) {
      if (script.status === "rendering") {
        skipped.push({ script_id: script.id, reason: "正在出片" });
        continue;
      }
      const task = await startMarketingTask(
        store,
        dependencies,
        request,
        "marketing.render",
        `${String(data.idempotency_key)}:${script.id}`,
        {
          project_id: stored.project_id,
          round_id: round.id,
          script_id: script.id,
          canvas_id: `marketing:${stored.project_id}`,
          node_id: `mkt:${script.id}`,
          script,
          media: await marketingRenderMedia(store, round, script),
        },
      );
      const scriptRow = await requireScript(store, script.id);
      const take: BackendTaskLite = {
        id: task.id || `task-${script.id}`,
        task_ref: task.id,
        status: task.status || "queued",
        progress: 0,
        outputs: [],
        error_message: "",
      };
      await saveScript(store, {
        ...scriptRow,
        view: {
          ...scriptRow.view,
          status: "rendering",
          revision: scriptRow.view.revision + 1,
          takes: [...(scriptRow.view.takes ?? []), take],
        },
      });
    }
    const next = await saveRound(store, {
      ...stored,
      view: { ...round, status: "ready" },
    });
    return localResponse({
      round: {
        ...next,
        scripts: await listScripts(store, round.id, dependencies),
      },
      skipped,
    });
  }
  return undefined;
};

const routeStepRuns = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (parts[0] !== "marketing-step-runs" || parts[2] !== "retry" || request.method !== "post")
    return undefined;
  const rounds = await store.list<StoredMarketingRound>(MARKETING_COLLECTION.rounds);
  const found = rounds.find((row) =>
    (row.value.view.steps ?? []).some((step) => step.id === parts[1]),
  );
  if (!found) return fail("环节不存在", 404, 68012);
  const nextSteps = (found.value.view.steps ?? []).map((step) =>
    step.id === parts[1]
      ? { ...step, status: "running" as const, attempts: (step.attempts ?? 0) + 1 }
      : step,
  );
  const next = await saveRound(store, {
    ...found.value,
    view: { ...found.value.view, steps: nextSteps, status: "scripting" },
  });
  await startMarketingTask(
    store,
    dependencies,
    request,
    "marketing.retry-step",
    `${parts[1]}:retry:${nextSteps.find((step) => step.id === parts[1])?.attempts}`,
    { project_id: found.value.project_id, round_id: found.value.view.id, step_id: parts[1] },
  );
  return localResponse(next);
};

const promptFromScript = (script: BackendScript, format: BackendScriptPrompt["format"]) => {
  const body = (script.shots ?? [])
    .map(
      (shot, index) =>
        `${index + 1}. [${shot.start}-${shot.end}s] ${shot.scene}；${shot.camera}；${shot.narration}`,
    )
    .join("\n");
  return {
    format,
    prompt: body,
    edited: false,
    stale: false,
    adaptation: null,
    adapt_credits: format === "h3" ? 2 : 0,
  } satisfies BackendScriptPrompt;
};

const marketingRenderMedia = async (
  store: LocalContentStore,
  round: BackendRound,
  script: BackendScript,
) => {
  const modelKey = round.settings.video_model;
  if (!modelKey) fail("本轮没有配置视频模型", 400, 68004);
  const saved = await store.get<StoredMarketingPrompt>(MARKETING_COLLECTION.prompts, script.id);
  const prompt = saved?.view.prompt || promptFromScript(script, "generic").prompt;
  if (!prompt.trim()) fail("脚本还没有可出片的镜头内容", 400, 68015);
  const params = recordOf(round.settings.params) ?? {};
  return {
    model_key: modelKey,
    kind: "video",
    input: {
      op: "t2v",
      ...params,
      prompt,
    },
  };
};

const getOrCreatePrompt = async (
  store: LocalContentStore,
  scriptRow: StoredMarketingScript,
  format: BackendScriptPrompt["format"] = "generic",
) => {
  const current = await store.get<StoredMarketingPrompt>(
    MARKETING_COLLECTION.prompts,
    scriptRow.view.id,
  );
  if (current) return current;
  const next: StoredMarketingPrompt = {
    project_id: scriptRow.project_id,
    round_id: scriptRow.round_id,
    view: promptFromScript(scriptRow.view, format),
  };
  await store.put(MARKETING_COLLECTION.prompts, scriptRow.view.id, next);
  return next;
};

const routeScripts = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (parts[0] !== "marketing-scripts") return undefined;
  const scriptRow = await requireScript(store, parts[1] ?? "");
  const script = scriptRow.view;
  if (parts.length === 2 && request.method === "put") {
    const data = recordOf(request.data) ?? {};
    if (numberValue(data.revision) !== script.revision) fail("内容已在别处修改", 409, 68009);
    const narrations = Array.isArray(data.narrations) ? data.narrations : [];
    if (narrations.length !== (script.shots ?? []).length)
      fail("旁白数量与镜头数不一致", 400, 68015);
    const next: BackendScript = {
      ...script,
      shots: (script.shots ?? []).map((shot, index) => ({
        ...shot,
        narration:
          typeof narrations[index] === "string" ? String(narrations[index]) : shot.narration,
      })),
      edited: true,
      revision: script.revision + 1,
    };
    return localResponse(await saveScript(store, { ...scriptRow, view: next }));
  }
  if (parts.length === 3 && parts[2] === "restore" && request.method === "post") {
    const next: BackendScript = {
      ...script,
      shots: scriptRow.original_shots,
      flags: scriptRow.original_flags,
      edited: false,
      revision: script.revision + 1,
    };
    return localResponse(await saveScript(store, { ...scriptRow, view: next }));
  }
  if (parts.length === 3 && parts[2] === "prompt") {
    const data = recordOf(request.data) ?? {};
    const formatValue = stringField(data, "format");
    const format: BackendScriptPrompt["format"] =
      formatValue === "h3" || formatValue === "seedance" ? formatValue : "generic";
    const prompt = await getOrCreatePrompt(store, scriptRow, format);
    if (request.method === "get") return localResponse(prompt.view);
    if (request.method === "put") {
      const edited = typeof data.prompt === "string" ? data.prompt : prompt.view.prompt;
      const adaptation = recordOf(data.adaptation);
      if (stringField(data, "format") === "h3" && adaptation) {
        const next = {
          ...prompt,
          view: {
            ...prompt.view,
            adaptation: {
              prompt: stringField(adaptation, "prompt"),
              stale: false,
              edited: true,
              updated_at: dependencies.now(),
            },
          },
        };
        await store.put(MARKETING_COLLECTION.prompts, script.id, next);
        return localResponse(next.view);
      }
      const next = {
        ...prompt,
        view: { ...prompt.view, prompt: edited, edited: true, stale: false },
      };
      await store.put(MARKETING_COLLECTION.prompts, script.id, next);
      return localResponse(next.view);
    }
    if (request.method === "delete") {
      await store.remove(MARKETING_COLLECTION.prompts, script.id);
      return localResponse(promptFromScript(script, format));
    }
  }
  if (parts.length === 3 && parts[2] === "adapt" && request.method === "post") {
    const prompt = await getOrCreatePrompt(store, scriptRow, "h3");
    const task = await startMarketingTask(
      store,
      dependencies,
      request,
      "marketing.adapt",
      `${script.id}:adapt:${script.revision}`,
      { project_id: scriptRow.project_id, round_id: scriptRow.round_id, script },
    );
    const adapted =
      stringField(recordOf(task.result?.output), "prompt") || runtimeText(task.result);
    const next = {
      ...prompt,
      view: {
        ...prompt.view,
        adaptation: adapted
          ? {
              prompt: adapted,
              stale: false,
              edited: false,
              updated_at: dependencies.now(),
            }
          : prompt.view.adaptation,
      },
    };
    await store.put(MARKETING_COLLECTION.prompts, script.id, next);
    return localResponse(next.view);
  }
  if (parts.length === 3 && parts[2] === "render" && request.method === "post") {
    const data = recordOf(request.data) ?? {};
    const roundRow = await requireRound(store, scriptRow.round_id);
    const task = await startMarketingTask(
      store,
      dependencies,
      request,
      "marketing.render",
      stringField(data, "idempotency_key") || `${script.id}:render`,
      {
        project_id: scriptRow.project_id,
        round_id: scriptRow.round_id,
        script_id: script.id,
        canvas_id: `marketing:${scriptRow.project_id}`,
        node_id: `mkt:${script.id}`,
        script,
        media: await marketingRenderMedia(store, roundRow.view, script),
      },
    );
    const take: BackendTaskLite = {
      id: task.id || `task-${script.id}`,
      task_ref: task.id,
      status: task.status || "queued",
      progress: 0,
      outputs: [],
      error_message: "",
    };
    const next: BackendScript = {
      ...script,
      status: "rendering",
      revision: script.revision + 1,
      takes: [...(script.takes ?? []), take],
    };
    return localResponse(await saveScript(store, { ...scriptRow, view: next }));
  }
  if (parts.length === 3 && parts[2] === "to-canvas" && request.method === "post") {
    const project = await requireProject(store, scriptRow.project_id);
    const roundRow = await requireRound(store, scriptRow.round_id);
    const saved = await getOrCreatePrompt(store, scriptRow, "generic");
    const nodes = (script.shots ?? []).map((shot, index) => ({
      id: `shot-${index + 1}`,
      type: "canvas",
      position: { x: index * 360, y: 0 },
      data: {
        kind: "video",
        label: `镜头 ${index + 1}`,
        prompt: shot.narration || shot.scene,
        params: {
          prompt: shot.narration || shot.scene,
          aspect_ratio: roundRow.view.settings.params?.aspect_ratio,
          duration: Math.max(1, Math.round(shot.end - shot.start)),
          ...(roundRow.view.settings.params ?? {}),
        },
        ...(roundRow.view.settings.video_model
          ? { model: roundRow.view.settings.video_model }
          : {}),
      },
    }));
    const edges = nodes.slice(1).map((node, index) => ({
      id: `edge-${index + 1}`,
      source: nodes[index]?.id,
      target: node.id,
    }));
    const { handleCanvasRequest } = await import("./canvas-routes");
    const created = await handleCanvasRequest({
      url: "/canvas",
      method: "post",
      data: {
        title: `${project.title} · ${script.title}`.slice(0, 255),
        payload_json: {
          nodes,
          edges,
          viewport: { x: 0, y: 0, zoom: 1 },
          prompt: saved.view.prompt,
        },
      },
      signal: request.signal,
    });
    const canvas = recordOf(created?.data);
    const canvasId = stringField(canvas, "id");
    if (!canvasId) fail("本地画布创建失败", 502, 68011);
    return localResponse({ canvas_id: canvasId });
  }
  return undefined;
};

const deriveSkeletonScripts = (
  dependencies: CreativeRouteDependencies,
  projectId: string,
  round: BackendRound,
) => {
  const count = Math.max(1, round.plan_count);
  return Array.from({ length: count }, (_, index): StoredMarketingScript => {
    const id = dependencies.newId();
    return {
      project_id: projectId,
      round_id: round.id,
      view: {
        id,
        round_id: round.id,
        kind: index === 0 ? "follow" : "create",
        angle: index === 0 ? "follow" : "feature",
        title: index === 0 ? "跟拍版" : `创意脚本 ${index}`,
        hook: "",
        shots: null,
        music: "",
        voice: "",
        flags: [],
        status: "draft",
        edited: false,
        method: null,
        takes: [],
        render_credits: 0,
        error: "",
        revision: 1,
      },
      original_shots: [],
      original_flags: [],
    };
  });
};

/**
 * 物料清单由模型任务完成后由主任务适配器调用，写入本地轮次和脚本骨架。
 */
export const materializeMarketingRoundScripts = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  projectId: string,
  roundId: string,
) => {
  const round = await requireRound(store, roundId);
  const scripts = deriveSkeletonScripts(dependencies, projectId, round.view);
  await Promise.all(
    scripts.map((script) => store.put(MARKETING_COLLECTION.scripts, script.view.id, script)),
  );
  return scripts.map((script) => script.view);
};

const numberValue = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;

/**
 * 处理营销项目、轮次、步骤、脚本和出片任务的本地读写。
 * @returns 已处理时返回原始 DTO，未认领路径返回 undefined
 */
export const handleMarketingRequest = async (
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
) => {
  const store = dependencies.getStore();
  const parts = pathParts(request.url);
  if (parts[0] === "marketing" && parts[1] === "quote" && request.method === "post") {
    const data = recordOf(request.data) ?? {};
    const settings = normalizeSettings(data.settings);
    const steps = [
      { step: "facts" as const, credits: 8 },
      { step: "reverse" as const, credits: data.has_ref === true ? 18 : 0 },
      { step: "follow" as const, credits: data.has_ref === true ? 24 : 0 },
      { step: "create" as const, credits: Math.max(1, settings.autoCount) * 16 },
    ];
    return localResponse({
      credits: steps.reduce((total, item) => total + item.credits, 0),
      steps,
    });
  }
  return (
    (await routeProjects(store, dependencies, request, parts)) ??
    (await routeRounds(store, dependencies, request, parts)) ??
    (await routeStepRuns(store, dependencies, request, parts)) ??
    (await routeScripts(store, dependencies, request, parts))
  );
};
