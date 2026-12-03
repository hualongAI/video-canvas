import service from "@/utils/requests/service";
import type { RequestExtraConfig } from "@/utils/requests/service";
import type { ModelInfo } from "./type";

/**
 * 获取模型清单；后端缺失的 capabilities 子项补成空值，下游可以放心遍历
 * @param kind 模型类型
 * @param credentialId 当前用途选中的华龙凭据；不传时由后端使用当前默认值
 * @param options 请求配置；后台预加载可静默处理失败
 * @returns 模型列表
 */
export const getModels = async (
  kind: string,
  credentialId?: string,
  options?: RequestExtraConfig,
): Promise<ModelInfo[]> => {
  const params = {
    kind,
    ...(credentialId ? { credential_id: credentialId } : {}),
  };
  const list = options
    ? await service.get<ModelInfo[] | null>("/models", params, options)
    : await service.get<ModelInfo[] | null>("/models", params);
  return (list ?? []).map((item) => ({
    ...item,
    capabilities: {
      ...item.capabilities,
      refs: item.capabilities?.refs ?? {
        image: { on: false, max: 0, max_mb: 0 },
        video: { on: false, max: 0, max_mb: 0 },
        audio: { on: false, max: 0, max_mb: 0 },
      },
      prompt: item.capabilities?.prompt ?? { max_length: 20000 },
    },
  }));
};
