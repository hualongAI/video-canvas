import type {
  Capabilities,
  GenerationOp,
  ParamConditionValue,
  ParamField,
  ParamOption,
  PromptFormat,
  RefKind,
  RefSpec,
} from "@/api/model/type";
import type { CanvasNodeData, NodeKind } from "@/types";
import { findPreset, type PresetKind } from "@/constants/presets";
import { expandPrompt, promptPresets, promptRefIds } from "@/utils/canvas/prompt-tokens";

/** 参数 + 参数名，按 capabilities.params 的键顺序排列（也就是参数面板的显示顺序） */
export type ParamEntry = ParamField & { name: string };

export const paramEntries = (caps: Capabilities | undefined): ParamEntry[] =>
  Object.entries(caps?.params ?? {}).map(([name, field]) => ({ ...field, name }));

/** 开放给用户、会出现在画布参数面板里的参数 */
export const openParams = (caps: Capabilities | undefined): ParamEntry[] =>
  paramEntries(caps).filter((field) => field.open);

/** 参考素材在任务输入里的键，以及它对应的素材种类 */
export const REF_KEYS: Array<{
  key: "images" | "videos" | "audios";
  kind: RefKind;
  label: string;
}> = [
  { key: "images", kind: "image", label: "参考图片" },
  { key: "videos", kind: "video", label: "参考视频" },
  { key: "audios", kind: "audio", label: "参考音频" },
];

export type RefKey = (typeof REF_KEYS)[number]["key"];

/** 生成方式的中文名 */
export const OP_LABEL: Record<GenerationOp, string> = {
  t2v: "文生视频",
  i2v: "图生视频",
  omni: "全能参考",
  flf: "首尾帧",
  edit: "视频编辑",
  extend: "视频延展",
  upscale: "视频超分",
  t2i: "文生图",
  i2i: "图生图",
};

/** 视频提示词格式的可选项与中文名 */
export const PROMPT_FORMATS: ReadonlyArray<{ value: PromptFormat; label: string }> = [
  { value: "", label: "通用" },
  { value: "seedance", label: "Seedance" },
  { value: "h3", label: "MiniMax H3" },
];

/** 提示词格式的中文名；缺省（旧数据）= 通用 */
export function promptFormatLabel(format: PromptFormat | undefined): string {
  return PROMPT_FORMATS.find((item) => item.value === (format ?? ""))?.label ?? "通用";
}

/** 设置提示词格式；选通用时不写这个键，保持 capabilities 干净 */
export function withPromptFormat(caps: Capabilities, format: PromptFormat): Capabilities {
  const { prompt_format: _old, ...rest } = caps;
  return format ? { ...rest, prompt_format: format } : rest;
}

/**
 * 各生成方式能引用的素材种类：文生不引用，图生只引用图片，首尾帧恰好两张图片，全能参考不限类型，
 * 视频编辑 / 延展 / 超分使用源视频（固定 1 个，不受 refs.video 开关控制）
 */
const REF_KINDS_OF_OP: Record<GenerationOp, RefKind[]> = {
  t2v: [],
  t2i: [],
  i2v: ["image"],
  i2i: ["image"],
  omni: ["image", "video", "audio"],
  flf: ["image"],
  edit: ["video"],
  extend: ["video"],
  upscale: ["video"],
};

/** 视频编辑 / 延展 / 超分以一段源视频为固有输入，不受 refs.video（参考视频）开关控制 */
export function isSourceVideoOp(op: GenerationOp | undefined): op is "edit" | "extend" | "upscale" {
  return op === "edit" || op === "extend" || op === "upscale";
}

/** 模型是否支持任意一种以源视频为输入的方式 */
export function hasSourceVideoOp(caps: Capabilities | undefined): boolean {
  return (caps?.ops ?? []).some(isSourceVideoOp);
}

/**
 * 某种素材在当前方式下是否按源视频处理：当前方式本身是编辑 / 延展 / 超分，
 * 或模型有源视频方式且 refs.video 关闭（此时视频入口只能由源视频提供）。
 * ComposerRefs、use-task-node、video-param-panel 共用这一条判定。
 */
export function isSourceVideoInput(
  caps: Capabilities | undefined,
  kind: RefKind,
  op: GenerationOp | undefined,
): boolean {
  return (
    kind === "video" && (isSourceVideoOp(op) || (!caps?.refs?.video?.on && hasSourceVideoOp(caps)))
  );
}

/** 素材在当前上下文里的中文名：源视频或参考图片 / 参考视频 / 参考音频 */
export function refLabelForOp(
  caps: Capabilities | undefined,
  kind: RefKind,
  op: GenerationOp | undefined,
): string {
  if (isSourceVideoInput(caps, kind, op)) return "源视频";
  return REF_KEYS.find((ref) => ref.kind === kind)?.label ?? "参考素材";
}

/**
 * 模型是否自动切换生成方式：同时支持文生图和图生图时，不让用户选，由有没有引用图片决定。
 * 视频的图生、全能参考靠用户判断，不在此列。
 */
export function isAutoOp(caps: Capabilities | undefined): boolean {
  const ops = caps?.ops ?? [];
  return ops.includes("t2i") && ops.includes("i2i");
}

/**
 * 当前生成方式。自动切换的模型：有图片引用（hasImageRef）就是图生图，没有就是文生图，不看节点里存的 op；
 * 其它模型：节点里选过且仍在模型支持的列表里就用它，否则取第一种；文本、音频模型没有生成方式。
 */
export function currentOp(
  caps: Capabilities | undefined,
  params: Record<string, unknown>,
  hasImageRef = false,
): GenerationOp | undefined {
  if (isAutoOp(caps)) return hasImageRef ? "i2i" : "t2i";
  const ops = caps?.ops ?? [];
  const picked = params.op;
  return ops.find((op) => op === picked) ?? ops[0];
}

/**
 * 摆素材口、判断能不能连图片时用的生成方式：自动切换的模型始终按图生图算，
 * 否则文生图状态下既看不到参考图入口，也没法拉第一根图片线进来。
 */
export function refPanelOp(
  caps: Capabilities | undefined,
  op: GenerationOp | undefined,
): GenerationOp | undefined {
  return isAutoOp(caps) ? "i2i" : op;
}

/**
 * 当前生成方式下，节点能接收的素材种类：普通方式按 refs 开关过滤，
 * 视频编辑 / 延展 / 超分的源视频是固有输入，不受 refs.video 开关控制。
 * 没有生成方式的模型（音频）只能引用图片：后端不允许文本模型开图片参考，所以文本模型这里恒为空。
 */
