import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { Capabilities, GenerationOp } from "@/api/model/type";
import { MoreParams, ParamChips, type ComposerParamPlan } from "@/components/home/composer-params";
import { installDom, type DomEnv } from "@/tests/helpers/dom";
import type { ParamEntry } from "@/utils/tasks/capabilities";

const caps: Capabilities = {
  ops: ["t2v", "i2v"],
  refs: {
    image: { on: true, max: 1, max_mb: 20 },
    video: { on: false, max: 0, max_mb: 0 },
    audio: { on: false, max: 0, max_mb: 0 },
  },
  prompt: { max_length: 4000 },
  params: {
    aspect_ratio: {
      type: "enum",
      label: "比例",
      open: true,
      options: ["16:9", "9:16"],
      default: "16:9",
      allowed_when: [{ when: { op: "t2v" }, allowed: ["16:9"], message: "文生只支持 16:9" }],
    },
    duration: {
      type: "number",
      label: "时长",
      open: true,
      min: 4,
      max: 10,
      options: [5, 8, 10],
      default: 5,
      unit: "秒",
      allowed_when: [{ when: { op: "t2v" }, allowed: [5, 8], message: "文生最长 8 秒" }],
    },
  },
};

const ratio: ParamEntry = { ...caps.params!.aspect_ratio, name: "aspect_ratio" };
const duration: ParamEntry = { ...caps.params!.duration, name: "duration" };

const plan = (op: GenerationOp): ComposerParamPlan => ({
  visible: [ratio, duration],
  chips: [ratio],
  more: [duration],
  ops: ["t2v", "i2v"],
  op,
  showOps: true,
  hasMore: true,
});

describe("首页参数条 allowed_when", () => {
  let dom: DomEnv;
  beforeAll(async () => {
    dom = await installDom();
  });
  afterAll(() => dom.restore());

  test("更多参数区把当前 op 传给控件，过滤比例与离散数字选项", () => {
    const html = renderToStaticMarkup(
      <MoreParams
        caps={caps}
        plan={{ ...plan("t2v"), chips: [], more: [ratio, duration] }}
        params={{}}
        hasRefs={false}
        onChange={() => {}}
      />,
    );
    expect(html).toContain(">16:9<");
    expect(html).not.toContain(">9:16<");
    expect(html).toContain("5秒");
    expect(html).toContain("8秒");
    expect(html).not.toContain("10秒");
  });

  test("底栏 chip 弹层把当前 op 传给 ParamRow，比例网格只显示允许项", async () => {
    const mounted = await dom.mount(
      <ParamChips caps={caps} chips={[ratio]} params={{}} op="t2v" onChange={() => {}} />,
    );
    try {
      const trigger = mounted.container.querySelector('button[aria-label^="比例"]');
      await dom.click(trigger);
      await dom.flush();
      const panel = dom.win.document.body.querySelector('[data-slot="popover-content"]');
      expect(panel?.textContent).toContain("16:9");
      expect(panel?.textContent).not.toContain("9:16");
    } finally {
      await mounted.unmount();
    }
  });
});
