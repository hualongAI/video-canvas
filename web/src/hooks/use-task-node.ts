import { useCallback, useEffect, useMemo, useState } from "react";
import { Position, addEdge, useNodeConnections, useNodesData, useReactFlow } from "@xyflow/react";

import type { GenerationOp, ModelInfo, RefKind } from "@/api/model/type";
import type { NodeCardHandle } from "@/components/canvas";
import type { PromptMentionSource, RefSource } from "@/components/canvas/prompt-mention";
import type { ManualRef, RefItem, UploadKind } from "@/components/canvas/ref-strip";
import type { AssetChoice } from "@/components/canvas/video-param-panel";
import { useCanvasHistoryContext } from "@/hooks/use-canvas-history";
import { useNow } from "@/hooks/use-now";
import { useRemoteModels } from "@/hooks/use-models";
import type { TaskGeneration, TaskNodeKind } from "@/hooks/use-task-generation";
import { ANIMATED_EDGE_OPTIONS, REMOTE_KIND_OF_NODE } from "@/constants/canvas";
import { useCreditsStore } from "@/store/credits";
import { useTask, useTasksStore } from "@/store/tasks";
import type { CanvasEdge, CanvasNode, CanvasNodeData, ParamAsset } from "@/types";
import { isGenerating } from "@/utils/canvas/outputs";
import { mentionableNodes, opForLink, unlinkSource } from "@/utils/canvas/link-rule";
import { withoutOutpaintSource } from "@/utils/canvas/outpaint-node";
import { paramAspect, sharedParamAspect } from "@/utils/canvas/node-frame";
import { useCanvasReadOnly } from "@/utils/canvas/read-only";
import { withoutProvenanceSources } from "@/utils/canvas/provenance-links";
import { removePromptRef } from "@/utils/canvas/prompt-tokens";
import { referencedText } from "@/utils/canvas/text-body";
import { characterDisplayName, characterRefsOfNode } from "@/utils/characters/node-character";
import { droppedHint } from "@/utils/conversation/submission";
import {
  REF_KEYS,
  PORTS_OF_KIND,
  acceptableRefKinds,
  buildTaskInput,
  currentOp,
  droppedManualRef,
  hasImageRefs,
  imageLinksOf,
  isAutoOp,
  legacyHandleFixes,
  manualRefs,
  opForNewManualRef,
  priceSpecOf,
  readParams,
  refKindsOf,
  refLabelForOp,
  refPanelOp,
  refSpecForOp,
  refUploadError,
  resolveBindings,
  switchModelParams,
  type IncomingLink,
  type RefKey,
} from "@/utils/tasks/capabilities";
import { deriveVideoNodeView } from "@/utils/tasks/node-view";
import { fanoutCount, quote } from "@/utils/pricing/quote";

/** 节点的连接点：左进右出各一个 */
const SINGLE_HANDLES: NodeCardHandle[] = [
  { type: "target", position: Position.Left },
  { type: "source", position: Position.Right },
];

/** 画布节点摊成引用条 / @ 菜单认的素材信息 */
const toRefSource = (node: Pick<CanvasNode, "id" | "data">): RefSource => ({
  id: node.id,
  kind: node.data.kind,
  label: node.data.label,
  src: node.data.src,
  mediaType: node.data.mediaType,
  text: node.data.text,
});

/** 切换模型时要用户确认的那次切换 */
export type PendingModelSwitch = {
  key: string;
  droppedLabels: string[];
};

/**
 * 生成任务节点的全部业务状态：模型清单与下线判断、按模型能力（capabilities）驱动的生成方式与参数、上游连线绑定、
 * 提交 / 取消 / 重试、展示状态。节点正文和下方的提示词面板共用一份，
 * 所以在始终挂载的节点组件里调用一次，再分发下去。
 */
