import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { useForegroundCredentialRefresh } from "@/hooks/use-foreground-credential-refresh";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

let dom: DomEnv;

beforeAll(async () => {
  dom = await installDom();
});

afterAll(() => dom.restore());

function Probe({ refresh }: { refresh: () => Promise<unknown> }) {
  useForegroundCredentialRefresh(refresh);
  return null;
}

describe("回前台刷新 hook", () => {
  test("focus 与 visibilitychange 同时到达时只刷新一次", async () => {
    let calls = 0;
    Object.defineProperty(dom.win.document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    const mounted = await dom.mount(
      <Probe
        refresh={async () => {
          calls += 1;
        }}
      />,
    );

    await dom.act(async () => {
      dom.win.dispatchEvent(new dom.win.Event("focus"));
      dom.win.document.dispatchEvent(new dom.win.Event("visibilitychange"));
    });
    await dom.flush();

    expect(calls).toBe(1);
    await mounted.unmount();
  });
});
