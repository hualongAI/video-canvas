import type {
  BackendDramaView,
  BackendEpisodeView,
  BackendJobView,
  BackendSegmentView,
  BackendSourcePreflight,
  DramaJobInput,
  DramaRatio,
  DramaSourceKind,
  DramaStep,
  PromptSettings,
  UnitKind,
} from "@/api/drama/type";
import type { BackendAssetDto } from "@/api/asset/type";
import type { CanvasPatchDto } from "@/api/agent/type";
import { publishCanvasPatch } from "@/utils/agent/patch-bus";
import { diffGraph } from "@/utils/canvas/graph-changes";

import {
  DRAMA_COLLECTION,
  reconcileLocalTaskStates,
  runtimeTaskId,
  runtimeTaskView,
  resolveSkillText,
  taskStatus,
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

/** 本地保存的原文；正文和单元目录都只在本机。 */
interface StoredSource {
  /** 草稿 token。 */
  source_token: string;
  /** 原始文件名。 */
  filename: string;
  /** 清理后的原文。 */
  text: string;
  /** Unicode 字符数。 */
  chars: number;
  /** 类型识别值。 */
  kind_guess: "script" | "novel" | "unknown";
  /** 类型识别依据。 */
  kind_signals: string;
  /** 单元种类。 */
  unit_kind: UnitKind;
  /** 带正文的本地单元。 */
  units: Array<{ no: number; title: string; chars: number; text: string }>;
  /** 创建时间。 */
  created_at: string;
}

/** 本地保存的集视图和所属短剧。 */
interface StoredEpisode {
  /** 所属短剧 ID。 */
  drama_id: string;
  /** 后端原始集视图。 */
  view: BackendEpisodeView;
}

/** 本地保存的短剧任务和所属短剧。 */
interface StoredDramaJob {
  /** 所属短剧 ID。 */
  drama_id: string;
  /** 后端原始任务视图。 */
  view: BackendJobView;
}

/** 本地保存的片段和归属。 */
interface StoredDramaSegment {
  /** 所属短剧 ID。 */
  drama_id: string;
  /** 集号。 */
  episode_no: number;
  /** 后端原始片段视图。 */
  view: BackendSegmentView;
}

/** 本地保存的“我的提示词”，使用现有接口的 snake_case 响应。 */
interface StoredDramaPrompt {
  /** 提示词 ID。 */
  id: string;
  /** 所在环节。 */
  step: string;
  /** 名称。 */
  name: string;
  /** 各页正文。 */
  bodies: Record<string, string>;
  /** 乐观锁版本。 */
  revision: number;
  /** 更新时间。 */
  updated_at: string;
}

/** 本地保存的拆镜规划短剧任务。 */
interface StoredDramaRuntimeTask {
  /** 所属短剧 ID。 */
  drama_id: string;
  /** 本地任务 ID。 */
  task_id: string;
  /** 原始运行时 ID。 */
  runtime_id: string;
  /** 动作名。 */
  action: string;
  /** 幂等键。 */
  idempotency_key: string;
  /** 创建时间。 */
  created_at: string;
}

const BUILTIN_PROMPT = (label = "内置") => ({ source: "builtin", label }) as const;

const defaultPromptSettings = (): PromptSettings => ({
  plan: BUILTIN_PROMPT(),
  scripts: BUILTIN_PROMPT(),
  assets: BUILTIN_PROMPT(),
  asset_prompts: BUILTIN_PROMPT(),
  video: BUILTIN_PROMPT(),
  board: BUILTIN_PROMPT(),
});

const promptSettingsFromChoices = async (
  store: LocalContentStore,
  raw: unknown,
): Promise<PromptSettings> => {
  const choices = recordOf(raw) ?? {};
  const settings = defaultPromptSettings();
  const legacyAdapt = recordOf(choices.adapt);
  for (const step of ["plan", "scripts", "assets", "asset_prompts", "video", "board"] as const) {
    const choice =
      recordOf(choices[step]) ?? (step === "plan" || step === "scripts" ? legacyAdapt : undefined);
    const source = stringField(choice, "source");
    if (source === "mine") {
      const id = stringField(choice, "id");
      const prompt = id
        ? await store.get<StoredDramaPrompt>(DRAMA_COLLECTION.prompts, id)
        : undefined;
      settings[step] = {
        source: "mine",
        id,
        label: prompt ? `我的 · ${prompt.name}` : `我的 · ${id}`,
        ...(!prompt && { missing: true }),
      };
    } else if (source === "skill") {
      const skill = stringField(choice, "skill");
      settings[step] = {
        source: "skill",
        skill,
        label: `技能 · ${skill}`,
      };
    }
  }
  return settings;
};

const parseSourceKind = (value: unknown): DramaSourceKind =>
  value === "script" || value === "novel" ? value : "";

const parseRatio = (value: unknown): DramaRatio =>
  value === "9:16" ||
  value === "16:9" ||
  value === "21:9" ||
  value === "3:4" ||
  value === "4:3" ||
  value === "1:1"
    ? value
    : "";

const cleanText = (value: string): string =>
  value
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim();

const sourceTitle = (text: string): string => {
  const first =
    text
      .split("\n")
      .find((line) => line.trim())
      ?.trim() ?? "";
  return first.replace(/^#+\s*/, "").slice(0, 40) || "未命名原文";
};

const splitUnits = (text: string): StoredSource["units"] => {
  const lines = text.split("\n");
  const heading =
    /^(?:第[零一二三四五六七八九十百千万\d]+[集场章回卷节]|(?:INT|EXT)\.|场景\s*\d+)/i;
  const starts = lines
    .map((line, index) => ({ line: line.trim(), index }))
    .filter((item) => heading.test(item.line));
  if (starts.length > 0) {
    return starts.map((item, index) => {
      const nextIndex = starts[index + 1]?.index ?? lines.length;
      const body = lines.slice(item.index, nextIndex).join("\n").trim();
      return {
        no: index + 1,
        title: item.line.slice(0, 80),
        chars: [...body].length,
        text: body,
      };
    });
  }

  const paragraphs = text
    .split(/\n{2,}/)
    .map((item) => item.trim())
    .filter(Boolean);
  const units: StoredSource["units"] = [];
  let buffer = "";
  for (const paragraph of paragraphs.length > 0 ? paragraphs : [text]) {
    if (buffer && [...buffer, "\n\n", paragraph].join("").length > 4000) {
      units.push({
        no: units.length + 1,
        title: sourceTitle(buffer),
        chars: [...buffer].length,
        text: buffer,
      });
      buffer = paragraph;
    } else {
      buffer = buffer ? `${buffer}\n\n${paragraph}` : paragraph;
    }
  }
  if (buffer) {
    units.push({
      no: units.length + 1,
      title: sourceTitle(buffer),
      chars: [...buffer].length,
      text: buffer,
    });
  }
  return units.length > 0 ? units : [{ no: 1, title: "第 1 集", chars: [...text].length, text }];
};

const identifySource = (
  text: string,
): Pick<StoredSource, "kind_guess" | "kind_signals" | "unit_kind"> => {
  if (/^(?:第.*集|[（(]?\s*(?:场景|场)\s*\d+|INT\.|EXT\.)/im.test(text))
    return {
      kind_guess: "script",
      kind_signals: "识别到集、场次或剧本场景标记",
      unit_kind: "episode",
    };
  if (/^(?:第.*[章回卷]|序章|楔子)/m.test(text))
    return {
      kind_guess: "novel",
      kind_signals: "识别到章、回或卷标",
      unit_kind: "chapter",
    };
  return {
    kind_guess: "novel",
    kind_signals: "未识别到剧本标记，按小说正文处理",
    unit_kind: "chunk",
  };
};

const readSourceInput = async (
  request: LocalContentRequest,
): Promise<{ text: string; filename: string; sourceKind: DramaSourceKind }> => {
  const data = request.data;
  if (typeof FormData !== "undefined" && data instanceof FormData) {
    const pasted = typeof data.get("text") === "string" ? String(data.get("text")) : "";
    const file = data.get("file");
    const text =
      pasted.trim() ||
      (typeof file === "object" &&
      file !== null &&
      "text" in file &&
      typeof file.text === "function"
        ? await file.text()
        : "");
    return {
      text,
      filename:
        typeof file === "object" && file !== null && "name" in file && typeof file.name === "string"
          ? file.name
          : pasted
            ? "粘贴文本"
            : "未命名原文",
      sourceKind: parseSourceKind(data.get("source_kind")),
    };
  }
  const record = recordOf(data) ?? {};
  return {
    text: typeof record.text === "string" ? record.text : "",
    filename: typeof record.filename === "string" ? record.filename : "粘贴文本",
    sourceKind: parseSourceKind(record.source_kind),
  };
};

const sourceResponse = (source: StoredSource): BackendSourcePreflight => ({
  source_token: source.source_token,
  filename: source.filename,
  chars: source.chars,
  kind_guess: source.kind_guess,
  kind_signals: source.kind_signals,
  unit_kind: source.unit_kind,
  units: source.units.map(({ no, title, chars }) => ({ no, title, chars })),
  units_total: source.units.length,
  issues: [],
  estimate: estimateForSource(source, 0),
});

const estimateForSource = (source: StoredSource, rangeEnd: number) => {
  const count =
    rangeEnd > 0
      ? Math.max(1, Math.min(source.units.length || 1, Math.trunc(rangeEnd)))
      : Math.max(1, source.units.length);
  const exact = source.kind_guess === "script";
  return {
    episodes_min: exact ? count : Math.max(1, Math.ceil(count / 2)),
    episodes_max: count,
    episodes_exact: exact,
    credits: count * 6,
    minutes: Math.max(1, Math.ceil(count / 2)),
  };
};

const createPreflight = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
) => {
  const input = await readSourceInput(request);
  const text = cleanText(input.text);
  if (!text) fail("原文格式不支持或内容为空", 400, 67002);
  if ([...text].length > 5_000_000) fail("原文超过 500 万字，请删减后再试", 413, 67003);
  const detected = identifySource(text);
  const source: StoredSource = {
    source_token: dependencies.newId(),
    filename: input.filename,
    text,
    chars: [...text].length,
    kind_guess: input.sourceKind || detected.kind_guess,
    kind_signals: detected.kind_signals,
    unit_kind: detected.unit_kind,
    units: splitUnits(text),
    created_at: dependencies.now(),
  };
  await store.put(DRAMA_COLLECTION.sources, source.source_token, source);
  return sourceResponse(source);
};

const requireSource = async (store: LocalContentStore, token: string): Promise<StoredSource> => {
  const source = await store.get<StoredSource>(DRAMA_COLLECTION.sources, token);
  if (!source) return fail("原文草稿不存在，请重新选择文件", 410, 67014);
  return source;
};

const listDramaEpisodes = async (
  store: LocalContentStore,
  dramaId: string,
): Promise<BackendEpisodeView[]> => {
  const rows = await store.list<StoredEpisode>(DRAMA_COLLECTION.episodes);
  return rows
    .filter((row) => row.value.drama_id === dramaId)
    .map((row) => row.value.view)
    .sort((left, right) => left.no - right.no);
};

const listDramaJobs = async (
  store: LocalContentStore,
  dramaId: string,
  active = false,
): Promise<BackendJobView[]> =>
  (await store.list<StoredDramaJob>(DRAMA_COLLECTION.jobs))
    .filter((row) => row.value.drama_id === dramaId)
    .map((row) => row.value.view)
    .filter((job) => !active || job.status === "queued" || job.status === "running")
    .sort((left, right) => right.created_at.localeCompare(left.created_at));

const hydrateDrama = async (
  store: LocalContentStore,
  drama: BackendDramaView,
): Promise<BackendDramaView> => ({
  ...drama,
  episodes: (await listDramaEpisodes(store, drama.id)).map(
    ({ script_md: _script, ...summary }) => summary,
  ),
  active_jobs: await listDramaJobs(store, drama.id, true),
});

const requireDrama = async (
  store: LocalContentStore,
  dramaId: string,
): Promise<BackendDramaView> => {
  const drama = await store.get<BackendDramaView>(DRAMA_COLLECTION.dramas, dramaId);
  if (!drama) return fail("短剧不存在，可能已被删除", 404, 67001);
  return drama;
};

const saveDrama = async (
  store: LocalContentStore,
  drama: BackendDramaView,
  dependencies: CreativeRouteDependencies,
): Promise<BackendDramaView> => {
  const next = { ...drama, updated_at: dependencies.now() };
  await store.put(DRAMA_COLLECTION.dramas, next.id, next);
  return hydrateDrama(store, next);
};

const createDrama = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
) => {
  const data = recordOf(request.data) ?? {};
  const token = stringField(data, "source_token");
  const source = await requireSource(store, token);
  const selected =
    numberValue(data.range_end) > 0
      ? source.units.slice(0, numberValue(data.range_end))
      : source.units;
  const id = dependencies.newId();
  const now = dependencies.now();
  const imageModels = recordOf(data.image_models) ?? {};
  const drama: BackendDramaView = {
    id,
    title: stringField(data, "title").trim() || sourceTitle(source.text),
    canvas_id: dependencies.newId(),
    status: "analyzing",
    source_kind: parseSourceKind(data.source_kind) || "novel",
    genre: stringField(data, "genre"),
    style_key: stringField(data, "style_key"),
    style_custom: stringField(data, "style_custom"),
    ratio: parseRatio(data.ratio),
    target_episodes: selected.length,
    episode_seconds: numberValue(data.episode_seconds, 60),
    text_model: stringField(data, "text_model"),
    video_model: stringField(data, "video_model"),
    image_models: {
      character: stringField(imageModels, "character"),
      scene: stringField(imageModels, "scene"),
      prop: stringField(imageModels, "prop"),
    },
    outline_md: "",
    characters_md: "",
    revision: 1,
    episodes: null,
    active_jobs: null,
    created_at: now,
    updated_at: now,
    source_chars: source.chars,
    units_total: source.units.length,
    unit_kind: source.unit_kind,
    phase: "running",
    plan_cursor: 0,
    range_end: numberValue(data.range_end),
    pause_reason: "",
    pause_code: "",
    prompt_settings: await promptSettingsFromChoices(store, data.prompts),
  };
  await store.put(DRAMA_COLLECTION.dramas, id, drama);
  await store.put(DRAMA_COLLECTION.sourceLinks, id, {
    drama_id: id,
    source_token: token,
  });
  await Promise.all(
    selected.map((unit, index) => {
      const episode: BackendEpisodeView = {
        no: index + 1,
        title: unit.title,
        synopsis: "",
        script_status: "empty",
        locked: false,
        revision: 1,
        updated_at: now,
        storyboard_status: "empty",
        segment_count: 0,
        segment_seconds: 0,
        done_segment_count: 0,
        final: null,
        final_stale: false,
        hook: "",
        cliffhanger: "",
        unit_from: unit.no,
        unit_to: unit.no,
        script_md: source.kind_guess === "script" ? unit.text : "",
      };
      return store.put<StoredEpisode>(DRAMA_COLLECTION.episodes, `${id}:${index + 1}`, {
        drama_id: id,
        view: episode,
      });
    }),
  );

  const requestId = dependencies.newId();
  try {
    const raw = await dependencies.submitRuntimeTask(
      {
        action: "drama.start",
        idempotency_key: id,
        payload: {
          drama_id: id,
          canvas_id: drama.canvas_id,
          source_token: token,
          settings: drama,
          units: selected,
        },
      },
      request.signal,
    );
    const task = readLocalRuntimeTask(raw);
    const job: BackendJobView = {
      id: runtimeTaskId(task, requestId),
      step: "analyze",
      episodes: [],
      status:
        task.status === "failed" ? "failed" : task.status === "succeeded" ? "succeeded" : "running",
      progress: task.status === "succeeded" ? 100 : 0,
      credits: 0,
      error_code: task.status === "failed" ? 67008 : 0,
      error_message: task.status === "failed" ? runtimeText(task.result) || "启动失败" : "",
      created_at: now,
      finished_at: task.status === "failed" || task.status === "succeeded" ? now : null,
      result: null,
      lane: "pipeline",
      batch_from: 0,
      batch_to: 0,
    };
    await store.put<StoredDramaJob>(DRAMA_COLLECTION.jobs, job.id, {
      drama_id: id,
      view: job,
    });
    if (job.status === "succeeded")
      await applyDramaOutput(store, drama, "analyze", task.result, job.id, dependencies);
    await store.put<StoredDramaRuntimeTask>(DRAMA_COLLECTION.runtimeTasks, job.id, {
      drama_id: id,
      task_id: job.id,
      runtime_id: task.id,
      action: "drama.start",
      idempotency_key: id,
      created_at: now,
    });
  } catch {
    const job: BackendJobView = {
      id: requestId,
      step: "analyze",
      episodes: [],
      status: "failed",
      progress: 0,
      credits: 0,
      error_code: 67008,
      error_message: "本地计算任务未能启动",
      created_at: now,
      finished_at: dependencies.now(),
      result: null,
      lane: "pipeline",
      batch_from: 0,
      batch_to: 0,
    };
    await store.put<StoredDramaJob>(DRAMA_COLLECTION.jobs, job.id, {
      drama_id: id,
      view: job,
    });
    drama.status = "failed";
    drama.phase = "paused";
    drama.pause_reason = job.error_message;
    drama.pause_code = "failed";
    await store.put(DRAMA_COLLECTION.dramas, id, drama);
  }
  return hydrateDrama(store, drama);
};

const applyDramaOutput = async (
  store: LocalContentStore,
  drama: BackendDramaView,
  step: string,
  runtimeResult: Record<string, unknown> | undefined,
  runId: string,
  dependencies: CreativeRouteDependencies,
): Promise<void> => {
  const result = recordOf(runtimeResult);
  const output = recordOf(result?.output);
  const at = dependencies.now();
  if (step === "analyze" && output) {
    drama.outline_md = stringField(output, "outline_md");
    drama.characters_md = stringField(output, "characters_md");
    drama.status = "outlined";
    await store.put(DRAMA_COLLECTION.dramas, drama.id, {
      ...drama,
      updated_at: at,
      revision: drama.revision + 1,
    });
    return;
  }
  if ((step === "plan" || step === "outline" || step === "scripts") && output) {
    if (typeof output.outline_md === "string") drama.outline_md = output.outline_md;
    if (typeof output.characters_md === "string") drama.characters_md = output.characters_md;
    if (Array.isArray(output.episodes)) {
      for (const item of output.episodes) {
        const episode = recordOf(item);
        if (!episode) continue;
        const no = numberValue(episode.no, numberValue(episode.unit_from, 0));
        if (no <= 0) continue;
        const key = `${drama.id}:${no}`;
        const current = await store.get<StoredEpisode>(DRAMA_COLLECTION.episodes, key);
        const view: BackendEpisodeView = current?.view ?? {
          no,
          title: `第 ${no} 集`,
          synopsis: "",
          script_status: "empty",
          locked: false,
          revision: 1,
          updated_at: at,
          storyboard_status: "empty",
          segment_count: 0,
          segment_seconds: 0,
          done_segment_count: 0,
          final: null,
          final_stale: false,
          hook: "",
          cliffhanger: "",
          unit_from: 0,
          unit_to: 0,
          script_md: "",
        };
        await store.put<StoredEpisode>(DRAMA_COLLECTION.episodes, key, {
          drama_id: drama.id,
          view: {
            ...view,
            title: stringField(episode, "title") || view.title,
            synopsis: stringField(episode, "synopsis") || view.synopsis,
            script_md: stringField(episode, "script_md") || view.script_md,
            script_status:
              step === "scripts" && stringField(episode, "script_md")
                ? "ready"
                : view.script_status,
            hook: stringField(episode, "hook") || view.hook,
            cliffhanger: stringField(episode, "cliffhanger") || view.cliffhanger,
            unit_from: numberValue(episode.unit_from, view.unit_from ?? 0),
            unit_to: numberValue(episode.unit_to, view.unit_to ?? 0),
            revision: view.revision + 1,
            updated_at: at,
          },
        });
      }
    }
    if (step === "scripts" && typeof output.script_md === "string") {
      const episodes = await listDramaEpisodes(store, drama.id);
      const selected = Array.isArray(result?.episodes) ? result.episodes.map(Number) : [];
      await Promise.all(
        episodes
          .filter((episode) => selected.length === 0 || selected.includes(episode.no))
          .map((episode) =>
            store.put<StoredEpisode>(DRAMA_COLLECTION.episodes, `${drama.id}:${episode.no}`, {
              drama_id: drama.id,
              view: {
                ...episode,
                script_md: output.script_md as string,
                script_status: "ready",
                revision: episode.revision + 1,
                updated_at: at,
              },
            }),
          ),
      );
    }
    drama.status = "scripting";
    drama.phase = "done";
    await store.put(DRAMA_COLLECTION.dramas, drama.id, {
      ...drama,
      revision: drama.revision + 1,
      updated_at: at,
    });
    return;
  }
  if (step === "breakdown" && output && Array.isArray(output.assets)) {
    await syncDramaAssetsToCanvas(
      store,
      dependencies,
      drama,
      canonicalDramaAssets(output.assets),
      runId,
    );
    const episodes = await listDramaEpisodes(store, drama.id);
    const lockedNumbers = episodeList(result?.episodes);
    await Promise.all(
      episodes
        .filter((episode) => lockedNumbers.length === 0 || lockedNumbers.includes(episode.no))
        .map((episode) =>
          store.put<StoredEpisode>(DRAMA_COLLECTION.episodes, `${drama.id}:${episode.no}`, {
            drama_id: drama.id,
            view: {
              ...episode,
              locked: true,
              revision: episode.revision + 1,
              updated_at: at,
            },
          }),
        ),
    );
    return;
  }
  if (step === "asset_prompts" && output && Array.isArray(output.prompts)) {
    const prompts = output.prompts.flatMap((raw) => {
      const prompt = recordOf(raw);
      const nodeId = stringField(prompt, "node_id");
      const text = stringField(prompt, "prompt");
      return nodeId && text ? [{ node_id: nodeId, prompt: text }] : [];
    });
    await applyDramaAssetPrompts(store, dependencies, drama, prompts, runId);
    return;
  }
  if (step === "storyboard" && output && Array.isArray(output.segments)) {
    const episodeNumber = numberValue(recordOf(result)?.episode, 1);
    const existing = await store.list<StoredDramaSegment>(DRAMA_COLLECTION.segments);
    await Promise.all(
      existing
        .filter((row) => row.value.drama_id === drama.id && row.value.episode_no === episodeNumber)
        .map((row) => store.remove(DRAMA_COLLECTION.segments, row.id)),
    );
    await Promise.all(
      output.segments.map((item, index) => {
        const segment = recordOf(item) ?? {};
        const id = dependencies.newId();
        return store.put<StoredDramaSegment>(DRAMA_COLLECTION.segments, id, {
          drama_id: drama.id,
          episode_no: episodeNumber,
          view: {
            id,
            episode_no: episodeNumber,
            seq: index,
            seconds: numberValue(segment.seconds, 10),
            prompt: stringField(segment, "prompt"),
            takes: [],
            chosen_task_id: "",
            status: "idle",
            revision: 1,
            updated_at: at,
            adaptations: {},
          },
        });
      }),
    );
  }
};

type DramaCanvas = {
  id: string;
  title: string;
  revision: number;
  payload_json: Record<string, unknown>;
};

type DramaCanvasNode = Record<string, unknown> & {
  id: string;
  type?: string;
  parentId?: string;
  position?: { x: number; y: number };
  data?: Record<string, unknown>;
};

type DramaCanvasEdge = Record<string, unknown> & {
  id: string;
  source: string;
  target: string;
};

type LocalDramaAsset = {
  node_id: string;
  type: string;
  name: string;
  look: string;
  aliases: string[];
  episodes: number[] | null;
  description: string;
  voice_prompt: string;
  needs_prompt: boolean;
};

const dramaKey = (value: string): string => value.trim().toLocaleLowerCase();

const episodeList = (value: unknown): number[] =>
  Array.isArray(value)
    ? value.map(Number).filter((item) => Number.isSafeInteger(item) && item > 0)
    : [];

const unionEpisodes = (left: number[] | null, right: number[] | null): number[] | null => {
  if (left === null) return right;
  if (right === null) return left;
  if (left.length === 0 || right.length === 0) return [];
  return [...new Set([...left, ...right])].sort((a, b) => a - b);
};

const loadDramaCanvas = async (
  dependencies: CreativeRouteDependencies,
  canvasId: string,
  signal?: AbortSignal,
): Promise<{
  canvas: DramaCanvas;
  nodes: DramaCanvasNode[];
  edges: DramaCanvasEdge[];
}> => {
  const canvasRequest =
    dependencies.canvasRequest ?? (await import("./canvas-routes")).handleCanvasRequest;
  const response = await canvasRequest({
    url: `/canvas/${encodeURIComponent(canvasId)}`,
    method: "get",
    signal,
  });
  const canvas = recordOf(response?.data) as DramaCanvas | undefined;
  if (!canvas) return fail("短剧画布不存在", 404, 30001);
  return {
    canvas,
    nodes: arrayField(canvas.payload_json, "nodes") as DramaCanvasNode[],
    edges: arrayField(canvas.payload_json, "edges") as DramaCanvasEdge[],
  };
};

const saveDramaCanvas = async (
  dependencies: CreativeRouteDependencies,
  canvasId: string,
  revision: number,
  payload: Record<string, unknown>,
  nodes: DramaCanvasNode[],
  edges: DramaCanvasEdge[],
  runId: string,
  signal?: AbortSignal,
) => {
  const beforeNodes = arrayField(payload, "nodes") as DramaCanvasNode[];
  const beforeEdges = arrayField(payload, "edges") as DramaCanvasEdge[];
  const canvasRequest =
    dependencies.canvasRequest ?? (await import("./canvas-routes")).handleCanvasRequest;
  const response = await canvasRequest({
    url: `/canvas/${encodeURIComponent(canvasId)}`,
    method: "put",
    data: {
      revision,
      payload_json: { ...payload, nodes, edges },
    },
    signal,
  });
  const saved = recordOf(response?.data) as DramaCanvas | undefined;
  if (!saved) return fail("短剧画布保存失败", 502, 30002);
  const changes = diffGraph(
    { nodes: beforeNodes as never[], edges: beforeEdges as never[] },
    { nodes: nodes as never[], edges: edges as never[] },
  );
  if (changes.length > 0) {
    const patch: CanvasPatchDto = {
      mutation_id: crypto.randomUUID(),
      run_id: runId,
      canvas_id: canvasId,
      kind: "apply_ops",
      revision_before: revision,
      revision_after: saved.revision,
      changes,
    };
    publishCanvasPatch(patch);
  }
  return saved;
};

const canonicalDramaAssets = (raw: unknown[]): LocalDramaAsset[] =>
  raw.flatMap((item) => {
    const asset = recordOf(item);
    const type = stringField(asset, "type");
    const name = stringField(asset, "name");
    if (!["character", "scene", "prop"].includes(type) || !name) return [];
    return [
      {
        node_id: "",
        type,
        name,
        look: stringField(asset, "look"),
        aliases: arrayField(asset, "aliases").map(String),
        episodes: episodeList(asset?.episodes),
        description: stringField(asset, "description"),
        voice_prompt: stringField(asset, "voice_prompt"),
        needs_prompt: false,
      },
    ];
  });

const syncDramaAssetsToCanvas = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  drama: BackendDramaView,
  assets: LocalDramaAsset[],
  runId: string,
  signal?: AbortSignal,
): Promise<LocalDramaAsset[]> => {
  const { canvas, nodes, edges } = await loadDramaCanvas(dependencies, drama.canvas_id, signal);
  const nextNodes = structuredClone(nodes);
  const nextAssets = assets.map((asset) => ({ ...asset }));
  for (const asset of nextAssets) {
    const keys = new Set([asset.name, ...asset.aliases].map(dramaKey).filter(Boolean));
    const existing = nextNodes.find((node) => {
      const meta = recordOf(node.data?.drama);
      return (
        stringField(meta, "type") === asset.type &&
        dramaKey(stringField(meta, "look")) === dramaKey(asset.look) &&
        (keys.has(dramaKey(stringField(meta, "name"))) ||
          arrayField(meta, "aliases")
            .map(String)
            .some((alias) => keys.has(dramaKey(alias))))
      );
    });
    if (existing) {
      existing.data ??= {};
      const meta = recordOf(existing.data.drama) ?? {};
      const existingEpisodes =
        Object.prototype.hasOwnProperty.call(meta, "episodes") && meta.episodes === null
          ? null
          : episodeList(meta.episodes);
      meta.episodes = unionEpisodes(existingEpisodes, asset.episodes);
      meta.aliases = [...new Set([...arrayField(meta, "aliases").map(String), ...asset.aliases])];
      existing.data.drama = meta;
      asset.node_id = existing.id;
      asset.episodes = meta.episodes === null ? null : episodeList(meta.episodes);
      asset.aliases = arrayField(meta, "aliases").map(String);
      asset.needs_prompt = false;
      continue;
    }
    const id = `n_${dependencies.newId()}`;
    const kind = asset.type === "character" ? "character" : "image";
    const y = asset.type === "scene" ? 800 : asset.type === "prop" ? 1600 : 0;
    const sameRow = nextNodes.filter(
      (node) => stringField(recordOf(node.data?.drama), "type") === asset.type,
    ).length;
    const data: Record<string, unknown> = {
      kind,
      label: asset.look ? `${asset.name} · ${asset.look}` : asset.name,
      drama: {
        type: asset.type,
        name: asset.name,
        look: asset.look,
        episodes: asset.episodes,
        aliases: asset.aliases,
        description: asset.description,
      },
      model:
        asset.type === "character"
          ? drama.image_models?.character
          : asset.type === "scene"
            ? drama.image_models?.scene
            : drama.image_models?.prop,
    };
    if (kind === "character") {
      data.character = {
        name: asset.name,
        look: asset.look || "基础形象",
        description: asset.description,
        extras: [],
        voice: null,
        ...(asset.voice_prompt && { voicePrompt: asset.voice_prompt }),
      };
    }
    nextNodes.push({
      id,
      type: "canvas",
      position: { x: sameRow * 360, y },
      data,
    });
    asset.node_id = id;
    asset.needs_prompt = true;
  }
  await saveDramaCanvas(
    dependencies,
    drama.canvas_id,
    canvas.revision,
    canvas.payload_json,
    nextNodes,
    edges,
    runId,
    signal,
  );
  await store.put(DRAMA_COLLECTION.assetNodes, drama.id, nextAssets);
  await store.put(DRAMA_COLLECTION.assets, drama.id, nextAssets);
  return nextAssets;
};

