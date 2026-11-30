import { expect, test } from "bun:test";

import { installDom } from "@/tests/helpers/dom";

test("共享列表明示本地模式不支持，不读取云端共享列表", async () => {
  const dom = await installDom();
  const { SharedDramaList } = await import("@/pages/drama/shared-list");
  const view = await dom.mount(<SharedDramaList canvas keyword="" />);
  try {
    expect(view.container.textContent).toContain("本地存储模式不支持共享或交付");
    expect(view.container.querySelectorAll("a")).toHaveLength(0);
    expect(view.container.querySelector("button")).toBeNull();
  } finally {
    await view.unmount();
    dom.restore();
  }
});
