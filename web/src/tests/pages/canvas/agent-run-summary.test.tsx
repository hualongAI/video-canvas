import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ChangesPanel } from "@/pages/canvas/agent/run-summary";

describe("本地模式 Agent 改动摘要", () => {
  test("撤销暂不支持：按钮禁用并说明原因，仍保留定位能力", () => {
    let undoCalls = 0;
    const changes = {
      item: { runId: "r1", created: ["n1"], updated: [], deleted: [] },
      open: true,
      setOpen: () => {},
      pending: false,
      skipped: 0,
      undone: false,
      rows: [{ id: "n1", sign: "+", tone: "add", what: "文本" }],
      touched: ["n1"],
      labelOf: () => "节点一",
      undo: async () => {
        undoCalls += 1;
        return null;
      },
      locate: () => {},
      locateAll: () => {},
    } as never;
    const html = renderToStaticMarkup(<ChangesPanel changes={changes} />);
    expect(html).toContain("撤销暂不支持");
    expect(html).toContain("本地存储模式暂不支持撤销本轮");
    expect(html).toContain("全部定位");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*撤销暂不支持/s);
    expect(undoCalls).toBe(0);
  });
});
