import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ModelMenu } from "@/components/home/composer-model";
import type { ModelInfo } from "@/api/model/type";

const model = (key: string, label: string) =>
  ({
    key,
    label,
    kind: "image",
    pricing: { billing: "per_call", unit: 1 },
    capabilities: {
      refs: {
        image: { on: false, max: 0, max_mb: 0 },
        video: { on: false, max: 0, max_mb: 0 },
        audio: { on: false, max: 0, max_mb: 0 },
      },
      prompt: { max_length: 4000 },
    },
  }) as ModelInfo;

describe("输入卡片的模型下拉", () => {
  test("历史模型下线时明确提示并允许重新选择，不显示成第一个模型", () => {
    const html = renderToStaticMarkup(
      <ModelMenu
        models={[model("new-model", "新模型")]}
        status="ready"
        value={undefined}
        unavailableLabel="原模型已不可用"
        onChange={() => {}}
      />,
    );

    expect(html).toContain("原模型已不可用");
    expect(html).not.toContain(">新模型<");
  });
});