export function refKindsOf(
  caps: Capabilities | undefined,
  op: GenerationOp | undefined,
): RefKind[] {
  if (isSourceVideoOp(op)) return ["video"];
  if (!caps) return [];
  if (!op) return caps.refs?.image?.on ? ["image"] : [];
  return REF_KINDS_OF_OP[op].filter((kind) => caps.refs?.[kind]?.on);
}

/**
 * 上游节点种类能提供哪些东西：文本节点给文字，图片 / 视频 / 音频节点给对应种类的素材，
 * 角色卡同时给图片（形象）和音频（声音）；导演台什么都不提供，分镜表也不直接当参考（按行生成时另拼提示词）。
 */
export const PORTS_OF_KIND: Record<NodeKind, ReadonlyArray<"text" | RefKind>> = {
  script: ["text"],
  image: ["image"],
  video: ["video"],
  audio: ["audio"],
  director: [],
  character: ["image", "audio"],
  storyboard: [],
};

/** 节点上的一个输入口：提示词口 + 每种可接收的素材一个口 */
export type InputPort = { id: "prompt" | RefKey; label: string; port: "text" | RefKind };

export function inputPorts(caps: Capabilities | undefined, op: GenerationOp | undefined) {
  const ports: InputPort[] = [{ id: "prompt", label: "提示词", port: "text" }];
  const kinds = refKindsOf(caps, op);
  for (const ref of REF_KEYS) {
    if (kinds.includes(ref.kind)) ports.push({ id: ref.key, label: ref.label, port: ref.kind });
  }
  return ports;
}

/**
 * 角色卡节点此刻的引用内容（来自节点自带的数据，见 characterRefsOfNode）：素材 id 是前端的字符串 id。
 * 提交任务时据此展开成参考图和参考音频。
 */
export type CharacterRefs = {
  /** 角色卡节点 id */
  id: string;
  /** 角色名，用于提示 */
  name: string;
  /** 主图素材 ID */
  avatarAssetId: string;
  /** 补充图素材 ID，按保存顺序 */
  extraAssetIds: string[];
  /** 声音素材 ID；没有声音为 null */
  voiceAssetId: string | null;
  /** 主图正在生成：没有图可带，但也不是「本来就没有主图」的旁白 */
  avatarPending?: boolean;
  /** 声音正在生成或尚未回填，视频不能沿用旧音色 */
  voicePending?: boolean;
};

/** 一根展开出来的虚拟连线是角色卡的哪一部分 */
export type CharacterPart = {
  /** 角色卡节点 id */
  id: string;
  /** avatar 主图；extra 补充图；voice 声音 */
  part: "avatar" | "extra" | "voice";
  /** 同一部分里的序号（补充图第几张），从 0 起 */
  index: number;
};

/** 连到本节点的一根上游连线，以及上游节点此刻能提供的东西 */
export type IncomingLink = {
  edgeId: string;
  sourceId: string;
  sourceKind: NodeKind;
  sourceLabel: string;
  /** 连线落在哪个输入口；null 表示落在节点上没指定口 */
  targetHandle: string | null;
  /** 上游素材 id（图片 / 视频 / 音频节点） */
  assetId?: string;
  /** 上游文本（文本节点的正文，没生成过就取它写的提示词） */
  text?: string;
  /**
   * 角色卡节点此刻的内容（sourceKind 为 character 时有，来自节点自带的数据）：
   * null 表示没有可带入的形象（空节点、或正在生成），不参与提交，但不算失效
   */
  character?: CharacterRefs | null;
  /** 只在 resolveBindings 展开出来的虚拟连线上有：它是角色卡的哪一部分 */
  fromCharacter?: CharacterPart;
};

/** 每个输入口由哪些上游连线提供：提示词口取第一根，素材口可以接多根 */
export type Bindings = {
  prompt?: IncomingLink;
  images: IncomingLink[];
  videos: IncomingLink[];
  audios: IncomingLink[];
  /** 超出参考上限被省略的角色补充图（虚拟连线） */
  dropped: IncomingLink[];
  /** 目标不收参考音频，被丢弃的角色卡声音（虚拟连线） */
  ignored: IncomingLink[];
  /** 摆给用户看的非阻断提示：声音未生效、第 N 张起未带入…… */
  notices: string[];
};

export const emptyBindings = (): Bindings => ({
  images: [],
  videos: [],
  audios: [],
  dropped: [],
  ignored: [],
  notices: [],
});

/** 角色卡展开成的虚拟连线：沿用原连线的 id（断线、定位都认它），带上素材 id 和来源部分 */
function characterLinks(link: IncomingLink, refs: CharacterRefs) {
  const virtual = (assetId: string, part: CharacterPart["part"], index: number): IncomingLink => ({
    ...link,
    character: undefined,
    assetId,
    fromCharacter: { id: refs.id, part, index },
  });
  return {
    images: [
      virtual(refs.avatarAssetId, "avatar", 0),
      ...refs.extraAssetIds.map((assetId, index) => virtual(assetId, "extra", index)),
    ],
    voice: refs.voiceAssetId ? virtual(refs.voiceAssetId, "voice", 0) : null,
  };
}

/**
 * 决定每个输入口由哪些上游连线提供：
 * 先认落在具名输入口且类型对得上的线，剩下的线按种类落到第一个同类型输入口。
 * 当前生成方式不接收的素材（含关闭的类型）不绑定，连线保留但不参与提交。
 * 角色卡连线展开成虚拟连线：主图在前、补充图随后进 images，声音进 audios；
 * 视频先保留每个角色的主图和声音，再按剩余容量补充视角；必要素材不足由 buildTaskInput 报错。
 * 图片生成保持原来的参考规则，不使用角色声音。手动素材也计入补充图的容量预算。
 */