const applyDramaAssetPrompts = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  drama: BackendDramaView,
  prompts: Array<{ node_id: string; prompt: string }>,
  runId: string,
  signal?: AbortSignal,
): Promise<void> => {
  const { canvas, nodes, edges } = await loadDramaCanvas(dependencies, drama.canvas_id, signal);
  const byId = new Map(prompts.map((item) => [item.node_id, item.prompt]));
  for (const node of nodes) {
    const prompt = byId.get(node.id);
    if (!prompt) continue;
    node.data ??= {};
    node.data.prompt = prompt;
    node.data.params = {
      ...(recordOf(node.data.params) ?? {}),
      prompt,
    };
  }
  await saveDramaCanvas(
    dependencies,
    drama.canvas_id,
    canvas.revision,
    canvas.payload_json,
    nodes,
    edges,
    runId,
    signal,
  );
  await store.put(DRAMA_COLLECTION.assetPrompts, drama.id, prompts);
  const assets = await dramaCanvasAssets(store, drama.id);
  await store.put(
    DRAMA_COLLECTION.assetNodes,
    drama.id,
    assets.map((asset) => (byId.has(asset.node_id) ? { ...asset, needs_prompt: false } : asset)),
  );
};

const removeDramaEpisodeFromAssets = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  drama: BackendDramaView,
  episodeNo: number,
): Promise<void> => {
  const { canvas, nodes, edges } = await loadDramaCanvas(dependencies, drama.canvas_id);
  for (const node of nodes) {
    const meta = recordOf(node.data?.drama);
    if (!meta || !Array.isArray(meta.episodes) || meta.episodes.length === 0) continue;
    const episodes = episodeList(meta.episodes);
    const next = episodes
      .filter((no) => no !== episodeNo)
      .map((no) => (no > episodeNo ? no - 1 : no));
    meta.episodes = next.length === 0 ? null : next;
    node.data ??= {};
    node.data.drama = meta;
  }
  await saveDramaCanvas(
    dependencies,
    drama.canvas_id,
    canvas.revision,
    canvas.payload_json,
    nodes,
    edges,
    `drama:${drama.id}:remove-episode`,
  );
  const assets = await dramaCanvasAssets(store, drama.id);
  await store.put(
    DRAMA_COLLECTION.assetNodes,
    drama.id,
    assets.map((asset) => ({
      ...asset,
      episodes:
        asset.episodes === null
          ? null
          : (() => {
              const next = asset.episodes
                .filter((no) => no !== episodeNo)
                .map((no) => (no > episodeNo ? no - 1 : no));
              return next.length === 0 ? null : next;
            })(),
    })),
  );
};

