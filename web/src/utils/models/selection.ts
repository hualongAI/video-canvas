/**
 * 解析当前选中的模型。只有从未选过模型时才使用清单第一项；
 * 已经选过的 key 如果已不可用，返回 undefined，让调用方提示并阻止提交。
 * @param models 当前可用模型
 * @param selectedKey 已保存的模型 key
 * @param keyOf 从模型读取 key 的函数
 * @returns 严格匹配的模型、首次默认项或 undefined
 */
export function selectModelByKey<T>(
  models: readonly T[],
  selectedKey: string | null | undefined,
  keyOf: (model: T) => string,
): T | undefined {
  if (selectedKey) return models.find((model) => keyOf(model) === selectedKey);
  return models[0];
}
