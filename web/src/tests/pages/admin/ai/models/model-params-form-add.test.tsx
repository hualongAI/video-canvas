import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { useState } from "react";

import type { ModelParamsForm as ModelParamsFormType } from "@/pages/admin/ai/models/model-params-form";
import { defaultCapabilities } from "@/utils/admin/model-template";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

let ModelParamsForm: typeof ModelParamsFormType;

/** 用真实 state 驱动表单，方便断言 onChange 回传的模型正文 */
function Harness({ initial }: { initial: Record<string, unknown> }) {
  const [body, setBody] = useState(initial);
  return (
    <>
      <ModelParamsForm
        body={body}
        issues={[]}
        warnings={[]}
        onChange={(mutate) =>
          setBody((prev) => {
            const next = mutate(prev);
            return next ?? prev;
          })
        }
      />
      <pre data-testid="body">{JSON.stringify(body)}</pre>
    </>
  );
}

describe("ModelParamsForm 新增参数", () => {
  let dom: DomEnv;

  beforeAll(async () => {
    dom = await installDom();
    ModelParamsForm = (await import("@/pages/admin/ai/models/model-params-form")).ModelParamsForm;
  });
  afterAll(() => dom.restore());

  const initial = (params: Record<string, unknown> = {}): Record<string, unknown> => ({
    kind: "video",
    capabilities: { ...defaultCapabilities("video"), params },
  });
  const readBody = (container: HTMLElement) =>
    JSON.parse(container.querySelector('[data-testid="body"]')?.textContent ?? "{}") as {
      capabilities: { params: Record<string, unknown> };
    };
  const addButton = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("新增参数"),
    );

  test("空参数下选择类型新增，立即出现且可编辑、排序、删除", async () => {
    const mounted = await dom.mount(<Harness initial={initial()} />);
    try {
      const { container } = mounted;
      const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="新参数名"]');
      expect(nameInput).not.toBeNull();
      await dom.type(nameInput, "quality");
      await dom.click(container.querySelector('[aria-label="数字 number"]'));
      await dom.click(addButton(container));

      expect(readBody(container).capabilities.params).toEqual({
        quality: {
          type: "number",
          label: "quality",
          open: true,
          min: 0,
          max: 10,
          step: 1,
          default: 0,
        },
      });
      expect(container.querySelector("code")?.textContent).toBe("quality");

      const labelInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="quality 的展示名"]',
      );
      await dom.type(labelInput, "画质");
      expect(readBody(container).capabilities.params.quality).toMatchObject({ label: "画质" });

      const newInput = container.querySelector<HTMLInputElement>('input[aria-label="新参数名"]');
      await dom.type(newInput, "mode");
      await dom.click(container.querySelector('[aria-label="枚举 enum"]'));
      await dom.click(addButton(container));
      expect(Object.keys(readBody(container).capabilities.params)).toEqual(["quality", "mode"]);

      const rows = container.querySelectorAll('[aria-label="上移"]');
      await dom.click(rows[rows.length - 1]);
      expect(Object.keys(readBody(container).capabilities.params)).toEqual(["mode", "quality"]);

      await dom.click(container.querySelector('[aria-label="删除参数 quality"]'));
      expect(Object.keys(readBody(container).capabilities.params)).toEqual(["mode"]);
    } finally {
      await mounted.unmount();
    }
  });

  test("非法、保留和重名参数显示原因且不写入 params", async () => {
    const mounted = await dom.mount(<Harness initial={initial()} />);
    try {
      const { container } = mounted;
      const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="新参数名"]');

      await dom.click(addButton(container));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("请输入");

      await dom.type(nameInput, "Bad");
      await dom.click(addButton(container));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("小写字母开头");

      await dom.type(nameInput, "prompt");
      await dom.click(addButton(container));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("保留键");

      expect(readBody(container).capabilities.params).toEqual({});

      await dom.type(nameInput, "quality");
      await dom.click(addButton(container));
      await dom.type(nameInput, "quality");
      await dom.click(addButton(container));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("已存在");
      expect(Object.keys(readBody(container).capabilities.params)).toEqual(["quality"]);
    } finally {
      await mounted.unmount();
    }
  });

  test("新增文本参数后保存结构保留 string 字段，并可编辑默认值与展示名", async () => {
    const mounted = await dom.mount(<Harness initial={initial()} />);
    try {
      const { container } = mounted;
      const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="新参数名"]');
      await dom.type(nameInput, "style_note");
      await dom.click(container.querySelector('[aria-label="文本 string"]'));
      await dom.click(addButton(container));

      expect(readBody(container).capabilities.params.style_note).toEqual({
        type: "string",
        label: "style_note",
        open: true,
        default: "",
      });

      const defaultInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="style_note默认值"]',
      );
      await dom.type(defaultInput, "电影感");
      const labelInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="style_note 的展示名"]',
      );
      await dom.type(labelInput, "风格说明");

      expect(readBody(container).capabilities.params.style_note).toEqual({
        type: "string",
        label: "风格说明",
        open: true,
        default: "电影感",
      });

      await dom.type(defaultInput, "");
      expect(readBody(container).capabilities.params.style_note).toEqual({
        type: "string",
        label: "风格说明",
        open: true,
        default: "",
      });
      expect(container.textContent).toContain("文本");
    } finally {
      await mounted.unmount();
    }
  });

  test("number 离散选项可查看、增删，编辑 min/max 时保留，默认值不匹配时提示", async () => {
    const initialBody = initial({
      duration: {
        type: "number",
        label: "时长",
        open: true,
        min: 5,
        max: 10,
        step: 1,
        default: 8,
        options: [5, 8, 10],
      },
    });
    const mounted = await dom.mount(<Harness initial={initialBody} />);
    try {
      const { container } = mounted;
      const readParam = () =>
        readBody(container).capabilities.params.duration as {
          min?: number;
          max?: number;
          default?: number;
          options?: number[];
        };
      expect(container.textContent).toContain("离散选项");
      expect(container.querySelector('[aria-label="删除离散选项 5"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="删除离散选项 8"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="删除离散选项 10"]')).not.toBeNull();

      const minInput = container.querySelector<HTMLInputElement>('input[aria-label="时长最小"]');
      await dom.type(minInput, "6");
      expect(readParam().min).toBe(6);
      expect(readParam().options).toEqual([5, 8, 10]);

      await dom.click(container.querySelector('[aria-label="删除离散选项 5"]'));
      expect(readParam().options).toEqual([8, 10]);
      expect(readParam().default).toBe(8);

      const addInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="添加离散选项"]',
      );
      await dom.type(addInput, "9");
      await dom.act(async () => {
        addInput.dispatchEvent(
          new dom.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
      });
      expect(readParam().options).toEqual([8, 10, 9]);

      await dom.click(container.querySelector('[aria-label="设 10 为默认值"]'));
      expect(readParam().default).toBe(10);
      const defaultInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="时长默认"]',
      );
      await dom.type(defaultInput, "7");
      expect(readParam().default).toBe(7);
      expect(container.textContent).toContain("默认值必须是离散选项之一");
    } finally {
      await mounted.unmount();
    }
  });
});