const dramaCanvasAssets = async (
  store: LocalContentStore,
  dramaId: string,
): Promise<LocalDramaAsset[]> =>
  (await store.get<LocalDramaAsset[]>(DRAMA_COLLECTION.assetNodes, dramaId)) ?? [];

export const dramaPromptForJob = (
  step: DramaStep,
): "plan" | "scripts" | "assets" | "asset_prompts" | "video" | "board" | undefined => {
  if (step === "plan" || step === "scripts") return step;
  if (step === "breakdown") return "assets";
  if (step === "asset_prompts") return "asset_prompts";
  if (step === "storyboard") return "video";
  return undefined;
};

const resolveDramaPromptBinding = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  drama: BackendDramaView,
  step: DramaStep,
): Promise<Record<string, unknown> | undefined> => {
  const promptStep = dramaPromptForJob(step);
  if (!promptStep) return undefined;
  const setting = drama.prompt_settings?.[promptStep] ?? BUILTIN_PROMPT();
  if (setting.source === "mine") {
    const id = setting.id ?? "";
    const prompt = id
      ? await store.get<StoredDramaPrompt>(DRAMA_COLLECTION.prompts, id)
      : undefined;
    if (!prompt) return fail("选中的我的提示词不存在，请重新选择", 404, 67016);
    const body = Object.entries(prompt.bodies)
      .map(([page, content]) => `## ${page}\n${content}`)
      .join("\n\n")
      .trim();
    return {
      step: promptStep,
      source: "mine",
      prompt_id: id,
      prompt_name: prompt.name,
      revision: prompt.revision,
      body,
    };
  }
  if (setting.source === "skill") {
    const skillName = setting.skill ?? "";
    const skill = skillName ? await resolveSkillText(dependencies, skillName) : undefined;
    return {
      step: promptStep,
      source: "skill",
      skill_name: skillName,
      ...(skill && {
        skill_title: skill.title,
        version: skill.version,
        body: skill.body,
      }),
      resolve_effective: !skill?.body,
    };
  }
  return { step: promptStep, source: "builtin" };
};

