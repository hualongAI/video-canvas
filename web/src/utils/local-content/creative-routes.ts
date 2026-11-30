import { getCurrentUserId } from "@/utils/storage/user-id";

import { LocalContentError } from "./errors";
import {
  extractVideoFrames,
  readSkillText,
  readStepMethod,
  type CreativeRouteDependencies,
} from "./creative-helpers";
import { handleDramaRequest } from "./drama-routes";
import { handleMarketingRequest } from "./marketing-routes";
import type { LocalContentHandler } from "./routes-types";
import { submitLocalRuntimeTask } from "./runtime";
import { getLocalContentStore, newLocalId } from "./store";
import { handleStoryboardRequest } from "./storyboard-routes";
import { handleCanvasRequest } from "./canvas-routes";
import { handleTaskRequest } from "./task-routes";

/** 衍生创作处理器可替换的边界依赖。 */
export interface CreativeRequestDependencies extends CreativeRouteDependencies {
  /** 当前登录用户；发起请求时捕获，异步模型提交前复核。 */
  currentUserId: () => string | null;
}

const defaultDependencies: CreativeRequestDependencies = {
  getStore: getLocalContentStore,
  newId: newLocalId,
  now: () => new Date().toISOString(),
  submitRuntimeTask: submitLocalRuntimeTask,
  currentUserId: getCurrentUserId,
  extractVideoFrames,
  canvasRequest: handleCanvasRequest,
  taskRequest: handleTaskRequest,
  readStepMethod,
  readSkillText,
};

/**
 * 创建可注入的衍生创作本地处理器。
 * @param dependencies 存储、ID、时钟和无历史模型任务边界
 * @returns 与总分流兼容的本地处理器
 */
export const createCreativeRequestHandler = (
  dependencies: CreativeRequestDependencies = defaultDependencies,
): LocalContentHandler => {
  return async (request) => {
    const userId = dependencies.currentUserId();
    if (!userId) throw new LocalContentError("请先登录后使用创作功能", 401, 59003);
    const assertSameUser = () => {
      if (dependencies.currentUserId() !== userId) {
        throw new LocalContentError("登录账号已变化，已停止本次创作计算，请重新提交", 401, 59003);
      }
    };
    const creativeDependencies: CreativeRouteDependencies = {
      ...dependencies,
      submitRuntimeTask: (task, signal) => {
        assertSameUser();
        return dependencies.submitRuntimeTask(task, signal, userId);
      },
      readStepMethod: (stepKey) => {
        assertSameUser();
        return dependencies.readStepMethod
          ? dependencies.readStepMethod(stepKey)
          : Promise.resolve(undefined);
      },
      readSkillText: (name) => {
        assertSameUser();
        return dependencies.readSkillText
          ? dependencies.readSkillText(name)
          : Promise.resolve(undefined);
      },
    };
    return (
      (await handleDramaRequest(creativeDependencies, request)) ??
      (await handleMarketingRequest(creativeDependencies, request)) ??
      (await handleStoryboardRequest(creativeDependencies, request))
    );
  };
};

/** 处理短剧、营销、分镜等衍生创作的本地读写。 */
export const handleCreativeRequest = createCreativeRequestHandler();
