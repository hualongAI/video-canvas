import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { Logo } from "@/components/brand/logo";

/** 华龙品牌替换后：Logo 是主站同款品牌图（public/logo-hualong.jpg），不再是「流光」SVG。 */
describe("Logo 华龙品牌图", () => {
  test("渲染品牌图，尺寸跟随 size", () => {
    const out = renderToStaticMarkup(<Logo size={32} />);
    expect(out).toContain('data-slot="logo"');
    expect(out).toContain('src="/logo-hualong.jpg"');
    expect(out).toContain('width="32"');
    expect(out).toContain('height="32"');
    expect(out).toContain('alt="华龙"');
  });

  test("bright 与 animated 兼容保留：animated 打标，不崩", () => {
    const out = renderToStaticMarkup(<Logo size={44} animated bright />);
    expect(out).toContain('data-animated="true"');
    expect(out).toContain('data-slot="logo"');
  });

  test("不再有旧 SVG 笔画", () => {
    const out = renderToStaticMarkup(<Logo size={32} />);
    expect(out).not.toContain("<path");
    expect(out).not.toContain("var(--beam)");
  });
});
