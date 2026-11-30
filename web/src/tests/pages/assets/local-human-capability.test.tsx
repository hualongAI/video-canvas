import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { HumansView } from "@/pages/assets/humans-view";

describe("本地模式真人库", () => {
  test("直接打开真人库时说明备案不支持，不显示可操作库", () => {
    const html = renderToStaticMarkup(<HumansView />);
    expect(html).toContain("本地存储模式不支持真人库备案");
    expect(html).toContain("图片只保存在当前设备");
    expect(html).not.toContain("按状态筛选");
    expect(html).not.toContain("加入真人库");
  });
});