export function resolveBindings(
  caps: Capabilities | undefined,
  op: GenerationOp | undefined,
  links: IncomingLink[],
  params: Record<string, unknown> = {},
): Bindings {
  const ports = inputPorts(caps, op);
  const out = emptyBindings();
  const put = (port: InputPort, link: IncomingLink) => {
    if (port.id === "prompt") out.prompt ??= link;
    else out[port.id].push(link);
  };
  const rest: IncomingLink[] = [];
  for (const link of links) {
    if (link.sourceKind === "character") continue;
    const port = ports.find(
      (item) => item.id === link.targetHandle && PORTS_OF_KIND[link.sourceKind].includes(item.port),
    );
    if (port) put(port, link);
    else rest.push(link);
  }
  for (const link of rest) {
    const port = ports.find((item) => PORTS_OF_KIND[link.sourceKind].includes(item.port));
    if (port) put(port, link);
  }

  const imagePort = ports.some((item) => item.id === "images");
  const audioPort = ports.some((item) => item.id === "audios");
  if (!imagePort && !audioPort) return out;
  const virtualImages: IncomingLink[] = [];
  const virtualVoices: IncomingLink[] = [];
  for (const link of links) {
    if (link.sourceKind !== "character" || !link.character) continue;
    const parts = characterLinks(link, link.character);
    if (imagePort) virtualImages.push(...parts.images);
    // 声音只给视频生成用，图片生成方式不参考角色卡的音频，也不提示
    if (parts.voice && op !== "t2i" && op !== "i2i") virtualVoices.push(parts.voice);
  }

  /** 视频的主图先于补充图，防止前一个角色的补充图挤掉后一个角色。 */
  const video = op === "t2v" || op === "i2v" || op === "omni";
  if (video)
    virtualImages.sort(
      (a, b) =>
        Number(a.fromCharacter?.part === "extra") - Number(b.fromCharacter?.part === "extra"),
    );
  if (imagePort && caps) {
    const max = caps.refs?.image?.max ?? 0;
    const used = new Set([
      ...out.images.map((link) => toAssetNumber(link.assetId)).filter((id) => id !== null),
      ...manualRefs(params, "images"),
    ]);
    for (const link of virtualImages) {
      const id = toAssetNumber(link.assetId);
      if (id === null) continue;
      if ((video && link.fromCharacter?.part === "avatar") || used.has(id) || used.size < max) {
        out.images.push(link);
        used.add(id);
      } else out.dropped.push(link);
    }
    if (out.dropped.length) out.notices.push(`参考图最多 ${max} 张，多余补充图未带入`);
  }
  if (audioPort) out.audios.push(...virtualVoices);
  else if (virtualVoices.length && imagePort) {
    out.ignored.push(...virtualVoices);
    out.notices.push("当前模型不支持参考音频，角色卡声音未生效");
  }
  return out;
}

/**
 * 能当「图片引用」的上游连线：图片节点本身，以及有主图的角色卡（取主图一张，够判断「有没有图片引用」）。
 * 生成方式自动切换的模型据此决定是图生图还是文生图，要在 resolveBindings 之前算。
 */
export function imageLinksOf(links: IncomingLink[]): IncomingLink[] {
  return links.flatMap((link) => {
    if (link.sourceKind === "image") return [link];
    if (link.sourceKind === "character" && link.character) {
      return [characterLinks(link, link.character).images[0]];
    }
    return [];
  });
}

/**
 * 节点只有一个输入口（设计稿：左侧一个 ⊕），连线不再挂在具名口上：
 * 旧画布里挂在「提示词 / 图片…」口上的线一律改回默认口（null），用途由 resolveBindings 按上游种类决定。
 * 返回 edgeId -> null，没有要改的就是空对象。
 */
export function legacyHandleFixes(links: IncomingLink[]): Record<string, null> {
  const fixes: Record<string, null> = {};
  for (const link of links) if (link.targetHandle !== null) fixes[link.edgeId] = null;
  return fixes;
}

/**
 * 按当前模型和生成方式，本节点收不收这种上游：文字总是进提示词，
 * 素材要当前方式收这种素材（比如「文生视频」不收图片）。模型清单还没到时不拦，只看种类规则。
 */
export function acceptsSourceKind(
  caps: Capabilities | undefined,
  op: GenerationOp | undefined,
  sourceKind: NodeKind,
): boolean {
  if (!caps) return true;
  const ports = PORTS_OF_KIND[sourceKind];
  const kinds = refKindsOf(caps, refPanelOp(caps, op));
  return ports.includes("text") || ports.some((port) => port !== "text" && kinds.includes(port));
}

/**
 * 生成方式在选项里要不要灰掉，灰掉时返回悬浮提示：
 * 没有参考素材（连线的图片 / 视频 / 音频，或手动添加的）时，要引用素材的方式没法用；
 * 有参考素材时，不引用素材的文生方式用不上。可选返回 undefined。
 */
export function opDisabledHint(
  caps: Capabilities | undefined,
  op: GenerationOp,
  hasRefs: boolean,
): string | undefined {
  if (!caps) return undefined;
  const kinds = REF_KINDS_OF_OP[op];
  if (kinds.length === 0) return hasRefs ? `已有参考素材，${OP_LABEL[op]}不可用` : undefined;
  if (hasRefs) return undefined;
  const labels = kinds
    .filter((kind) => (isSourceVideoOp(op) ? kind === "video" : caps.refs?.[kind]?.on))
    .map((kind) => REF_KEYS.find((ref) => ref.kind === kind)?.label.replace("参考", ""));
  return labels.length > 0 ? `需要连接${labels.join("/")}节点` : undefined;
}

/**
 * 当前生成方式收不下这种上游时，换成哪种方式就收得下：优先全能参考，
 * 其次任何收这种素材的方式。已经收得下、清单没到、哪种方式都收不下，都返回 undefined（不切）。
 * 「文生视频」节点拉出图片线、音频线时靠它自动变成全能参考。
 */
export function opToAcceptSource(
  caps: Capabilities | undefined,
  op: GenerationOp | undefined,
  sourceKind: NodeKind,
): GenerationOp | undefined {
  if (!caps || acceptsSourceKind(caps, op, sourceKind)) return undefined;
  const ops = caps.ops ?? [];
  const accepting = ops.filter((item) => acceptsSourceKind(caps, item, sourceKind));
  // 角色卡同时给图片和音频：优先选两样都收的方式，其次才是只收一样的
  const ports = PORTS_OF_KIND[sourceKind];
  const covering = accepting.filter((item) => {
    const kinds = refKindsOf(caps, refPanelOp(caps, item));
    return ports.every((port) => port !== "text" && kinds.includes(port));
  });
  const pick = (list: GenerationOp[]) => (list.includes("omni") ? "omni" : list[0]);
  return pick(covering) ?? pick(accepting);
}

/** 手动添加的参考素材对应的上游节点种类：图片 / 视频 / 音频节点各给同一种素材 */
const NODE_OF_REF: Record<RefKind, NodeKind> = { image: "image", video: "video", audio: "audio" };

/**
 * 手动添加一个素材时要不要顺手切生成方式：当前方式收不下这种素材、模型又有收它的方式时，返回该方式
 * （文生视频下传了图片就切到全能参考或图生视频，和连线、首页输入卡片同一套规则）。
 * 已经收得下、自动切换方式的图片模型（有没有参考图决定方式）、哪种方式都收不下，都返回 undefined
 */