const numberValue = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const routeSources = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (
    parts.length === 2 &&
    parts[0] === "drama-sources" &&
    parts[1] === "preflight" &&
    request.method === "post"
  ) {
    return localResponse(await createPreflight(store, dependencies, request));
  }
  if (
    parts.length === 3 &&
    parts[0] === "drama-sources" &&
    parts[2] === "estimate" &&
    request.method === "post"
  ) {
    const source = await requireSource(store, parts[1] ?? "");
    return localResponse(estimateForSource(source, numberValue(recordOf(request.data)?.range_end)));
  }
  return undefined;
};

const routeDramaCollection = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (parts[0] !== "dramas") return undefined;
  if (parts.length === 1) {
    if (request.method === "post")
      return localResponse(await createDrama(store, dependencies, request));
    if (request.method === "get") {
      const keyword = queryString(request, "keyword")?.trim().toLowerCase() ?? "";
      const page = Math.max(1, queryNumber(request, "page", 1));
      const pageSize = Math.max(1, queryNumber(request, "page_size", 20));
      const all = (await store.list<BackendDramaView>(DRAMA_COLLECTION.dramas))
        .map((row) => row.value)
        .filter((drama) => !keyword || drama.title.toLowerCase().includes(keyword))
        .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
      const list = all.slice((page - 1) * pageSize, page * pageSize).map((drama) => ({
        id: drama.id,
        title: drama.title,
        status: drama.status,
        phase: drama.phase,
        episode_count: drama.target_episodes,
        locked_count: 0,
        cover_url: "",
        updated_at: drama.updated_at,
      }));
      return localResponse({ list, total: all.length, page, page_size: pageSize });
    }
  }
  if (parts.length === 2) {
    if (request.method === "get")
      return localResponse(await hydrateDrama(store, await requireDrama(store, parts[1] ?? "")));
    if (request.method === "delete") {
      const dramaId = parts[1] ?? "";
      const drama = await requireDrama(store, dramaId);
      const canvasRequest =
        dependencies.canvasRequest ?? (await import("./canvas-routes")).handleCanvasRequest;
      await canvasRequest({
        url: `/canvas/${encodeURIComponent(drama.canvas_id)}`,
        method: "delete",
        signal: request.signal,
      }).catch(() => undefined);
      const [episodes, jobs, segments, runtimeTasks] = await Promise.all([
        store.list<StoredEpisode>(DRAMA_COLLECTION.episodes),
        store.list<StoredDramaJob>(DRAMA_COLLECTION.jobs),
        store.list<StoredDramaSegment>(DRAMA_COLLECTION.segments),
        store.list<StoredDramaRuntimeTask>(DRAMA_COLLECTION.runtimeTasks),
      ]);
      await Promise.all([
        ...episodes
          .filter((row) => row.value.drama_id === dramaId)
          .map((row) => store.remove(DRAMA_COLLECTION.episodes, row.id)),
        ...jobs
          .filter((row) => row.value.drama_id === dramaId)
          .map((row) => store.remove(DRAMA_COLLECTION.jobs, row.id)),
        ...segments
          .filter((row) => row.value.drama_id === dramaId)
          .map((row) => store.remove(DRAMA_COLLECTION.segments, row.id)),
        ...runtimeTasks
          .filter((row) => row.value.drama_id === dramaId)
          .map((row) => store.remove(DRAMA_COLLECTION.runtimeTasks, row.id)),
        store.remove(DRAMA_COLLECTION.sourceLinks, dramaId),
        store.remove(DRAMA_COLLECTION.assets, dramaId),
        store.remove(DRAMA_COLLECTION.assetNodes, dramaId),
        store.remove(DRAMA_COLLECTION.assetPrompts, dramaId),
        store.remove(DRAMA_COLLECTION.dramas, dramaId),
      ]);
      return localResponse(undefined);
    }
    if (request.method === "patch") {
      const current = await requireDrama(store, parts[1] ?? "");
      const data = recordOf(request.data) ?? {};
      const revision = numberValue(data.revision);
      const nextPromptSettings =
        "prompts" in data
          ? await promptSettingsFromChoices(store, data.prompts)
          : current.prompt_settings;
      const next = await store.update<BackendDramaView>(
        DRAMA_COLLECTION.dramas,
        current.id,
        (stored) => {
          if (!stored) return undefined;
          if (stored.revision !== revision) fail("短剧已在别处修改", 409, 59002);
          const pickString = (key: string, old: string) =>
            typeof data[key] === "string" ? String(data[key]) : old;
          return {
            ...stored,
            title: pickString("title", stored.title),
            genre: pickString("genre", stored.genre),
            style_key: pickString("style_key", stored.style_key),
            style_custom: pickString("style_custom", stored.style_custom),
            ratio: "ratio" in data ? parseRatio(data.ratio) : stored.ratio,
            text_model: pickString("text_model", stored.text_model),
            outline_md: pickString("outline_md", stored.outline_md),
            characters_md: pickString("characters_md", stored.characters_md),
            prompt_settings: nextPromptSettings,
            revision: stored.revision + 1,
            updated_at: dependencies.now(),
          };
        },
      );
      if (!next) return fail("短剧不存在，可能已被删除", 404, 67001);
      return localResponse(await hydrateDrama(store, next));
    }
  }
  return undefined;
};

