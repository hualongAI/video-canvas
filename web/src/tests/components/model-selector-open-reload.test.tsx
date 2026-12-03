import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import type { createElement as CreateElement, useState as UseState } from "react";

import type { ModelInfo } from "@/api/model/type";
import type { ModelMenu as DramaModelMenuType } from "@/components/drama/video-model-menu";
import type { AgentModelPicker as AgentModelPickerType } from "@/components/drama/agent-model-picker";
import type { ModelMenu as HomeModelMenuType } from "@/components/home/composer-model";
import type { useBillingStore as UseBillingStore } from "@/store/billing";
import type { useHualongCredentialsStore as UseHualongCredentialsStore } from "@/store/credentials";
import type { useModelsStore as UseModelsStore } from "@/store/models";
import service from "@/utils/requests/service";
import { currentSessionScope } from "@/utils/storage/user-id";

import { installDom, type DomEnv } from "../helpers/dom";

const model = (key: string, kind = "image"): ModelInfo =>
  ({
    key,
    kind,
    label: key,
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

describe("模型选择器打开时刷新", () => {
  let env: DomEnv;
  let createElement: typeof CreateElement;
  let DramaModelMenu: typeof DramaModelMenuType;
  let AgentModelPicker: typeof AgentModelPickerType;
  let HomeModelMenu: typeof HomeModelMenuType;
  let useState: typeof UseState;
  let useBillingStore: typeof UseBillingStore;
  let useModelsStore: typeof UseModelsStore;
  let useHualongCredentialsStore: typeof UseHualongCredentialsStore;
  let get: ReturnType<typeof spyOn>;

  beforeAll(async () => {
    env = await installDom();
    ({ createElement, useState } = await import("react"));
    ({ ModelMenu: DramaModelMenu } = await import("@/components/drama/video-model-menu"));
    ({ AgentModelPicker } = await import("@/components/drama/agent-model-picker"));
    ({ ModelMenu: HomeModelMenu } = await import("@/components/home/composer-model"));
    ({ useBillingStore } = await import("@/store/billing"));
    ({ useModelsStore } = await import("@/store/models"));
    ({ useHualongCredentialsStore } = await import("@/store/credentials"));
  });

  beforeEach(() => {
    useBillingStore.setState({ configStatus: "ready", hualongBillingEnabled: true });
    useModelsStore.getState().clear();
    useHualongCredentialsStore.setState({
      status: "ready",
      sessionKey: currentSessionScope(),
      view: {
        credentials: [
          {
            id: "image-key",
            name: "图片",
            maskedKey: "sk-****mage",
            groupIds: ["25"],
            groupNames: ["生图"],
            usages: ["image"],
            defaultFor: ["image"],
          },
          {
            id: "text-key",
            name: "文字",
            maskedKey: "sk-****text",
            groupIds: ["1"],
            groupNames: ["文字"],
            usages: ["text"],
            defaultFor: ["text"],
          },
        ],
        defaults: { image: "image-key", video: null, text: "text-key" },
      },
    });
    get = spyOn(service, "get").mockImplementation((async (_url, params: { kind: string }) => [
      model(`${params.kind}-model`, params.kind),
    ]) as never);
  });

  afterEach(() => {
    get.mockRestore();
    useModelsStore.getState().clear();
    useHualongCredentialsStore.setState({ view: null, status: "idle" });
    useBillingStore.setState({ configStatus: "idle", hualongBillingEnabled: false });
  });

  afterAll(() => env.restore());

  test("短剧图片菜单打开时按图片用途 Key 刷新", async () => {
    const view = await env.mount(
      createElement(DramaModelMenu, {
        kind: "image",
        kindName: "图片",
        models: [model("image-a")],
        loading: false,
        model: model("image-a"),
        onPick: () => {},
      }),
    );

    await env.click(view.container.querySelector("button"));
    await env.flush();

    expect(get).toHaveBeenCalledWith("/models", {
      kind: "image",
      credential_id: "image-key",
    });
    await view.unmount();
  });

  test("首页模型菜单刷新时保持打开并显示进行中状态", async () => {
    const initial = model("image-a");
    function Probe() {
      const [refreshing, setRefreshing] = useState(false);
      return createElement(HomeModelMenu, {
        models: refreshing ? [] : [initial],
        status: refreshing ? "loading" : "ready",
        value: refreshing ? undefined : initial,
        onChange: () => {},
        onOpen: () => setRefreshing(true),
      });
    }
    const view = await env.mount(createElement(Probe));

    await env.click(view.container.querySelector("button"));
    await env.flush();

    expect(env.win.document.body.textContent).toContain("正在刷新可用模型…");
    expect(view.container.querySelector("button")?.getAttribute("data-popup-open")).not.toBeNull();
    await view.unmount();
  });

  test("短剧 Agent 菜单每次打开按文字用途 Key 刷新", async () => {
    const view = await env.mount(
      createElement(AgentModelPicker, {
        value: "",
        onChange: () => {},
      }),
    );
    await env.flush();
    expect(get).toHaveBeenCalledTimes(1);

    const trigger = view.container.querySelector("button");
    await env.click(trigger);
    await env.flush();

    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenLastCalledWith("/models", {
      kind: "agent",
      credential_id: "text-key",
    });

    await env.click(trigger);
    await env.flush();
    await env.click(trigger);
    await env.flush();
    expect(get).toHaveBeenCalledTimes(3);
    await view.unmount();
  });

  test("计费配置和当前账号 Key 加载完成前不请求模型", async () => {
    useBillingStore.setState({ configStatus: "loading", hualongBillingEnabled: true });
    useHualongCredentialsStore.setState({ view: null, status: "loading", sessionKey: null });

    const view = await env.mount(
      createElement(AgentModelPicker, {
        value: "",
        onChange: () => {},
      }),
    );
    await env.flush();

    expect(get).not.toHaveBeenCalled();

    await env.act(async () => {
      useBillingStore.setState({ configStatus: "ready", hualongBillingEnabled: true });
      useHualongCredentialsStore.setState({
        status: "ready",
        sessionKey: currentSessionScope(),
        view: {
          credentials: [
            {
              id: "text-key",
              name: "文字",
              maskedKey: "sk-****text",
              groupIds: ["1"],
              groupNames: ["文字"],
              usages: ["text"],
              defaultFor: ["text"],
            },
          ],
          defaults: { image: null, video: null, text: "text-key" },
        },
      });
    });
    await env.flush();

    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(
      "/models",
      {
        kind: "agent",
        credential_id: "text-key",
      },
      { silent: true },
    );
    await view.unmount();
  });

  test("打开时刷新失败后不再把旧用途模型显示为可用", async () => {
    get
      .mockImplementationOnce(async () => [model("old-agent", "agent")] as never)
      .mockRejectedValueOnce(new Error("models unavailable"));
    const view = await env.mount(
      createElement(AgentModelPicker, {
        value: "",
        onChange: () => {},
      }),
    );
    await env.flush();
    expect(view.container.textContent).toContain("old-agent");

    await env.click(view.container.querySelector("button"));
    await env.flush();

    expect(env.win.document.body.textContent).not.toContain("old-agent");
    expect(env.win.document.body.textContent).toContain("暂无可用的 Agent 模型");
    expect(useModelsStore.getState().byKind.agent).toEqual({
      status: "error",
      models: [],
      loadedAt: 0,
    });
    await view.unmount();
  });
});