export function opForNewManualRef(
  caps: Capabilities | undefined,
  op: GenerationOp | undefined,
  kind: RefKind,
): GenerationOp | undefined {
  if (!caps || isAutoOp(caps)) return undefined;
  if (refKindsOf(caps, refPanelOp(caps, op)).includes(kind)) return undefined;
  return opToAcceptSource(caps, op, NODE_OF_REF[kind]);
}

/** 文件属于哪种参考素材：按 MIME 前缀判断，不是图片 / 视频 / 音频返回 null */
export function refKindOfFile(file: { type: string }): RefKind | null {
  return REF_KEYS.find((ref) => file.type.startsWith(`${ref.kind}/`))?.kind ?? null;
}

/**
 * 模型能接收哪些种类的参考素材：普通素材需要在 refs 里开着且至少有一种生成方式收它；
 * 视频编辑 / 延展 / 超分的源视频固定可用，不依赖 refs.video。
 * 当前生成方式暂时不收的（比如「文生视频」不收图片）也算——加进来时会像画布连线一样自动切到收它的方式。
 * 画布的素材口、首页输入卡片的上传入口共用它。
 */
export function acceptableRefKinds(caps: Capabilities | undefined): RefKind[] {
  if (!caps) return [];
  const ops = caps.ops ?? [];
  return REF_KEYS.map((ref) => ref.kind).filter((kind) => {
    if (kind === "video" && hasSourceVideoOp(caps)) return true;
    return (
      !!caps.refs?.[kind]?.on &&
      ops.some((op) => refKindsOf(caps, refPanelOp(caps, op)).includes(kind))
    );
  });
}

/**
 * 某种素材在当前生成方式下的有效配置：编辑 / 延展 / 超分的源视频固定开启且最多 1 个，
 * 即使 refs.video（参考视频）关闭也允许作为源视频上传。
 * @param caps 模型能力
 * @param kind 素材种类
 * @param op 当前生成方式
 * @returns 有效配置；模型能力未加载时为 undefined
 */
export function refSpecForOp(
  caps: Capabilities | undefined,
  kind: RefKind,
  op?: GenerationOp,
): RefSpec | undefined {
  if (!caps) return undefined;
  if (isSourceVideoInput(caps, kind, op)) {
    return {
      on: true,
      max: 1,
      max_mb: caps.refs?.video?.max_mb ?? 0,
    };
  }
  return caps.refs?.[kind];
}

/** 某种素材最多几个；模型不收这种素材为 0，编辑 / 延展 / 超分的源视频固定为 1 */
export const refMax = (
  caps: Capabilities | undefined,
  kind: RefKind,
  op?: GenerationOp,
): number => {
  const spec = refSpecForOp(caps, kind, op);
  return spec?.on ? spec.max : 0;
};

/**
 * 上传一个参考素材前的校验：模型收不收这种素材、这种素材是不是已经满了、单个文件会不会太大。
 * 画布的参考素材卡和首页输入卡片共用，文案一致。
 * @param spec 这种素材在模型能力里的配置（caps.refs[kind]）；模型清单还没到为 undefined
 * @param kind 素材种类
 * @param file 要上传的文件（只看大小）
 * @param used 这种素材已经用了几个（连线的、手动添加的、已经放进输入卡片的都算）
 * @returns 不能上传的原因；可以上传为 null
 */
export function refUploadError(
  spec: RefSpec | undefined,
  kind: RefKind,
  file: { size: number },
  used: number,
  label = REF_KEYS.find((ref) => ref.kind === kind)?.label ?? "参考素材",
): string | null {
  const max = spec?.on ? spec.max : 0;
  if (max <= 0) return `当前模型不支持${label}`;
  if (used >= max) return `${label}最多 ${max} 个`;
  const maxMb = spec?.max_mb ?? 0;
  if (maxMb > 0 && file.size > maxMb * 1024 * 1024) return `单个${label}不能超过 ${maxMb} MB`;
  return null;
}

/** 提示词兼容：旧节点只有 data.prompt，新节点提示词放 params.prompt */
export function readParams(
  data: Pick<CanvasNodeData, "params" | "prompt">,
): Record<string, unknown> {
  const params = { ...data.params };
  if (params.prompt === undefined && data.prompt !== undefined) params.prompt = data.prompt;
  return params;
}

const isEmptyValue = (value: unknown) =>
  value === undefined || value === null || (typeof value === "string" && value.trim() === "");

/** 参数值：用户填的，没填就取默认值 */
export function effectiveValue(field: ParamField, params: Record<string, unknown>, name: string) {
  const value = params[name];
  return value === undefined ? field.default : value;
}

/** 条件参数取当前值；没有显式值时用能力里的默认值。 */
export function paramConditionValue(
  caps: Capabilities,
  params: Record<string, unknown>,
  name: string,
  op?: GenerationOp,
) {
  if (name === "op") return op ?? params.op;
  const field = caps.params?.[name];
  if (!field) return params[name];
  const raw = paramRawValue(field, params, name);
  if (raw === undefined) return undefined;
  const checked = checkParam(field, raw);
  return "error" in checked ? undefined : checked.value;
}

/** 条件值是标量表示相等，是数组表示 one-of；与后端 valuesEqual 一致，数字按数值比较。 */
export function paramConditionMatches(expected: ParamConditionValue, actual: unknown): boolean {
  const values = Array.isArray(expected) ? expected : [expected];
  return values.some((value) => conditionValuesEqual(value, actual));
}

function conditionValuesEqual(a: unknown, b: unknown): boolean {
  return a === b;
}

/**
 * 一个参数在条件求值里的候选值：开放参数取用户填的值（空白回退默认值），
 * 非开放参数忽略用户值、始终取默认值；布尔未填按 false，与后端 rawParamValue 一致。
 */
function paramRawValue(field: ParamField, params: Record<string, unknown>, name: string): unknown {
  let raw = field.open ? params[name] : undefined;
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    raw = field.default;
  }
  if (raw === undefined || raw === null) return field.type === "boolean" ? false : undefined;
  return raw;
}

/** 规范化后的条件取值表（含 op 与全部参数的候选值），与后端 normalizedParamConditionValues 同口径。 */
export function paramConditionValues(
  caps: Capabilities,
  params: Record<string, unknown>,
  op?: GenerationOp,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  if (op !== undefined) values.op = op;
  for (const field of paramEntries(caps)) {
    const raw = paramRawValue(field, params, field.name);
    if (raw === undefined) continue;
    const checked = checkParam(field, raw);
    if (!("error" in checked)) values[field.name] = checked.value;
  }
  return values;
}