const routeEpisodes = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (parts[0] !== "dramas" || parts[2] !== "episodes") return undefined;
  const drama = await requireDrama(store, parts[1] ?? "");
  if (parts.length === 3 && request.method === "post") {
    const episodes = await listDramaEpisodes(store, drama.id);
    const no = episodes.length + 1;
    const now = dependencies.now();
    const data = recordOf(request.data) ?? {};
    const episode: BackendEpisodeView = {
      no,
      title: stringField(data, "title") || `第 ${no} 集`,
      synopsis: stringField(data, "synopsis"),
      script_status: "empty",
      locked: false,
      revision: 1,
      updated_at: now,
      storyboard_status: "empty",
      segment_count: 0,
      segment_seconds: 0,
      done_segment_count: 0,
      final: null,
      final_stale: false,
      hook: "",
      cliffhanger: "",
      unit_from: 0,
      unit_to: 0,
      script_md: "",
    };
    await store.put<StoredEpisode>(DRAMA_COLLECTION.episodes, `${drama.id}:${no}`, {
      drama_id: drama.id,
      view: episode,
    });
    await saveDrama(
      store,
      { ...drama, target_episodes: drama.target_episodes + 1, revision: drama.revision + 1 },
      dependencies,
    );
    return localResponse(episode);
  }
  const no = Number(parts[3]);
  if (!Number.isSafeInteger(no) || no <= 0) fail("集号不合法", 400, 59001);
  const key = `${drama.id}:${no}`;
  const row = await store.get<StoredEpisode>(DRAMA_COLLECTION.episodes, key);
  if (!row) return fail("这一集不存在", 404, 67001);
  if (parts.length === 4) {
    if (request.method === "get") return localResponse(row.view);
    if (request.method === "patch") {
      const data = recordOf(request.data) ?? {};
      if (numberValue(data.revision) !== row.view.revision) fail("这一集已在别处修改", 409, 59002);
      if (row.view.locked && typeof data.script_md === "string")
        fail("这一集已拆解资产，剧本已锁定", 409, 67005);
      const pick = (key: string, old: string) =>
        typeof data[key] === "string" ? String(data[key]) : old;
      const next: BackendEpisodeView = {
        ...row.view,
        title: pick("title", row.view.title),
        synopsis: pick("synopsis", row.view.synopsis),
        script_md: pick("script_md", row.view.script_md),
        hook: pick("hook", row.view.hook ?? ""),
        cliffhanger: pick("cliffhanger", row.view.cliffhanger ?? ""),
        revision: row.view.revision + 1,
        updated_at: dependencies.now(),
      };
      await store.put<StoredEpisode>(DRAMA_COLLECTION.episodes, key, {
        ...row,
        view: next,
      });
      return localResponse(next);
    }
    if (request.method === "delete") {
      const episodes = await listDramaEpisodes(store, drama.id);
      const updates = episodes
        .filter((episode) => episode.no > no)
        .map((episode) =>
          store.put<StoredEpisode>(DRAMA_COLLECTION.episodes, `${drama.id}:${episode.no - 1}`, {
            drama_id: drama.id,
            view: { ...episode, no: episode.no - 1, revision: episode.revision + 1 },
          }),
        );
      await Promise.all([...updates, store.remove(DRAMA_COLLECTION.episodes, key)]);
      for (const episode of episodes.filter((item) => item.no > no)) {
        await store.remove(DRAMA_COLLECTION.episodes, `${drama.id}:${episode.no}`);
      }
      const segments = await store.list<StoredDramaSegment>(DRAMA_COLLECTION.segments);
      for (const segment of segments.filter(
        (item) => item.value.drama_id === drama.id && item.value.episode_no > no,
      )) {
        const shifted = {
          ...segment.value,
          episode_no: segment.value.episode_no - 1,
          view: {
            ...segment.value.view,
            episode_no: segment.value.episode_no - 1,
            revision: segment.value.view.revision + 1,
          },
        };
        await store.put(DRAMA_COLLECTION.segments, segment.id, shifted);
      }
      await removeDramaEpisodeFromAssets(store, dependencies, drama, no);
      await saveDrama(
        store,
        {
          ...drama,
          target_episodes: Math.max(0, drama.target_episodes - 1),
          revision: drama.revision + 1,
        },
        dependencies,
      );
      return localResponse(undefined);
    }
  }
  return undefined;
};

