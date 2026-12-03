import { useLocation } from "react-router";
import { create } from "zustand";

import { useComposerStore } from "@/store/composer";

/**
 * Key 的三类用途：图片、视频、文字。
 * 与凭据接口的 CredentialUsage 成员相同；单独声明是为了让调用方不必依赖凭据模块。
 */
export type KeyUsage = "image" | "video" | "text";

/** 用途的界面名字：「图片 Key」「视频 Key」「文字 Key」 */
export const KEY_USAGE_LABELS: Record<KeyUsage, string> = {
  image: "图片",
  video: "视频",
  text: "文字",
};

type KeyDrawerState = {
  /** 抽屉是否打开 */
  open: boolean;
  /** 打开时聚焦的用途；null 表示不聚焦，三张卡都收起 */
  usage: KeyUsage | null;
  /** 打开抽屉；带用途时让对应用途卡展开 */
  openDrawer: (usage?: KeyUsage) => void;
  /** 关闭抽屉；保留上次用途，下次打开仍从它开始 */
  closeDrawer: () => void;
};

/**
 * 「Key 与模型」抽屉的全局开关。
 * 顶栏胶囊、侧栏计费卡、输入卡内联状态和首次引导条都通过它打开同一个抽屉，
 * 抽屉本身由首页外壳挂载一次，所以这里只放状态，不放任何请求。
 */
export const useKeyDrawerStore = create<KeyDrawerState>((set) => ({
  open: false,
  usage: null,
  openDrawer: (usage) => set({ open: true, usage: usage ?? null }),
  closeDrawer: () => set({ open: false }),
}));

/**
 * 按一级路径判断当前页面的用途。
 * 短剧、营销工作室是视频；画布、资产是图片；对话和其余页面按文字算。
 * @param pathname 当前地址
 * @returns 该页面对应的 Key 用途
 */
export function keyUsageForPath(pathname: string): KeyUsage {
  const section = pathname.split("/")[1] ?? "";
  if (section === "drama" || section === "marketing") return "video";
  if (section === "canvas" || section === "canvases" || section === "assets") return "image";
  return "text";
}

/** 创作页与对话页的输入卡片模式对应到用途：音频没有独立 Key，按文字算 */
export function keyUsageForComposerMode(mode: string): KeyUsage {
  if (mode === "video") return "video";
  if (mode === "image") return "image";
  return "text";
}

/**
 * 当前页面正在用的 Key 用途，顶栏胶囊和侧栏计费卡共用一份判断。
 * 创作页和对话页跟着输入卡片的模式走（用户切到视频，胶囊就显示视频 Key），
 * 其余页面按路径判断。
 * @returns 当前用途
 */
export function useCurrentKeyUsage(): KeyUsage {
  const { pathname } = useLocation();
  const mode = useComposerStore((state) => state.mode);
  const onComposer = pathname === "/" || pathname.startsWith("/conversations");
  if (onComposer) return keyUsageForComposerMode(mode);
  return keyUsageForPath(pathname);
}