export function useTaskNode(
  id: string,
  data: CanvasNodeData,
  nodeKind: TaskNodeKind,
  generation: TaskGeneration,
) {
  const { updateNodeData, setEdges, getNodes, getEdges } = useReactFlow<CanvasNode, CanvasEdge>();
  const history = useCanvasHistoryContext();
  const readOnly = useCanvasReadOnly();
  const remote = useRemoteModels(REMOTE_KIND_OF_NODE[nodeKind]);
  const availableCredits = useCreditsStore((state) => state.credits?.available ?? null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<PendingModelSwitch | null>(null);

  // ---- 模型：清单成功加载后找不到才算下线，加载中 / 加载失败都不能误判 ----
  const { models, status: modelsStatus } = remote;
  const modelKey = data.model ?? models[0]?.key;
  const model: ModelInfo | undefined = models.find((item) => item.key === modelKey);
  const offline = modelsStatus === "ready" && !!modelKey && !model;
  const caps = model?.capabilities;

  // ---- 参数、生成方式与上游连线 ----
  const params = useMemo(() => readParams(data), [data]);
  const resolvedAspect = paramAspect(caps, params);
  const aspect = modelsStatus === "ready" ? resolvedAspect : sharedParamAspect(data);
  const frameAspect =
    resolvedAspect === sharedParamAspect({ params: data.params }) ? undefined : resolvedAspect;
  useEffect(() => {
    if (
      !readOnly &&
      nodeKind !== "audio" &&
      modelsStatus === "ready" &&
      frameAspect !== data.frameAspect
    )
      updateNodeData(id, { frameAspect });
  }, [data.frameAspect, frameAspect, id, modelsStatus, nodeKind, readOnly, updateNodeData]);
  const allConnections = useNodeConnections({ id, handleType: "target" });
  // 扩图出来的节点：来自原图的那条线只表示来源，参考图只有合成图（设计稿 6.17）
  const candidateConnections = useMemo(
    () => withoutOutpaintSource(allConnections, data.outpaintFrom),
    [allConnections, data.outpaintFrom],
  );
  const candidateNodes = useNodesData<CanvasNode>(candidateConnections.map((item) => item.source));
  // 分镜表连进来的线只表示来源：没有可当提示词或参考素材的内容，不进引用条也不参与提交
  const { connections, nodes: upstream } = useMemo(
    () => withoutProvenanceSources(candidateConnections, candidateNodes),
    [candidateConnections, candidateNodes],
  );
  const voiceTaskStates = useTasksStore((state) =>
    upstream.map((node) => state.tasks[node.data.voiceTaskId ?? ""]?.status ?? "").join("|"),
  );
  const links = useMemo<IncomingLink[]>(() => {
    const byId = new Map(upstream.map((node) => [node.id, node.data]));
    const statuses = voiceTaskStates.split("|");
    const voiceStatuses = new Map(upstream.map((node, index) => [node.id, statuses[index]]));
    return connections.flatMap((connection) => {
      const source = byId.get(connection.source);
      if (!source) return [];
      const generating = source.status === "running";
      return [
        {
          edgeId: connection.edgeId,
          sourceId: connection.source,
          sourceKind: source.kind,
          sourceLabel: source.fileName ? `${source.label}（${source.fileName}）` : source.label,
          targetHandle: connection.targetHandle ?? null,
          assetId: generating ? undefined : source.assetId,
          text: referencedText(source),
          /** 保留角色与声音关系供提交校验，声音任务结束后按最新状态重算。 */
          ...(source.kind === "character"
            ? {
                character: characterRefsOfNode(
                  connection.source,
                  source,
                  voiceStatuses.get(connection.source),
                ),
              }
            : {}),
        },
      ];
    });
  }, [connections, upstream, voiceTaskStates]);
  // 图片模型不让用户选生成方式：连着图片或手动加了参考图就是图生图，否则文生图
  const hasImageRef = useMemo(
    () => hasImageRefs(params, { images: imageLinksOf(links) }),
    [links, params],
  );
  const op = useMemo(() => currentOp(caps, params, hasImageRef), [caps, params, hasImageRef]);
  const autoOp = isAutoOp(caps);
  // 自动切换时文生图状态下也要摆出参考图入口，用户加了图才会转成图生图
  const refOp = refPanelOp(caps, op);
  const refKinds = useMemo(() => refKindsOf(caps, refOp), [caps, refOp]);
  const bindings = useMemo(
    () => resolveBindings(caps, op, links, params),
    [caps, op, links, params],
  );
  const built = useMemo(
    () => buildTaskInput(caps, params, bindings, op, links),
    [caps, params, bindings, op, links],
  );
  /** 手动添加的素材当前方式用不上时不能悄悄丢掉：和首页输入卡片一样拦住提交，素材留在引用条里 */
  const errors = useMemo(() => {
    const dropped = REF_KEYS.find((ref) => ref.key === droppedManualRef(built, params));
    if (!dropped || !model) return built.errors;
    return { ...built.errors, [dropped.key]: droppedHint(model, dropped.kind, built.input.op) };
  }, [built, model, params]);

  // ---- 引用条与 @ 素材（设计稿 6.7） ----
  /** 接进来的全部上游，按连线先后；当前生成方式用不上的标出来 */
  const refItems = useMemo<RefItem[]>(() => {
    const byId = new Map(upstream.map((node) => [node.id, node]));
    const seen = new Set<string>();
    return connections.flatMap((connection) => {
      const node = byId.get(connection.source);
      if (!node || seen.has(node.id)) return [];
      seen.add(node.id);
      const ports = PORTS_OF_KIND[node.data.kind];
      return [
        {
          ...toRefSource(node),
          // 角色卡的缩略图就是节点的主图，名字显示「角色名 · 形象名」
          ...(node.data.kind === "character"
            ? {
                label: characterDisplayName(node.data),
                src: node.data.src ?? null,
                mediaType: "image" as const,
              }
            : {}),
          used:
            !caps ||
            ports.includes("text") ||
            ports.some((port) => port !== "text" && refKindsOf(caps, op).includes(port)),
          running: node.data.status === "running",
        },
      ];
    });
  }, [caps, connections, op, upstream]);
  const linkedIds = useMemo(() => new Set(refItems.map((item) => item.id)), [refItems]);

  /** 从画布里接一根线进来；@ 时顺手连的线和正在打的字算同一步撤销 */
  const linkSource = useCallback(
    (source: RefSource, withTyping = false) => {
      if (getEdges().some((edge) => edge.source === source.id && edge.target === id)) return;
      if (withTyping) history?.absorbTyping();
      // 当前方式收不下这种素材（比如文生视频）就切到全能参考之类收得下的方式
      const sourceNode = getNodes().find((node) => node.id === source.id);
      const self = getNodes().find((node) => node.id === id);
      const nextOp = sourceNode && self && opForLink(sourceNode.data, self.data);
      if (nextOp) {
        updateNodeData(id, (node) => ({ params: { ...node.data.params, op: nextOp } }));
      }
      setEdges((edges) =>
        addEdge(
          {
            source: source.id,
            target: id,
            sourceHandle: null,
            targetHandle: null,
            ...ANIMATED_EDGE_OPTIONS,
          },
          edges,
        ),
      );
    },
    [getEdges, getNodes, history, id, setEdges, updateNodeData],
  );

  /**
   * 引用条上点 ×：断开这个上游，提示词里引用它的 chip 一起删掉。
   * 两处改动在同一次渲染里落地，撤销栈里只算一步，⌘Z 线和 chip 一起回来。
   */
  const unlink = useCallback(
    (sourceId: string) => {
      setEdges((edges) => unlinkSource(edges, sourceId, id));
      updateNodeData(id, (node) => {
        const prompt = readParams(node.data).prompt;
        if (typeof prompt !== "string") return {};
        const next = removePromptRef(prompt, sourceId);
        return next === prompt
          ? {}
          : { prompt: next, params: { ...node.data.params, prompt: next } };
      });
    },
    [id, setEdges, updateNodeData],
  );

  /**
   * 画布里能 @ 的素材，打开菜单时才取，不订阅。
   * 角色卡节点的名字显示「角色名 · 形象名」，缩略图是它的主图；空节点（没有形象）也列出来，
   * 选了只是暂时不带入任何参考，补上图之后自然生效。
   */
  const listMentionables = useCallback(() => {
    const { linked, canvas } = mentionableNodes(id, getNodes(), getEdges());
    const toSource = (node: CanvasNode): RefSource => {
      const source = toRefSource(node);
      if (node.data.kind !== "character") return source;
      return {
        ...source,
        label: characterDisplayName(node.data),
        src: node.data.src ?? null,
        mediaType: "image",
      };
    };
    return { linked: linked.map(toSource), canvas: canvas.map(toSource) };
  }, [getEdges, getNodes, id]);

  const mention = useMemo<PromptMentionSource>(
    () => ({
      list: listMentionables,
      link: (source) => linkSource(source, true),
      linkedIds,
    }),
    [linkSource, linkedIds, listMentionables],
  );

  /**
   * 手动上传的参考素材全部列出；当前方式用不上的变淡，提交前由 errors 拦住。
   * 切换生成方式不删素材，用户换回原来的方式时它们还在
   */
  const manualRefItems = useMemo<ManualRef[]>(
    () =>
      REF_KEYS.flatMap((ref) =>
        manualRefs(params, ref.key).map((assetId) => ({
          key: ref.key,
          assetId: String(assetId),
          asset: data.paramAssets?.[String(assetId)],
          used: refKinds.includes(ref.kind),
        })),
      ),
    [data.paramAssets, params, refKinds],
  );
  /**
   * 上传入口按模型能收的全部种类摆（不只看当前方式）：文生视频也能直接传第一张图，
   * 和首页输入卡片一致；传进来后由 addRef 切到收它的方式
   */
  const uploadKinds = useMemo<UploadKind[]>(
    () =>
      caps
        ? REF_KEYS.filter((ref) => acceptableRefKinds(caps).includes(ref.kind)).map((ref) => {
            const spec = refSpecForOp(caps, ref.kind, op);
            return {
              key: ref.key,
              kind: ref.kind,
              label: refLabelForOp(caps, ref.kind, op),
              maxMb: spec?.max_mb ?? 0,
            };
          })
        : [],
    [caps, op],
  );
  /** 这种素材已经用了几个：连线的（角色卡除外）和手动添加的都算，上传前按 refs 上限校验 */
  const usedOfKind = useCallback(
    (kind: RefKind) =>
      refItems.filter((item) => PORTS_OF_KIND[item.kind].includes(kind)).length +
      manualRefs(params, REF_KEYS.find((ref) => ref.kind === kind)!.key).length,
    [params, refItems],
  );
  /** 上传前的校验与首页输入卡片共用：种类、数量上限、单个大小；通过才发起上传 */
  const validateUpload = useCallback(
    (file: File, kind: RefKind) =>
      caps
        ? refUploadError(refSpecForOp(caps, kind, op), kind, file, usedOfKind(kind))
        : "模型清单还没加载",
    [caps, op, usedOfKind],
  );

  // ---- 本地计价：每个任务的积分 × 生成数量；只用于显示，下单以后端算的为准 ----
  const price = useMemo(() => {
    if (!model) return null;
    const spec = priceSpecOf(caps, built.input);
    const one = quote(model.pricing, caps, spec);
    const count = fanoutCount(caps, spec.params);
    const billing = model.pricing?.billing;
    const unit =
      billing === "per_second"
        ? `${one / Math.max(1, Number(spec.params.duration) || 1)} 积分/秒 × ${spec.params.duration} 秒`
        : `${one} 积分`;
    return {
      one,
      count,
      total: one * count,
      isMax: billing === "token",
      detail:
        billing === "token" ? "按 Token 预估上限" : count > 1 ? `${unit} × ${count} 个` : unit,
    };
  }, [built.input, caps, model]);

  // 节点只有一个输入口：旧画布里挂在具名口上的线改回默认口，免得 xyflow 找不到 handle 把线藏掉
  const fixes = useMemo(() => legacyHandleFixes(links), [links]);
  useEffect(() => {
    if (Object.keys(fixes).length === 0) return;
    setEdges((edges) =>
      edges.map((edge) => (edge.id in fixes ? { ...edge, targetHandle: null } : edge)),
    );
  }, [fixes, setEdges]);

  // 左边一个输入口、右边一个输出口；接进来的线做什么用由 resolveBindings 按上游种类决定
  const handles = SINGLE_HANDLES;

  // ---- 展示状态 ----
  const running = data.status === "running";
  /** 还有任务在跑：占位中，或第一张已出、同一批的其余任务还没结清（此时不能再次生成） */
  const generating = isGenerating(data);
  const task = useTask(data.taskId);
  const now = useNow(running);
  const view = deriveVideoNodeView(data, task, now);

  // ---- 能不能生成，不能的话为什么 ----
  const promptBinding = bindings.prompt;
  const firstError = Object.values(built.errors)[0];
  const blockedReason: string | null = generating
    ? "生成中"
    : generation.submitting
      ? "正在提交"
      : modelsStatus === "idle" || modelsStatus === "loading"
        ? "正在加载模型清单"
        : modelsStatus === "error"
          ? "模型清单加载失败，请稍后重试"
          : offline
            ? "该模型已下线，请换一个模型"
            : !model
              ? "暂无可用模型"
              : (firstError ?? null);

  /**
   * 提交失败就地提示在提示词面板里，全局错误 toast 由请求层统一弹出。
   * @param extraPatch 提交成功后随任务一起写进节点的字段（如角色卡的「出图后生成音色」）
   * @returns 成功为 null，失败或不能提交时为原因（批量生成据此计数，不能事后读节点状态）
   */
  const submit = useCallback(
    async (extraPatch?: (taskIds: string[]) => Partial<CanvasNodeData>): Promise<string | null> => {
      if (blockedReason) return blockedReason;
      if (!model) return "暂无可用模型";
      setSubmitError(null);
      const input = built.input;
      const expectedCredits = price && !price.isMax ? price.one : undefined;
      const outcome = await generation.submit({
        modelKey: model.key,
        input,
        currentSrc: data.src,
        count: price?.count ?? 1,
        // Token 计费的预估不含固定系统提示（画布拿不到），和后端本来就会不同，不比对
        expectedCredits,
        extraPatch,
      });
      if (outcome.ok) return null;
      setSubmitError(outcome.error.message);
      return outcome.error.message;
    },
    [blockedReason, built.input, data.src, generation, model, price],
  );

  /** 取消本节点全部进行中的任务（一批任务时是 pendingTaskIds，否则是 taskId）；已出的图保留 */
  const cancel = useCallback(() => {
    const ids = data.pendingTaskIds?.length
      ? data.pendingTaskIds
      : data.taskId
        ? [data.taskId]
        : [];
    if (ids.length) void generation.cancel(ids);
  }, [data.pendingTaskIds, data.taskId, generation]);

  // ---- 编辑 ----
  const setPrompt = useCallback(
    (prompt: string) => {
      setSubmitError(null);
      updateNodeData(id, (node) => ({
        prompt,
        params: { ...node.data.params, prompt },
      }));
    },
    [id, updateNodeData],
  );

  const setParam = useCallback(
    (name: string, value: unknown, asset?: ParamAsset | null) => {
      setSubmitError(null);
      updateNodeData(id, (node) => {
        const nextParams = { ...node.data.params };
        if (value === undefined) delete nextParams[name];
        else nextParams[name] = value;
        const patch: Partial<CanvasNodeData> = { params: nextParams };
        if (asset !== undefined) {
          const assets = { ...node.data.paramAssets };
          if (asset === null) delete assets[name];
          else assets[name] = asset;
          patch.paramAssets = assets;
        }
        return patch;
      });
    },
    [id, updateNodeData],
  );

  /** 切换生成方式；新方式不接收的素材连线保留，只是提交时忽略 */
  const setOp = useCallback(
    (next: GenerationOp) => {
      setSubmitError(null);
      updateNodeData(id, (node) => ({ params: { ...node.data.params, op: next } }));
    },
    [id, updateNodeData],
  );

  /**
   * 手动添加一个参考素材（上传或选画布素材）；已有同一个素材时不重复添加。
   * 当前生成方式不收这种素材时（比如文生视频传了图片）切到收它的方式，和连线、首页输入卡片同一套规则；
   * 图片模型的方式由有没有参考图自动决定，不往参数里写 op
   */
  const addRef = useCallback(
    (key: RefKey, assetId: string | number, asset: ParamAsset) => {
      setSubmitError(null);
      const kind = REF_KEYS.find((ref) => ref.key === key)?.kind;
      const nextOp = kind ? opForNewManualRef(caps, op, kind) : undefined;
      updateNodeData(id, (node) => {
        const existing = manualRefs(node.data.params ?? {}, key).map(String);
        const nextId = String(assetId);
        return {
          params: {
            ...node.data.params,
            ...(nextOp ? { op: nextOp } : {}),
            [key]: existing.includes(nextId) ? existing : [...existing, nextId],
          },
          paramAssets: { ...node.data.paramAssets, [nextId]: asset },
        };
      });
    },
    [caps, id, op, updateNodeData],
  );

  /** 首尾帧方式下交换首帧和尾帧：手动添加的图片按 params.images 顺序就是首尾顺序 */
  const swapFrames = useCallback(() => {
    updateNodeData(id, (node) => {
      const ids = manualRefs(node.data.params ?? {}, "images");
      if (ids.length < 2) return {};
      return { params: { ...node.data.params, images: [ids[1], ids[0], ...ids.slice(2)] } };
    });
  }, [id, updateNodeData]);

  /** 移除一个手动添加的参考素材 */
  const removeRef = useCallback(
    (key: RefKey, assetId: string | number) => {
      updateNodeData(id, (node) => {
        const target = String(assetId);
        const rest = manualRefs(node.data.params ?? {}, key)
          .map(String)
          .filter((value) => value !== target);
        const assets = { ...node.data.paramAssets };
        delete assets[target];
        const params = { ...node.data.params };
        if (rest.length > 0) params[key] = rest;
        else delete params[key];
        return { params, paramAssets: assets };
      });
    },
    [id, updateNodeData],
  );

  const applyModel = useCallback(
    (key: string) => {
      const next = models.find((item) => item.key === key);
      if (!next) return;
      setSubmitError(null);
      const switched = switchModelParams(caps, next.capabilities, readParams(data));
      // 素材展示信息只留给还在用的手动素材
      const keptIds = new Set(
        (["images", "videos", "audios"] as const).flatMap((key) =>
          manualRefs(switched.params, key).map(String),
        ),
      );
      const assets = Object.fromEntries(
        Object.entries(data.paramAssets ?? {}).filter(([assetId]) => keptIds.has(assetId)),
      );
      updateNodeData(id, {
        model: key,
        params: switched.params,
        paramAssets: assets,
        prompt: typeof switched.params.prompt === "string" ? switched.params.prompt : data.prompt,
      });
    },
    [data, id, models, caps, updateNodeData],
  );

  /** 换模型：会丢参数时先挂起等用户确认，不丢就直接换 */
  const setModel = useCallback(
    (key: string) => {
      const next = models.find((item) => item.key === key);
      if (!next || key === modelKey) return;
      const switched = switchModelParams(caps, next.capabilities, readParams(data));
      if (switched.droppedLabels.length > 0) {
        setPendingSwitch({ key, droppedLabels: switched.droppedLabels });
        return;
      }
      applyModel(key);
    },
    [applyModel, data, modelKey, models, caps],
  );

  const confirmSwitch = useCallback(() => {
    if (pendingSwitch) applyModel(pendingSwitch.key);
    setPendingSwitch(null);
  }, [applyModel, pendingSwitch]);

  const cancelSwitch = useCallback(() => setPendingSwitch(null), []);

  /** 画布里已有的素材，给参数面板「选择画布素材」用（打开时才取，不订阅） */
  const listAssets = useCallback(
    (type: "image" | "video" | "audio"): AssetChoice[] =>
      getNodes()
        .filter(
          (node) =>
            node.id !== id &&
            !!node.data.assetId &&
            !!node.data.src &&
            node.data.mediaType === type,
        )
        .map((node) => ({
          assetId: node.data.assetId as string,
          url: node.data.src as string,
          label: node.data.fileName ?? `${node.data.label} #${node.data.assetId}`,
          mediaType: type,
        })),
    [getNodes, id],
  );

  return {
    // 模型
    modelOptions: remote.options,
    modelsStatus,
    reloadModels: remote.reload,
    modelKey,
    model,
    offline,
    setModel,
    applyModel,
    pendingSwitch,
    confirmSwitch,
    cancelSwitch,
    // 引用条与 @ 素材
    refItems,
    manualRefItems,
    uploadKinds,
    mention,
    linkSource,
    unlink,
    // 参数
    caps,
    paramFrameAspect: aspect,
    op,
    /** 生成方式由有没有图片引用决定，面板不再让用户选 */
    autoOp,
    /** 摆素材口时用的生成方式，自动切换的模型始终按图生图算 */
    refOp,
    setOp,
    refKinds,
    addRef,
    removeRef,
    swapFrames,
    validateUpload,
    params,
    bindings,
    promptBinding,
    errors,
    setPrompt,
    setParam,
    listAssets,
    // 连接点
    handles,
    // 提交
    price,
    availableCredits,
    blockedReason,
    submit,
    submitting: generation.submitting,
    submitError,
    // 展示与取消
    running,
    generating,
    view,
    cancel,
    cancelling: generation.cancelling,
  };
}

export type TaskNodeModel = ReturnType<typeof useTaskNode>;
