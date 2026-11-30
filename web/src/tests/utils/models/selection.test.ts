import { describe, expect, test } from "bun:test";

import { selectModelByKey } from "@/utils/models/selection";

type TestModel = {
  /** 模型 key */
  key: string;
};

const models: TestModel[] = [{ key: "new-model" }];

describe("选中模型解析", () => {
  test("没有选过模型时才使用清单第一项", () => {
    expect(selectModelByKey(models, undefined, (model) => model.key)).toEqual({
      key: "new-model",
    });
  });

  test("原模型仍可用时严格沿用", () => {
    expect(
      selectModelByKey([{ key: "old-model" }, ...models], "old-model", (model) => model.key),
    ).toEqual({ key: "old-model" });
  });

  test("原模型已不可用时返回空，禁止静默换成其它模型", () => {
    expect(selectModelByKey(models, "old-model", (model) => model.key)).toBeUndefined();
  });
});
