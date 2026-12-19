import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router";

import type { GenerateKind, SubmitTarget } from "@/api/conversation/type";
import { useComposerStore } from "@/store/composer";
import { useConversationRecordsStore } from "@/store/conversation-records";
import type { SendState } from "@/utils/conversation/submission";

/** 一次发送要用的内容 */
export type SubmitArgs = {
  /** 创作模式，也是后端的生成种类 */
  kind: GenerateKind;
  /** 模型 key */
  modelId: string;
  /** 提示词原文 */
  prompt: string;
  /** evaluateSend 算出的结果：input、生成数量 */
  send: Pick<SendState, "input" | "count">;
};

/**
 * 输入卡片的发送：提交一条生成记录（见 store/conversation-records.ts 的 submit），
 * 成功后清空草稿并跳到记录所在的对话；请求失败时草稿原样保留，用户可以直接再发。
 * 工作台传 navigate: false：提交后留在原地看作品墙上的进度，新对话还没有记录缓存，先拉一次。
 * 发送期间输入卡片只读（composer.sending），避免重复提交。
 * @param target 提交到哪里：首页是 new（新建一段对话），对话页是当前对话
 * @param options.navigate 成功后要不要跳到对话页，默认跳；工作台留在原地
 * @returns submit：发送；返回是否发送成功
 */
export function useConversationSubmit(
  target: SubmitTarget,
  { navigate: navigateAfter = true }: { navigate?: boolean } = {},
) {
  const navigate = useNavigate();
  const { pathname } = useLocation();

  const submit = useCallback(
    async (args: SubmitArgs): Promise<boolean> => {
      const composer = useComposerStore.getState();
      if (composer.sending) return false;
      composer.setSending(true);
      try {
        const result = await useConversationRecordsStore.getState().submit(target, {
          kind: args.kind,
          modelId: args.modelId,
          prompt: args.prompt,
          input: args.send.input,
          count: args.send.count,
        });
        useComposerStore.getState().clearDraft();
        const next = `/conversations/${result.conversationId}`;
        if (navigateAfter) {
          if (pathname !== next) navigate(next);
        } else if (pathname !== next) {
          void useConversationRecordsStore.getState().load(result.conversationId);
        }
        return true;
      } catch {
        // 提示由请求层统一弹；草稿保留
        return false;
      } finally {
        useComposerStore.getState().setSending(false);
      }
    },
    [navigate, navigateAfter, pathname, target],
  );

  return { submit };
}
