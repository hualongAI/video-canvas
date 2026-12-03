import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import type {
  CreditsFaceView as CreditsFaceViewComponent,
  HualongBalanceErrorActions as HualongBalanceErrorActionsComponent,
  HualongBalanceFaceView as HualongBalanceFaceViewComponent,
} from "@/pages/canvas/chrome/top-right-bar";

let CreditsFaceView: typeof CreditsFaceViewComponent;
let HualongBalanceErrorActions: typeof HualongBalanceErrorActionsComponent;
let HualongBalanceFaceView: typeof HualongBalanceFaceViewComponent;

const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

beforeAll(async () => {
  const browserTarget = new EventTarget() as EventTarget & {
    matchMedia: () => {
      matches: boolean;
      addEventListener: () => void;
      removeEventListener: () => void;
    };
  };
  browserTarget.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: browserTarget,
  });
  ({ CreditsFaceView, HualongBalanceErrorActions, HualongBalanceFaceView } =
    await import("@/pages/canvas/chrome/top-right-bar"));
});

afterAll(() => {
  if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow);
  else delete (globalThis as { window?: unknown }).window;
});

describe("右上角计费入口", () => {
  test("画布积分模式保持原样", () => {
    const out = renderToStaticMarkup(
      <CreditsFaceView credits={{ available: 50 }} connection="connected" showPendingDot={false} />,
    );
    expect(out).toContain("lucide-sparkle");
    expect(out).not.toContain("华龙余额");
  });

  test("华龙计费模式显示美元余额、刷新和华龙充值入口，不再显示积分", () => {
    const out = renderToStaticMarkup(
      <HualongBalanceFaceView bound balance={12.34} loading={false} />,
    );
    expect(out).toContain("华龙余额");
    expect(out).toContain("$12.34");
    expect(out).not.toContain("✦");
    expect(out).not.toContain(">50<");
  });

  test("失效 Key 只提供 Key 管理，未绑定时只提供重新登录", () => {
    const revoked = renderToStaticMarkup(
      <HualongBalanceErrorActions
        kind="revoked"
        onManageKeys={() => undefined}
        onRelogin={() => undefined}
      />,
    );
    const missing = renderToStaticMarkup(
      <HualongBalanceErrorActions
        kind="missing"
        onManageKeys={() => undefined}
        onRelogin={() => undefined}
      />,
    );

    expect(revoked).toContain("管理 Key");
    expect(revoked).not.toContain("重新用华龙账号登录");
    expect(missing).toContain("重新用华龙账号登录");
    expect(missing).not.toContain("管理 Key");
  });
});