/** 参数只在全部声明条件命中时显示和提交；未声明时始终有效。 */
export function paramVisible(
  caps: Capabilities,
  field: ParamEntry,
  params: Record<string, unknown>,
  op?: GenerationOp,
): boolean {
  return Object.entries(field.visible_when ?? {}).every(([name, expected]) =>
    paramConditionMatches(expected, paramConditionValue(caps, params, name, op)),
  );
}

/** 在 enum 的可选值里找 value（数字与字符串写法互认），找不到返回 undefined */
export const matchOption = (field: ParamField, value: unknown): ParamOption | undefined =>
  field.options?.find((option) => String(option) === String(value));

/** 把 assetId（前端存字符串）转成后端要的数字；转不成就返回 null */
export function toAssetNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/** 有没有图片引用：上游连着已经出图的图片节点，或手动添加过参考图；还没出图的上游不算 */
export function hasImageRefs(
  params: Record<string, unknown>,
  bindings: Pick<Bindings, "images">,
): boolean {
  return (
    bindings.images.some((link) => toAssetNumber(link.assetId) !== null) ||
    manualRefs(params, "images").length > 0
  );
}

/** 手动添加的参考素材 id（节点 params.images / videos / audios 里存的数组），转成去重的数字 */
export function manualRefs(params: Record<string, unknown>, key: RefKey): number[] {
  const raw = params[key];
  if (!Array.isArray(raw)) return [];
  const ids = raw.map(toAssetNumber).filter((id): id is number => id !== null);
  return [...new Set(ids)];
}

/**
 * 手动添加的素材里，当前生成方式一个都没收进去的那种（比如切到「文生视频」后，之前传的参考图就用不上了）。
 * 返回它的键给调用方拦住提交，素材仍留在引用条里；都在用、或已经因为数量超限报过错的，返回 undefined
 */
export function droppedManualRef(
  built: BuiltInput,
  params: Record<string, unknown>,
): RefKey | undefined {
  return REF_KEYS.find(
    (ref) =>
      manualRefs(params, ref.key).length > 0 &&
      !Array.isArray(built.input[ref.key]) &&
      !built.errors[ref.key],
  )?.key;
}

export type BuiltInput = {
  /** 可以直接放进 POST /generation-tasks 的 input */
  input: Record<string, unknown>;
  /** 输入名（prompt / op / images … / 参数名）-> 该标红的原因；空表示可以提交 */
  errors: Record<string, string>;
};

/** 某个参数值在字段定义下是否成立；成立返回规范化后的值，否则返回错误文案 */
function checkParam(field: ParamField, value: unknown): { value: unknown } | { error: string } {
  switch (field.type) {
    case "enum": {
      const option = matchOption(field, value);
      return option === undefined ? { error: `请重新选择${field.label}` } : { value: option };
    }
    case "number": {
      const n = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(n) || !Number.isInteger(n)) return { error: `${field.label}需要是整数` };
      if (field.min !== undefined && n < field.min)
        return { error: `${field.label}不能小于 ${field.min}` };
      if (field.max !== undefined && n > field.max)
        return { error: `${field.label}不能大于 ${field.max}` };
      if (field.options?.length && !field.options.some((option) => Number(option) === n))
        return {
          error: `${field.label}必须是 ${field.options.map(String).join(" / ")} 之一`,
        };
      if (field.multiple_of && n % field.multiple_of !== 0)
        return { error: `${field.label}必须是 ${field.multiple_of} 的倍数` };
      return { value: n };
    }
    case "string":
      return typeof value === "string" ? { value } : { error: `${field.label}必须是文本` };
    case "image": {
      const assetID = toAssetNumber(value);
      return assetID === null ? { error: `请选择有效的${field.label}` } : { value: assetID };
    }
    case "boolean":
      if (value === true || value === "true") return { value: true };
      if (value === false || value === "false") return { value: false };
      return { error: `${field.label}需要是 true 或 false` };
    default:
      return { value: value === true || value === "true" };
  }
}

/** 提交时素材引用写成「图片1」这种编号，序号按 input 里同类素材的顺序 */
const REF_WORD: Record<RefKind, string> = { image: "图片", video: "视频", audio: "音频" };

/** 成对的引号圈住的是台词、字幕：这些字会被念出来或显示出来，里面只能是人话 */
const SPEECH_QUOTE = /“[^”\n]*”|「[^」\n]*」|"[^"\n]*"/g;

/** 按引号切段执行：引号本身留在片段里，回调能知道自己处理的是不是台词 */
function expandQuoted(prompt: string, run: (segment: string, speech: boolean) => string): string {
  let out = "";
  let last = 0;
  for (const m of prompt.matchAll(SPEECH_QUOTE)) {
    const start = m.index ?? 0;
    out += run(prompt.slice(last, start), false);
    out += run(m[0], true);
    last = start + m[0].length;
  }
  return last === 0 ? run(prompt, false) : out + run(prompt.slice(last), false);
}

/**
 * 角色引用的写法（角色节点 id → 文字）；没有的退回角色名。
 * body 用在画面描述里（如「林夏（图片2中的人物）」），spoken 用在台词、字幕里：
 * 图片生成为空（只写名字，台词和字幕容易被画进图里），视频同 body。
 */
type RefNames = { body: Map<string, string>; spoken: Map<string, string> };

/**
 * 单个素材引用的展开规则。numbering 为真时写成「图片1」这种编号，为假（台词）时退回素材名：
 * 视频模型会把台词照念出来，「图片2」就成了一句台词。角色按 names 里画面 / 台词各自的写法。
 */
function refResolver(
  links: IncomingLink[],
  input: Record<string, unknown>,
  names: RefNames,
  numbering: boolean,
): (id: string, label: string) => string {
  return (id, label) => {
    const link = links.find((item) => item.sourceId === id);
    if (!link) return label;
    if (link.sourceKind === "character")
      return (numbering ? names.body : names.spoken).get(id) || link.character?.name || label;
    const ports = PORTS_OF_KIND[link.sourceKind];
    if (ports.length !== 1) return label;
    const port = ports[0];
    if (port === "text")
      return expandRefs(
        link.text?.trim() || label,
        links.filter((item) => item.sourceKind !== "script"),
        input,
        names,
        !numbering,
      );
    if (!numbering) return label;
    const ref = REF_KEYS.find((item) => item.kind === port);
    const list = ref ? input[ref.key] : undefined;
    const asset = toAssetNumber(link.assetId);
    const index = Array.isArray(list) && asset !== null ? list.indexOf(asset) : -1;
    return index >= 0 ? `${REF_WORD[port]}${index + 1}` : label;
  };
}

