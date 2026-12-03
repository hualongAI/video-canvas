import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

import { DataPanel } from "@/components/admin-ui/data-panel";
import { FilterSelect } from "@/components/admin-ui/filter-select";
import { ListPanel } from "@/components/admin-ui/list-panel";
import { Segmented } from "@/components/admin-ui/segmented";
import { StatCard } from "@/components/admin-ui/stat-card";

/** 清透面板的关键几项：半透明底、背景模糊、大圆角 */
const expectGlass = (html: string) => {
  expect(html).toContain("bg-chrome");
  expect(html).toContain("backdrop-blur-xl");
  expect(html).toContain("rounded-3xl");
};

describe("后台面板统一用清透外观", () => {
  test("表格卡片、主从列表、指标卡都是清透面板", () => {
    expectGlass(renderToStaticMarkup(<DataPanel />));
    expectGlass(renderToStaticMarkup(<ListPanel />));
    expectGlass(renderToStaticMarkup(<StatCard />));
  });

  test("分段选择是清透胶囊", () => {
    const html = renderToStaticMarkup(<Segmented />);
    expect(html).toContain("bg-chrome");
    expect(html).toContain("rounded-full");
  });

  test("后台分段选择和表格筛选使用同一档正文字号", () => {
    const segmented = renderToStaticMarkup(<Segmented />);
    const filter = renderToStaticMarkup(
      <FilterSelect value="" options={[["", "全部状态"]]} onValueChange={() => {}} />,
    );
    for (const html of [segmented, filter]) {
      expect(html).toMatch(/\btext-sm\b/);
      expect(html).not.toMatch(/\btext-xs\b/);
    }
  });
});

describe("后台与前台外壳各用一套配色", () => {
  const css = readFileSync(join(import.meta.dir, "../../../index.css"), "utf8");

  test("浅色下后台仍是米色、首页外壳是面板配色，两条规则分开写", () => {
    expect(css).toMatch(/:root\.admin-theme:not\(\.dark\) \{/);
    // 首页外壳的令牌同时挂在页面子树和 portal 根节点上（抽屉、弹窗拿得到同一套 teal）
    expect(css).toMatch(/:root:not\(\.dark\) :is\(\.home-theme, \.home-theme-portal\) \{/);
  });

  test("后台不再自己覆盖底色、卡片、描边这些中性色", () => {
    const admin = css.match(/\n\.admin-theme \{([^}]*)\}/)?.[1] ?? "";
    const dark = css.match(/\n\.dark\.admin-theme \{([^}]*)\}/)?.[1] ?? "";
    for (const block of [admin, dark]) {
      expect(block).not.toMatch(/--(background|card|border|muted|sidebar):/);
    }
  });
});
