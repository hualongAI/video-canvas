import { getAsset } from "@/api/asset";
import type { GenerateKind } from "@/api/conversation/type";
import { useComposerStore } from "@/store/composer";
import { currentSessionScope } from "@/utils/storage/user-id";
import type { ComposerRef } from "@/utils/conversation/submission";

/** 授权跳转期间保存输入卡片草稿的 sessionStorage 键 */
export const COMPOSER_AUTH_DRAFT_STORAGE_KEY = "video-canvas:composer-auth-draft";

/** 草稿只保留 30 分钟，避免很久以后打开输入卡片时恢复旧内容 */
const MAX_AGE_MS = 30 * 60 * 1000;

const MODES: GenerateKind[] = ["image", "video", "audio"];
const REF_KINDS = new Set(["image", "video", "audio"]);

type StoredComposerRef = Omit<ComposerRef, "url" | "assetId"> & {
  /** 素材 ID，恢复后提交生成只依赖它 */
  assetId: string;
  /** 可跨刷新保留的稳定文件路径 */
  url?: string;
};

type StoredComposerDraft = {
  /** 快照格式版本 */
  version: 1;
  /** 保存时的登录作用域，避免换账号后恢复上一个人的草稿 */
  scope: string;
  /** 保存时间，毫秒 */
  savedAt: number;
  /** 创作模式 */
  mode: GenerateKind;
  /** 每个模式上次选的模型 */
  modelByMode: Partial<Record<GenerateKind, string>>;
  /** 每个模型的参数 */
  paramsByModel: Record<string, Record<string, unknown>>;
  /** 提示词 */
  text: string;
  /** 已上传完成的参考素材 */
  refs: StoredComposerRef[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 只保留后端稳定文件路径，blob: 和 data: 在刷新后都会失效。
 * @param url 素材地址
 * @returns 可跨刷新保留的相对路径
 */
const stableUrl = (url: string | undefined): string | undefined =>
  url && url.startsWith("/") && !url.startsWith("//") ? url : undefined;

/**
 * 校验一条持久化的参考素材；没有素材 ID 的上传中/失败项不能恢复。
 * @param value 原始数据
 * @returns 可恢复的素材
 */
function readRef(value: unknown): StoredComposerRef | null {
  if (!isRecord(value) || typeof value.kind !== "string" || !REF_KINDS.has(value.kind)) {
    return null;
  }
  if (typeof value.id !== "string" || !value.id) return null;
  if (typeof value.assetId !== "string" || !value.assetId) return null;
  return {
    kind: value.kind as ComposerRef["kind"],
    id: value.id,
    assetId: value.assetId,
    url: typeof value.url === "string" ? stableUrl(value.url) : undefined,
    name: typeof value.name === "string" ? value.name : "",
    status: "done",
  };
}

/**
 * 读取并校验草稿快照。
 * @param raw sessionStorage 原文
 * @returns 合法且未过期的草稿
 */
function readDraft(raw: string | null): StoredComposerDraft | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || value.version !== 1) return null;
    if (typeof value.scope !== "string" || value.scope !== currentSessionScope()) return null;
    if (typeof value.savedAt !== "number" || Date.now() - value.savedAt > MAX_AGE_MS) return null;
    if (typeof value.mode !== "string" || !MODES.includes(value.mode as GenerateKind)) return null;
    if (typeof value.text !== "string" || !Array.isArray(value.refs)) return null;
    const modelByMode: Partial<Record<GenerateKind, string>> = {};
    if (isRecord(value.modelByMode)) {
      for (const mode of MODES) {
        const model = value.modelByMode[mode];
        if (typeof model === "string" && model) modelByMode[mode] = model;
      }
    }
    const paramsByModel: Record<string, Record<string, unknown>> = {};
    if (isRecord(value.paramsByModel)) {
      for (const [key, params] of Object.entries(value.paramsByModel)) {
        if (isRecord(params)) paramsByModel[key] = params;
      }
    }
    const refs = value.refs.flatMap((item) => {
      const ref = readRef(item);
      return ref ? [ref] : [];
    });
    return {
      version: 1,
      scope: value.scope,
      savedAt: value.savedAt,
      mode: value.mode as GenerateKind,
      modelByMode,
      paramsByModel,
      text: value.text,
      refs,
    };
  } catch {
    return null;
  }
}

/**
 * 保存当前输入卡片，供华龙授权整页跳转后恢复。
 * 上传中或上传失败的素材无法跨刷新保留，这时返回 false，调用方应阻止跳转；
 * 存储不可用时仍然允许授权，只是返回后不恢复草稿。
 * @returns 是否可以安全跳转
 */
export function saveComposerAuthDraft(): boolean {
  const state = useComposerStore.getState();
  if (state.refs.some((ref) => ref.status !== "done" || !ref.assetId)) return false;
  if (!state.text.trim() && state.refs.length === 0) {
    try {
      globalThis.sessionStorage?.removeItem(COMPOSER_AUTH_DRAFT_STORAGE_KEY);
    } catch {
      /** 存储不可用时不影响登录 */
    }
    return true;
  }
  const snapshot: StoredComposerDraft = {
    version: 1,
    scope: currentSessionScope(),
    savedAt: Date.now(),
    mode: state.mode,
    modelByMode: state.modelByMode,
    paramsByModel: state.paramsByModel,
    text: state.text,
    refs: state.refs.map((ref) => ({
      kind: ref.kind,
      id: ref.id,
      assetId: ref.assetId ?? "",
      url: stableUrl(ref.url),
      name: ref.name,
      status: "done",
    })),
  };
  try {
    globalThis.sessionStorage?.setItem(COMPOSER_AUTH_DRAFT_STORAGE_KEY, JSON.stringify(snapshot));
    return true;
  } catch {
    /** 隐私模式下存不下草稿也不阻止授权，只是返回后不恢复 */
    return true;
  }
}

/**
 * 恢复授权前保存的输入卡片；只会恢复一次。
 * 缺少的缩略图地址按素材 ID 异步补回，提交生成只依赖素材 ID。
 * @returns 是否恢复了草稿
 */
export function restoreComposerAuthDraft(): boolean {
  let raw: string | null = null;
  try {
    raw = globalThis.sessionStorage?.getItem(COMPOSER_AUTH_DRAFT_STORAGE_KEY) ?? null;
    globalThis.sessionStorage?.removeItem(COMPOSER_AUTH_DRAFT_STORAGE_KEY);
  } catch {
    return false;
  }
  const draft = readDraft(raw);
  if (!draft || (!draft.text.trim() && draft.refs.length === 0)) return false;
  useComposerStore.setState((state) => ({
    mode: draft.mode,
    modelByMode: { ...state.modelByMode, ...draft.modelByMode },
    paramsByModel: { ...state.paramsByModel, ...draft.paramsByModel },
    text: draft.text,
    refs: draft.refs.map((ref) => ({ ...ref, status: "done" })),
    fillSeq: state.fillSeq + 1,
  }));
  for (const ref of draft.refs) {
    if (ref.url) continue;
    void getAsset(ref.assetId)
      .then((asset) => useComposerStore.getState().updateRef(ref.id, { url: asset.url }))
      .catch(() => {
        /** 缩略图补不回来时仍保留素材 ID，生成不受影响 */
      });
  }
  return true;
}