const routeJobEstimate = async (
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (
    parts[0] === "dramas" &&
    parts[2] === "estimate" &&
    parts.length === 3 &&
    request.method === "post"
  ) {
    const data = recordOf(request.data) ?? {};
    const episodes = Array.isArray(data.episodes) ? data.episodes.length : 0;
    const step = stringField(data, "step");
    const raw = await dependencies.submitRuntimeTask(
      {
        action: "drama.estimate",
        idempotency_key: dependencies.newId(),
        payload: { drama_id: parts[1], ...data },
      },
      request.signal,
    );
    const task = readLocalRuntimeTask(raw);
    const credits =
      numberValue(task.result?.credits) ||
      numberValue(recordOf(raw)?.credits) ||
      (step === "compose" ? 0 : Math.max(1, episodes) * (step === "storyboard" ? 6 : 3));
    return localResponse({
      credits,
      gap_episodes: Array.isArray(task.result?.gap_episodes) ? task.result.gap_episodes : [],
    });
  }
  return undefined;
};

const routeJobs = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (parts[0] !== "dramas" || parts[2] !== "jobs") return undefined;
  const drama = await requireDrama(store, parts[1] ?? "");
  if (parts.length === 3) {
    if (request.method === "get")
      return localResponse({
        items: await listDramaJobs(store, drama.id, queryString(request, "status") === "active"),
      });
    if (request.method === "post") {
      const data = recordOf(request.data) ?? {};
      const input = data as Partial<DramaJobInput>;
      const id = dependencies.newId();
      const epNumbers = Array.isArray(input.episodes) ? input.episodes : [];
      const step = (typeof input.step === "string" ? input.step : "analyze") as DramaStep;
      const canvasAssets = await dramaCanvasAssets(store, drama.id);
      const selectedEpisodes = (await listDramaEpisodes(store, drama.id))
        .filter((episode) => epNumbers.length === 0 || epNumbers.includes(episode.no))
        .map((episode) => ({
          no: episode.no,
          title: episode.title,
          synopsis: episode.synopsis,
          source: episode.script_md,
          hook: episode.hook,
          cliffhanger: episode.cliffhanger,
        }));
      const payload: Record<string, unknown> = {
        drama_id: drama.id,
        ...data,
      };
      if (step === "breakdown")
        payload.assets = canvasAssets.map(({ node_id: _nodeId, ...asset }) => asset);
      if (step === "asset_prompts") {
        payload.assets = canvasAssets
          .filter((asset) => asset.node_id && asset.needs_prompt)
          .map(({ node_id, ...asset }) => ({
            node_id,
            asset,
          }));
        if (arrayField(payload, "assets").length === 0)
          fail("没有待生成提示词的短剧资产", 409, 67006);
        payload.style = drama.style_custom;
        payload.genre = drama.genre;
        payload.characters_md = drama.characters_md;
        payload.episodes = selectedEpisodes;
      }
      const promptBinding = await resolveDramaPromptBinding(store, dependencies, drama, step);
      if (promptBinding) {
        payload.prompt_binding = promptBinding;
        if (typeof promptBinding.body === "string") payload.prompt_body = promptBinding.body;
      }
      const raw = await dependencies.submitRuntimeTask(
        {
          action: "drama.job",
          idempotency_key: id,
          payload,
        },
        request.signal,
      );
      const task = readLocalRuntimeTask(raw);
      const status =
        task.status === "failed" ? "failed" : task.status === "succeeded" ? "succeeded" : "running";
      const now = dependencies.now();
      const job: BackendJobView = {
        id: runtimeTaskId(task, id),
        step,
        episodes: epNumbers,
        status,
        progress: status === "succeeded" ? 100 : 0,
        credits: numberValue(task.result?.credits),
        error_code: status === "failed" ? 67008 : 0,
        error_message: status === "failed" ? runtimeText(task.result) || "任务失败" : "",
        created_at: now,
        finished_at: status === "failed" || status === "succeeded" ? now : null,
        result: null,
        lane: "user",
        batch_from: 0,
        batch_to: 0,
      };
      await store.put<StoredDramaJob>(DRAMA_COLLECTION.jobs, job.id, {
        drama_id: drama.id,
        view: job,
      });
      if (status === "succeeded")
        await applyDramaOutput(store, drama, step, task.result, job.id, dependencies);
      await saveDrama(
        store,
        { ...drama, status: status === "failed" ? "failed" : drama.status },
        dependencies,
      );
      return localResponse(job);
    }
  }
  if (parts.length === 5 && parts[4] === "cancel" && request.method === "post") {
    const row = await store.get<StoredDramaJob>(DRAMA_COLLECTION.jobs, parts[3] ?? "");
    if (!row || row.drama_id !== drama.id) return fail("任务不存在", 404, 67001);
    await dependencies.submitRuntimeTask(
      {
        action: "drama.cancel",
        idempotency_key: `${row.view.id}:cancel`,
        payload: { drama_id: drama.id, job_id: row.view.id },
      },
      request.signal,
    );
    const next = {
      ...row,
      view: { ...row.view, status: "canceled" as const, finished_at: dependencies.now() },
    };
    await store.put<StoredDramaJob>(DRAMA_COLLECTION.jobs, row.view.id, next);
    return localResponse(next.view);
  }
  return undefined;
};