/**
 * 把提示词里 @ 进来的素材和节点预设换成模型看得懂的文字：文本上游换成它的正文，
 * 素材换成在 input 里的编号（连线已断、素材没提交的，退回成素材名）；
 * 视频角色卡换成人物名与主图编号；预设换成预设提示词（设计稿 6.13），已下架的退回成名称。
 * 台词与字幕（引号内，speechOnly 为真时整段）不给编号：视频模型会照着念，「图片2」就成了台词。
 */
function expandRefs(
  prompt: string,
  links: IncomingLink[],
  input: Record<string, unknown>,
  names: RefNames,
  speechOnly = false,
): string {
  const preset = (kind: PresetKind, id: string) => findPreset(kind, id)?.prompt;
  if (speechOnly) return expandPrompt(prompt, refResolver(links, input, names, false), preset);
  return expandQuoted(prompt, (segment, speech) =>
    expandPrompt(segment, refResolver(links, input, names, !speech), preset),
  );
}

/**
 * 合成提交给模型的提示词（与后端 canvasgraph.ComposePrompt 一致，两边共用 fixture）：
 * 手填的提示词先展开 @ 的素材；没被 @ 的上游文本按连线顺序追加在后面，段与段之间空一行；
 * 手填为空就只剩上游文本。没有文字的文本上游不收，同一个文本节点连了几根线也只算一次。
 * @param typed 手填的提示词（含 @ 引用）
 * @param links 接进来的全部上游
 * @param promptLink 提示词口绑定的那根连线：links 里没有它时（只传了绑定）也算上
 * @param input 已经收齐的参考素材，用来给素材引用编号
 */
function composePrompt(
  typed: string,
  links: IncomingLink[],
  promptLink: IncomingLink | undefined,
  input: Record<string, unknown>,
  names: RefNames,
) {
  const texts = new Map<string, string>();
  const upstream = links.filter((item) => item.sourceKind === "script");
  if (
    promptLink?.sourceKind === "script" &&
    !upstream.some((item) => item.edgeId === promptLink.edgeId)
  )
    upstream.unshift(promptLink);
  for (const item of upstream) {
    const text = item.text?.trim();
    if (text && !texts.has(item.sourceId)) texts.set(item.sourceId, text);
  }
  const cited = new Set(promptRefIds(typed));
  const parts = [expandRefs(typed, [...links, ...upstream], input, names).trim()];
  for (const [id, text] of texts)
    if (!cited.has(id))
      // 文本上游整段都是台词 / 字幕 / 屏幕文字，引用只还原名字，不给画面编号
      parts.push(
        expandRefs(
          text,
          links.filter((item) => item.sourceKind !== "script"),
          input,
          names,
          true,
        ),
      );
  return parts.filter(Boolean).join("\n\n");
}

/**
 * 按最终素材数组编译人物与声音的对应关系；名字只用于展示，身份以角色节点为准。
 * 只有声音、没有主图的角色（旁白、画外音）不受参考图约束：只带音色，按画外音写进【人物音色对应】。
 * 图片生成（withVoice 为假）只编人物与参考图的对应：角色主图照样进参考图，正文里的人物也要写成图片编号，
 * 台词、字幕（引号里、文本上游）里只写名字；不带音色，也不做声音相关的校验。
 */
function characterPrompt(
  links: IncomingLink[],
  input: Record<string, unknown>,
  errors: Record<string, string>,
  withVoice = true,
) {
  const names = new Map<string, string>();
  const visuals: string[] = [];
  const voices: string[] = [];
  const seen = new Set<string>();
  const indexOf = (key: RefKey, id: string | null) => {
    const list = input[key];
    return Array.isArray(list) ? list.indexOf(toAssetNumber(id)) : -1;
  };
  for (const link of links) {
    const role = link.character;
    if (!role || seen.has(role.id)) continue;
    seen.add(role.id);
    if (withVoice && role.voicePending)
      errors.audios ??= `角色「${role.name}」的声音尚未就绪，请等待声音生成完成`;
    const image = indexOf("images", role.avatarAssetId);
    if (image >= 0) {
      const subject = `${role.name}（图片${image + 1}中的人物）`;
      names.set(link.sourceId, subject);
      const extras = [
        ...new Set(
          role.extraAssetIds
            .map((id) => indexOf("images", id))
            .filter((index) => index >= 0 && index !== image),
        ),
      ];
      visuals.push(
        `${role.name}：图片${image + 1}中的人物${extras.length ? `，补充视角：${extras.map((index) => `图片${index + 1}`).join("、")}` : ""}。`,
      );
    }
    if (!withVoice || !role.voiceAssetId) continue;
    // 真的没有主图的角色（旁白、画外音）只带音色：不占参考图，也不当成画面里的人物
    const offstage = !role.avatarAssetId && !role.avatarPending;
    if (image < 0 && !offstage)
      errors.images ??= `角色「${role.name}」的主图未就绪或当前方式不支持参考图片`;
    const audio = indexOf("audios", role.voiceAssetId);
    if (audio < 0)
      errors.audios ??= `角色「${role.name}」的声音未带入，请选择支持参考音频的生成方式`;
    else if (offstage) voices.push(`${role.name}（画外音）：音色参考音频${audio + 1}。`);
    else if (image >= 0)
      voices.push(`${names.get(link.sourceId)}说话时，音色参考音频${audio + 1}。`);
  }
  return {
    names: { body: names, spoken: withVoice ? names : new Map<string, string>() },
    blocks: [
      visuals.length ? `【人物参考】\n${visuals.join("\n")}` : "",
      voices.length
        ? `【人物音色对应】\n${voices.join("\n")}\n角色声音样本只用于音色参考，本次台词以剧情为准。`
        : "",
    ],
  };
}

/**
 * 按模型能力组装提交用的 input 并校验：
 * 提示词（里面 @ 的素材展开成编号或正文，没被 @ 的上游文字追加在后面）、生成方式、开放给用户的参数（没填取默认值），
 * 以及参考素材：当前方式允许的种类里，上游连线（还没出图的跳过）+ 手动添加的素材合并去重后按 refs 上限和方式要求检查。
 * 未开放的参数不放进 input，后端按默认值补齐。素材值是素材 assetId（数字），不是 URL。
 */
export function buildTaskInput(
  caps: Capabilities | undefined,
  params: Record<string, unknown>,
  bindings: Bindings = emptyBindings(),
  /** 调用方已经算好生成方式时直接传，缺省按引用情况推算 */
  opOverride?: GenerationOp,
  /** 接进来的全部上游，用来展开提示词里 @ 的素材 */
  links: IncomingLink[] = [],
): BuiltInput {
  const input: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  if (!caps) return { input, errors };
  const op = opOverride ?? currentOp(caps, params, hasImageRefs(params, bindings));
  const maxLength = caps.prompt?.max_length ?? 0;

  if (op) input.op = op;

  // 条件求值与跨字段约束需要所有可见参数的规范化值：开放参数取已填 / 默认值，非开放参数取默认值；
  // 隐藏参数不参与提交，也不在下面报跨字段错误。
  const conditionValues = paramConditionValues(caps, params, op);
  const resolvedParams: Record<string, unknown> = {};
  for (const field of paramEntries(caps)) {
    if (!paramVisible(caps, field, params, op)) continue;
    const raw = paramRawValue(field, params, field.name);
    if (raw === undefined) continue;
    const checked = checkParam(field, raw);
    if (!("error" in checked)) resolvedParams[field.name] = checked.value;
  }

  // 生成参数：只提交开放给用户的
  for (const field of openParams(caps)) {
    if (!paramVisible(caps, field, params, op)) continue;
    if (field.type === "string") {
      const value = paramRawValue(field, params, field.name);
      if (value === undefined) continue;
      const checked = checkParam(field, value);
      if ("error" in checked) errors[field.name] = checked.error;
      else input[field.name] = checked.value;
      continue;
    }
    const value = effectiveValue(field, params, field.name);
    if (isEmptyValue(value)) {
      if (field.type === "boolean") input[field.name] = false;
      else if (field.type !== "image") errors[field.name] = `请填写${field.label}`;
      continue;
    }
    const checked = checkParam(field, value);
    if ("error" in checked) errors[field.name] = checked.error;
    else input[field.name] = checked.value;
  }

  // 跨字段约束：与后端 inputParamConstraints 同口径，pair_with 错误记在声明约束的字段上，allowed_when 用规则自己的文案。
  for (const field of paramEntries(caps)) {
    if (errors[field.name] || !paramVisible(caps, field, params, op)) continue;
    const value = resolvedParams[field.name];
    if (value === undefined) continue;
    if (field.pair_with && resolvedParams[field.pair_with] !== undefined) {
      const message = pairedParamError(field, value, resolvedParams[field.pair_with]);
      if (message) {
        errors[field.name] = message;
        continue;
      }
    }
    for (const rule of field.allowed_when ?? []) {
      if (
        conditionMatchesAll(conditionValues, rule.when) &&
        !rule.allowed.some((allowed) => conditionValuesEqual(allowed, value))
      ) {
        errors[field.name] = rule.message;
        break;
      }
    }
  }

  // 参考素材
  const kinds = refKindsOf(caps, op);
  let total = 0;
  const linkedByRef: Partial<Record<RefKey, number>> = {};
  // 连着当前方式收的素材节点（哪怕还没出图）就算有引用，不再拦着
  let linked = 0;
  for (const ref of REF_KEYS) {
    if (!kinds.includes(ref.kind)) continue;
    linked += bindings[ref.key].length;
    linkedByRef[ref.key] = bindings[ref.key].length;
    // 还没出图的上游直接跳过：它在引用条里标着「还没生成」，不拦着整次提交
    const ordinary = bindings[ref.key].filter((item) => !item.fromCharacter);
    const characters = bindings[ref.key].filter((item) => item.fromCharacter);
    const ids = [
      ...ordinary,
      ...manualRefs(params, ref.key).map((assetId) => ({ assetId })),
      ...characters,
    ]
      .map((item) => toAssetNumber(item.assetId))
      .filter((id): id is number => id !== null);
    const all = [...new Set(ids)];
    const sourceVideo = isSourceVideoOp(op) && ref.kind === "video";
    const max = sourceVideo ? 1 : caps.refs[ref.kind].max;
    if (op === "flf" && ref.kind === "image" && all.length > 0 && all.length !== 2)
      errors[ref.key] ??= "首尾帧需要恰好 2 张参考图片（第 1 张首帧、第 2 张尾帧）";
    if (all.length > max)
      errors[ref.key] ??= sourceVideo
        ? "源视频最多 1 个，请移除多余的"
        : `${ref.label}最多 ${max} 个，请移除多余的`;
    if (all.length > 0) input[ref.key] = all;
    total += all.length;
  }
  if ((op === "i2v" || op === "i2i") && !input.images && !errors.images && linked === 0)
    errors.images = "图生方式需要至少 1 张参考图片";
  if (op === "flf" && !input.images && !errors.images && linked === 0)
    errors.images = "首尾帧需要 2 张参考图片（第 1 张首帧、第 2 张尾帧）";
  if (
    op === "omni" &&
    total === 0 &&
    linked === 0 &&
    !Object.keys(errors).some((k) => k in REF_INDEX)
  )
    errors.images = "全能参考需要至少 1 个参考素材";
  if (
    (op === "edit" || op === "extend" || op === "upscale") &&
    !input.videos &&
    !errors.videos &&
    !(linkedByRef.videos && linkedByRef.videos > 0)
  )
    errors.videos = `${OP_LABEL[op]}需要至少 1 个源视频`;
  if (op === "upscale" && !errors.resolution) {
    const resolutionField = caps.params?.resolution;
    const resolutionEntry = resolutionField
      ? { ...resolutionField, name: "resolution" }
      : undefined;
    const hasResolution =
      !isEmptyValue(input.resolution) ||
      (!!resolutionEntry &&
        !resolutionEntry.open &&
        paramVisible(caps, resolutionEntry, params, op) &&
        !isEmptyValue(effectiveValue(resolutionEntry, params, "resolution")));
    if (!hasResolution) errors.resolution = "视频超分需要清晰度（resolution）";
  }

  // 提示词：手填的先展开 @ 的素材，没被 @ 的上游文字按连线顺序追加在后面，手填为空就只剩上游文字
  const link = bindings.prompt;
  const typed = typeof params.prompt === "string" ? params.prompt : "";
  const video = op === "t2v" || op === "i2v" || op === "omni";
  const character =
    video || op === "t2i" || op === "i2i"
      ? characterPrompt(links, input, errors, video)
      : {
          names: { body: new Map<string, string>(), spoken: new Map<string, string>() },
          blocks: [],
        };
  const hasVoice = video && links.some((item) => item.character?.voiceAssetId);
  const sound = caps.params?.generate_audio;
  const soundValue = sound?.open ? input.generate_audio : sound?.default;
  if (hasVoice && sound && (soundValue === false || soundValue === "false"))
    errors.generate_audio = "使用角色音色时请开启声音生成";
  const body = composePrompt(typed, links, link, input, character.names);
  const prompt = [body, ...character.blocks].filter(Boolean).join("\n\n");
  const promptOptional = op === "upscale";
  const promptError =
    !body && !promptOptional
      ? link
        ? `上游「${link.sourceLabel}」还没有文字`
        : "请填写提示词"
      : maxLength > 0 && [...prompt].length > maxLength
        ? promptPresets(typed).length > 0
          ? `预设展开后提示词超过 ${maxLength} 个字，请去掉一个预设或缩短文字`
          : `提示词不能超过 ${maxLength} 个字`
        : null;
  // 素材编号要等参考素材收齐才能展开，所以提示词最后算；报错仍排在最前，节点上先提示它
  if (promptError) return { input, errors: { prompt: promptError, ...errors } };
  return { input: { ...(prompt ? { prompt } : {}), ...input }, errors };
}