const routeSegments = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (parts[0] === "dramas" && parts[2] === "episodes" && parts[4] === "segments") {
    const drama = await requireDrama(store, parts[1] ?? "");
    const no = Number(parts[3]);
    if (parts.length === 5 && request.method === "get") {
      const rows = await store.list<StoredDramaSegment>(DRAMA_COLLECTION.segments);
      const taskIds = rows.flatMap((row) =>
        row.value.drama_id === drama.id && row.value.episode_no === no
          ? (row.value.view.takes ?? []).map((take) => String(take.task_id))
          : [],
      );
      const tasks = await reconcileLocalTaskStates(store, taskIds, dependencies.taskRequest);
      const items = await Promise.all(
        rows
          .filter((row) => row.value.drama_id === drama.id && row.value.episode_no === no)
          .map(async (row) => {
            const takes = await Promise.all(
              (row.value.view.takes ?? []).map(async (take) => {
                const task = tasks.get(String(take.task_id));
                if (!task) return take;
                const assetId = task.outputs?.[0]?.asset_id;
                const asset = assetId
                  ? await store.get<BackendAssetDto>("assets", String(assetId))
                  : undefined;
                return {
                  ...take,
                  status: taskStatus(task.status),
                  asset: asset ?? take.asset,
                  error_message: task.error_message ?? take.error_message,
                };
              }),
            );
            return {
              ...row.value.view,
              takes,
              status: takes.some((take) => take.status === "running")
                ? ("running" as const)
                : takes.some((take) => take.status === "failed")
                  ? ("error" as const)
                  : takes.some((take) => take.status === "succeeded")
                    ? ("done" as const)
                    : row.value.view.status,
            };
          }),
      );
      return localResponse({
        items: items.sort((left, right) => left.seq - right.seq),
      });
    }
    if (parts.length === 5 && request.method === "post") {
      const existing = (await store.list<StoredDramaSegment>(DRAMA_COLLECTION.segments))
        .filter((row) => row.value.drama_id === drama.id && row.value.episode_no === no)
        .map((row) => row.value.view);
      const data = recordOf(request.data) ?? {};
      const afterSeq = numberValue(data.after_seq, existing.length - 1);
      const seq = Math.max(-1, afterSeq) + 1;
      const at = dependencies.now();
      const segment: BackendSegmentView = {
        id: dependencies.newId(),
        episode_no: no,
        seq,
        seconds: numberValue(data.seconds, 10),
        prompt: stringField(data, "prompt"),
        takes: [],
        chosen_task_id: "",
        status: "idle",
        revision: 1,
        updated_at: at,
        adaptations: {},
      };
      const toShift = existing.filter((view) => view.seq >= seq);
      await Promise.all(
        toShift.map((view) =>
          store.update<StoredDramaSegment>(DRAMA_COLLECTION.segments, view.id, (current) =>
            current
              ? {
                  ...current,
                  view: {
                    ...current.view,
                    seq: current.view.seq + 1,
                    revision: current.view.revision + 1,
                  },
                }
              : undefined,
          ),
        ),
      );
      await store.put<StoredDramaSegment>(DRAMA_COLLECTION.segments, segment.id, {
        drama_id: drama.id,
        episode_no: no,
        view: segment,
      });
      return localResponse(segment);
    }
    if (parts.length === 6 && parts[5] === "order" && request.method === "put") {
      const ids = arrayField(request.data, "ids").map(String);
      const rows = (await store.list<StoredDramaSegment>(DRAMA_COLLECTION.segments)).filter(
        (row) => row.value.drama_id === drama.id && row.value.episode_no === no,
      );
      if (ids.length !== rows.length || rows.some((row) => !ids.includes(row.value.view.id)))
        fail("排序必须包含这一集的全部片段", 400, 67012);
      const reordered = await Promise.all(
        ids.map((id, seq) =>
          store.update<StoredDramaSegment>(DRAMA_COLLECTION.segments, id, (current) =>
            current
              ? {
                  ...current,
                  view: { ...current.view, seq, revision: current.view.revision + 1 },
                }
              : undefined,
          ),
        ),
      );
      return localResponse({
        items: reordered.filter((row): row is StoredDramaSegment => !!row).map((row) => row.view),
      });
    }
  }
  if (parts[0] !== "drama-segments") return undefined;
  const segmentId = parts[1] ?? "";
  const row = await store.get<StoredDramaSegment>(DRAMA_COLLECTION.segments, segmentId);
  if (!row) return fail("片段不存在，可能已被删除", 404, 67009);
  if (parts.length === 2 && request.method === "patch") {
    const data = recordOf(request.data) ?? {};
    if (numberValue(data.revision) !== row.view.revision) fail("片段已在别处修改", 409, 59002);
    const takes = row.view.takes ?? [];
    const chosen = typeof data.chosen_task_id === "string" ? data.chosen_task_id : "";
    if (chosen && !takes.some((take) => String(take.task_id) === chosen))
      fail("只能采用本片段已成功的结果", 400, 67011);
    const adaptations = { ...(row.view.adaptations ?? {}) };
    const adaptation = recordOf(data.adaptation);
    const format = stringField(adaptation, "format");
    if (format) {
      adaptations[format as keyof typeof adaptations] = {
        prompt: stringField(adaptation, "prompt"),
        source_hash: adaptations[format as keyof typeof adaptations]?.source_hash ?? "",
        edited: true,
        updated_at: dependencies.now(),
      };
    }
    const next: BackendSegmentView = {
      ...row.view,
      prompt: typeof data.prompt === "string" ? data.prompt : row.view.prompt,
      seconds: numberValue(data.seconds, row.view.seconds),
      chosen_task_id: chosen || row.view.chosen_task_id,
      revision: row.view.revision + 1,
      updated_at: dependencies.now(),
      adaptations,
    };
    await store.put<StoredDramaSegment>(DRAMA_COLLECTION.segments, segmentId, {
      ...row,
      view: next,
    });
    return localResponse(next);
  }
  if (parts.length === 2 && request.method === "delete") {
    await store.remove(DRAMA_COLLECTION.segments, segmentId);
    return localResponse(undefined);
  }
  if (parts.length === 3 && parts[2] === "adapt" && request.method === "post") {
    const format = stringField(request.data, "format");
    const raw = await dependencies.submitRuntimeTask(
      {
        action: "drama.adapt",
        idempotency_key: `${segmentId}:adapt:${format}`,
        payload: { segment_id: segmentId, segment: row.view, ...recordOf(request.data) },
      },
      request.signal,
    );
    const task = readLocalRuntimeTask(raw);
    const adaptations = { ...(row.view.adaptations ?? {}) };
    const resultPrompt = stringField(recordOf(task.result?.output), "prompt");
    if (format && resultPrompt) {
      adaptations[format as keyof typeof adaptations] = {
        prompt: resultPrompt,
        source_hash: "",
        edited: false,
        updated_at: dependencies.now(),
      };
    }
    const next: BackendSegmentView = {
      ...row.view,
      revision: row.view.revision + 1,
      updated_at: dependencies.now(),
      adaptations,
    };
    await store.put<StoredDramaSegment>(DRAMA_COLLECTION.segments, segmentId, {
      ...row,
      view: next,
    });
    return localResponse(next);
  }
  if (parts.length === 3 && parts[2] === "generate" && request.method === "post") {
    const drama = await requireDrama(store, row.drama_id);
    const data = recordOf(request.data) ?? {};
    const idempotency =
      typeof request.params?.["Idempotency-Key"] === "string"
        ? String(request.params["Idempotency-Key"])
        : dependencies.newId();
    const raw = await dependencies.submitRuntimeTask(
      {
        action: "drama.generate",
        idempotency_key: idempotency,
        payload: {
          drama_id: drama.id,
          canvas_id: drama.canvas_id,
          segment_id: segmentId,
          body: data,
        },
      },
      request.signal,
    );
    const task = readLocalRuntimeTask(raw);
    const taskView = runtimeTaskView(raw, task, {
      id: dependencies.newId(),
      canvasId: drama.canvas_id,
      nodeId: segmentId,
      kind: "video",
      modelId: stringField(data, "model_id"),
      createdAt: dependencies.now(),
    });
    const take = {
      task_id: String(taskView.id),
      status: taskView.status,
      asset: null,
      error_message: taskView.error_message ?? "",
      created_at: taskView.created_at,
    };
    await store.put<StoredDramaSegment>(DRAMA_COLLECTION.segments, segmentId, {
      ...row,
      view: {
        ...row.view,
        takes: [...(row.view.takes ?? []), take],
        status: taskView.status === "failed" ? "error" : "running",
        revision: row.view.revision + 1,
        updated_at: dependencies.now(),
      },
    });
    return localResponse({ task: taskView });
  }
  return undefined;
};