const REF_INDEX: Record<string, true> = { images: true, videos: true, audios: true };

/** 条件对象全部命中时返回真；值来自 paramConditionValues（含 op、已提交值和非开放参数默认值）。 */
function conditionMatchesAll(
  values: Record<string, unknown>,
  cond: Record<string, ParamConditionValue>,
): boolean {
  return Object.entries(cond).every(([name, expected]) =>
    paramConditionMatches(expected, values[name]),
  );
}

/** pair_with 的跨字段约束，与后端 validatePairedParam 同口径（双方均为正整数时校验）。 */
function pairedParamError(field: ParamField, raw: unknown, rawOther: unknown): string | null {
  const a = typeof raw === "number" ? raw : Number(raw);
  const b = typeof rawOther === "number" ? rawOther : Number(rawOther);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a <= 0 || b <= 0) return null;
  const label = field.label;
  const product = a * b;
  if (field.min_product !== undefined && product < field.min_product)
    return `${label} 与配对参数的像素总量不能少于 ${field.min_product}`;
  if (field.max_product !== undefined && product > field.max_product)
    return `${label} 与配对参数的像素总量不能超过 ${field.max_product}`;
  if (field.max_aspect_ratio !== undefined) {
    const long = Math.max(a, b);
    const short = Math.min(a, b);
    if (long / short > field.max_aspect_ratio + 1e-9)
      return `${label} 与配对参数的长短边比例不能超过 ${field.max_aspect_ratio}`;
  }
  return null;
}

/** 某个参数值在新字段定义下还成不成立 */
function valueFits(field: ParamField, value: unknown): boolean {
  if (field.type === "boolean") return typeof value === "boolean";
  return "value" in checkParam(field, value);
}

export type SwitchedParams = {
  /** 切换后保留下来的参数 */
  params: Record<string, unknown>;
  /** 被丢弃的、用户确实填过内容的参数名 */
  droppedNames: string[];
  /** 被丢弃参数在旧模型里的名字（label），用来提示 */
  droppedLabels: string[];
};

/**
 * 切换模型：保留提示词；生成方式在新模型仍支持时保留；手动添加的参考素材在新方式允许该种类时保留；
 * 其余生成参数保留同名同类型且取值在新定义下仍成立的，剩下的丢弃。
 * 只把用户真填过内容的丢弃项报出来，空值静默丢掉。
 */
export function switchModelParams(
  oldCaps: Capabilities | undefined,
  newCaps: Capabilities | undefined,
  params: Record<string, unknown>,
): SwitchedParams {
  const kept: Record<string, unknown> = {};
  const droppedNames: string[] = [];
  const droppedLabels: string[] = [];
  const drop = (name: string, label: string) => {
    droppedNames.push(name);
    droppedLabels.push(label);
  };
  const newOp = refPanelOp(newCaps, currentOp(newCaps, params));
  const allowedKinds = new Set(refKindsOf(newCaps, newOp));
  const refLabel = (key: string) => REF_KEYS.find((ref) => ref.key === key)?.label ?? key;

  for (const [name, value] of Object.entries(params)) {
    if (name === "prompt") {
      kept[name] = value;
    } else if (name === "op") {
      if (newCaps?.ops?.includes(value as GenerationOp)) kept[name] = value;
    } else if (name in REF_INDEX) {
      const ref = REF_KEYS.find((item) => item.key === name)!;
      if (allowedKinds.has(ref.kind)) kept[name] = value;
      else if (manualRefs(params, ref.key).length > 0) drop(name, refLabel(name));
    } else {
      const next = newCaps?.params?.[name];
      const prev = oldCaps?.params?.[name];
      if (next && (!prev || prev.type === next.type) && valueFits(next, value)) kept[name] = value;
      else if (!isEmptyValue(value)) drop(name, prev?.label ?? name);
    }
  }
  return { params: kept, droppedNames, droppedLabels };
}

/** 参数摘要，如「Auto · 720P · 5秒 · 声音开」：开放给用户的参数当前取值，按书写顺序 */
export function paramSummary(caps: Capabilities | undefined, params: Record<string, unknown>) {
  return openParams(caps)
    .map((field) => {
      const value = effectiveValue(field, params, field.name);
      if (field.type === "boolean") return `${field.label}${value === true ? "开" : "关"}`;
      return value === undefined || value === null ? "" : `${value}${field.unit ?? ""}`;
    })
    .filter(Boolean)
    .join(" · ");
}

/**
 * 计价用的规格：生成方式、是否有参考视频、所有参数的取值（开放的取用户值，未开放的取默认值，和后端补齐的一致）、
 * 提示词字数。input 是 buildTaskInput 组装出的提交输入。画布拿不到固定系统提示，Token 预估因此略低于后端。
 */
export function priceSpecOf(caps: Capabilities | undefined, input: Record<string, unknown>) {
  const values: Record<string, unknown> = {};
  for (const field of paramEntries(caps)) {
    values[field.name] =
      field.open && input[field.name] !== undefined ? input[field.name] : field.default;
  }
  const videos = input.videos;
  return {
    op: typeof input.op === "string" ? input.op : undefined,
    refVideo: Array.isArray(videos) && videos.length > 0,
    params: values,
    promptChars: typeof input.prompt === "string" ? [...input.prompt].length : 0,
  };
}