const routePrompts = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (parts[0] !== "drama-prompts") return undefined;
  if (parts.length === 1 && request.method === "get") {
    const step = queryString(request, "step");
    return localResponse({
      items: (await store.list<StoredDramaPrompt>(DRAMA_COLLECTION.prompts))
        .map((row) => row.value)
        .filter((prompt) => !step || prompt.step === step)
        .sort((left, right) => right.updated_at.localeCompare(left.updated_at)),
    });
  }
  if (parts.length === 1 && request.method === "post") {
    const data = recordOf(request.data) ?? {};
    const step = stringField(data, "step");
    const name = stringField(data, "name").trim();
    const bodies = Object.fromEntries(
      Object.entries(recordOf(data.bodies) ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    if (!step || !name || name.length > 40 || Object.keys(bodies).length === 0)
      fail("提示词正文为空、超长或名称不合法", 400, 67017);
    const duplicate = (await store.list<StoredDramaPrompt>(DRAMA_COLLECTION.prompts)).some(
      (row) => row.value.step === step && row.value.name === name,
    );
    if (duplicate) fail("提示词名称重复", 409, 67017);
    const prompt: StoredDramaPrompt = {
      id: dependencies.newId(),
      step,
      name,
      bodies,
      revision: 1,
      updated_at: dependencies.now(),
    };
    await store.put(DRAMA_COLLECTION.prompts, prompt.id, prompt);
    return localResponse(prompt);
  }
  const id = parts[1] ?? "";
  const current = await store.get<StoredDramaPrompt>(DRAMA_COLLECTION.prompts, id);
  if (!current) return fail("这条提示词不存在，可能已被删除", 404, 67016);
  if (parts.length === 2 && request.method === "put") {
    const data = recordOf(request.data) ?? {};
    if (numberValue(data.revision) !== current.revision) fail("提示词已在别处修改", 409, 59002);
    const name = stringField(data, "name").trim();
    if (!name) fail("提示词名称不能为空", 400, 67017);
    const next: StoredDramaPrompt = {
      ...current,
      step: stringField(data, "step") || current.step,
      name,
      bodies: Object.fromEntries(
        Object.entries(recordOf(data.bodies) ?? {}).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      ),
      revision: current.revision + 1,
      updated_at: dependencies.now(),
    };
    await store.put(DRAMA_COLLECTION.prompts, id, next);
    return localResponse(next);
  }
  if (parts.length === 2 && request.method === "delete") {
    await store.remove(DRAMA_COLLECTION.prompts, id);
    return localResponse(undefined);
  }
  return undefined;
};

const routePlanning = async (
  store: LocalContentStore,
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (parts[0] !== "dramas" || parts[2] !== "planning") return undefined;
  const drama = await requireDrama(store, parts[1] ?? "");
  if (parts[3] === "pause" && request.method === "post") {
    await saveDrama(
      store,
      { ...drama, phase: "paused", pause_code: "user", pause_reason: "用户暂停" },
      dependencies,
    );
    return localResponse(undefined);
  }
  if (parts[3] === "resume" && request.method === "post") {
    await dependencies.submitRuntimeTask(
      {
        action: "drama.planning.resume",
        idempotency_key: `${drama.id}:resume:${drama.revision}`,
        payload: { drama_id: drama.id },
      },
      request.signal,
    );
    await saveDrama(
      store,
      { ...drama, phase: "running", pause_code: "", pause_reason: "" },
      dependencies,
    );
    return localResponse(undefined);
  }
  if (parts[3] === "range" && request.method === "post") {
    const rangeEnd = numberValue(recordOf(request.data)?.range_end);
    await dependencies.submitRuntimeTask(
      {
        action: "drama.planning.range",
        idempotency_key: `${drama.id}:range:${rangeEnd}`,
        payload: { drama_id: drama.id, range_end: rangeEnd },
      },
      request.signal,
    );
    await saveDrama(store, { ...drama, range_end: rangeEnd, phase: "running" }, dependencies);
    return localResponse(undefined);
  }
  if (parts[3] === "estimate" && request.method === "post") {
    const source = await store.get<StoredSource>(DRAMA_COLLECTION.sources, drama.id);
    const count = Math.max(
      1,
      numberValue(recordOf(request.data)?.range_end, drama.target_episodes),
    );
    return localResponse({
      episodes_min: count,
      episodes_max: count,
      episodes_exact: source?.kind_guess === "script",
      credits: count * 3,
      minutes: Math.max(1, Math.ceil(count / 2)),
    });
  }
  if (parts[3] === "retry-builtin" && request.method === "post") {
    await dependencies.submitRuntimeTask(
      {
        action: "drama.planning.retry",
        idempotency_key: `${drama.id}:retry:${stringField(request.data, "step")}`,
        payload: { drama_id: drama.id, step: stringField(request.data, "step") },
      },
      request.signal,
    );
    return localResponse(undefined);
  }
  return undefined;
};

const routeUnits = async (
  store: LocalContentStore,
  request: LocalContentRequest,
  parts: string[],
) => {
  if (
    parts[0] !== "dramas" ||
    parts[2] !== "units" ||
    parts.length !== 3 ||
    request.method !== "get"
  )
    return undefined;
  const drama = await requireDrama(store, parts[1] ?? "");
  const link = await store.get<{ source_token: string }>(DRAMA_COLLECTION.sourceLinks, drama.id);
  const source = link
    ? await store.get<StoredSource>(DRAMA_COLLECTION.sources, link.source_token)
    : undefined;
  if (!source) return localResponse({ items: [] });
  const from = queryNumber(request, "from", 1);
  const to = queryNumber(request, "to", source.units.length);
  return localResponse({
    items: source.units
      .filter((unit) => unit.no >= from && unit.no <= to)
      .map(({ no, title, chars }) => ({ no, title, chars })),
  });
};

/**
 * 处理短剧原文、项目、集、片段、提示词、规划与生成任务。
 * @returns 已处理时返回原始 DTO，未认领路径返回 undefined
 */
export const handleDramaRequest = async (
  dependencies: CreativeRouteDependencies,
  request: LocalContentRequest,
) => {
  const store = dependencies.getStore();
  const parts = pathParts(request.url);
  return (
    (await routeSources(store, dependencies, request, parts)) ??
    (await routeDramaCollection(store, dependencies, request, parts)) ??
    (await routeEpisodes(store, dependencies, request, parts)) ??
    (await routeJobEstimate(dependencies, request, parts)) ??
    (await routeJobs(store, dependencies, request, parts)) ??
    (await routeSegments(store, dependencies, request, parts)) ??
    (await routePrompts(store, dependencies, request, parts)) ??
    (await routePlanning(store, dependencies, request, parts)) ??
    (await routeUnits(store, request, parts))
  );
};
