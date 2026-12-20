import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type {
  MemoryRouter as MemoryRouterType,
  Route as RouteType,
  Routes as RoutesType,
  useLocation as UseLocationType,
} from "react-router";

import type { BackendHualongSelectionDto } from "@/api/auth/type";
import type {
  HualongCallback as HualongCallbackType,
  HualongSelectionPanel as HualongSelectionPanelType,
} from "@/pages/login/hualong-callback";
import { useHualongCredentialsStore } from "@/store/credentials";
import { useMeStore } from "@/store/me";
import { useModelsStore } from "@/store/models";
import { saveHualongReturnPath } from "@/utils/auth/hualong-return-path";
import { installDom, type DomEnv } from "@/tests/helpers/dom";
import service from "@/utils/requests/service";

let dom: DomEnv;
let HualongCallback: typeof HualongCallbackType;
let HualongSelectionPanel: typeof HualongSelectionPanelType;
let MemoryRouter: typeof MemoryRouterType;
let Route: typeof RouteType;
let Routes: typeof RoutesType;
let useLocation: typeof UseLocationType;

beforeAll(async () => {
  dom = await installDom();
  ({ HualongCallback, HualongSelectionPanel } = await import("@/pages/login/hualong-callback"));
  ({ MemoryRouter, Route, Routes, useLocation } = await import("react-router"));
});

afterAll(() => dom.restore());

const rawSelection = (
  patch: Partial<BackendHualongSelectionDto> = {},
): BackendHualongSelectionDto => ({
  user: {
    id: 42,
    email: "owner@example.com",
    username: "华龙用户",
    role: "admin",
  },
  usage: "image",
  link_mode: false,
  key_options: {
    api_keys: [
      {
        id: 7,
        name: "画布专用",
        masked_key: "sk-hualong••••••••1234",
        group_ids: [3, 5],
        group_names: ["画布分组", "视频分组"],
      },
    ],
    groups: [
      { id: 3, name: "画布分组" },
      { id: 5, name: "视频分组" },
    ],
  },
  expires_at: Math.floor(Date.now() / 1000) + 300,
  ...patch,
});

let post: ReturnType<typeof spyOn>;
let get: ReturnType<typeof spyOn>;
let fetchMe: ReturnType<typeof spyOn> | undefined;

/** 验证授权完成后既回到个人中心，也保留统一 Key 配置页签。 */
function ProfileLocation() {
  const location = useLocation();
  return <div data-testid="profile">个人中心{location.search}</div>;
}

const mountCallback = async (path = "/login/hualong?code=one-time&state=state-1") =>
  dom.mount(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login/hualong" element={<HualongCallback />} />
        <Route path="/" element={<div data-testid="home">首页</div>} />
        <Route path="/profile" element={<ProfileLocation />} />
      </Routes>
    </MemoryRouter>,
  );

const buttonWithText = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find(
    (button) => (button.textContent ?? "").trim() === text,
  );

describe("华龙 Key 选择回调", () => {
  afterEach(() => {
    post?.mockRestore();
    get?.mockRestore();
    fetchMe?.mockRestore();
    fetchMe = undefined;
    useHualongCredentialsStore.getState().clear();
    useModelsStore.setState({ byKind: {} });
    dom.win.localStorage.clear();
    dom.win.sessionStorage.clear();
  });

  test("多分组字段优先，旧单值分组继续兼容", async () => {
    const { mapHualongSelection } = await import("@/api/auth");
    const multi = mapHualongSelection(rawSelection());
    expect(multi.keyOptions.apiKeys[0].groupNames).toEqual(["画布分组", "视频分组"]);

    const fallback = rawSelection();
    fallback.key_options.api_keys = [
      {
        id: 8,
        name: "旧 Key",
        masked_key: "sk-old••••0001",
        group_id: 9,
        group_name: "旧分组",
      },
    ];
    const mappedFallback = mapHualongSelection(fallback);
    expect(mappedFallback.keyOptions.apiKeys[0].groupIds).toEqual(["9"]);
    expect(mappedFallback.keyOptions.apiKeys[0].groupNames).toEqual(["旧分组"]);
  });

  test("旧后端 selection 没有 usage 时继续兼容视频用途", async () => {
    const { mapHualongSelection } = await import("@/api/auth");
    const legacy = rawSelection();
    delete (legacy as Partial<BackendHualongSelectionDto>).usage;

    expect(mapHualongSelection(legacy).usage).toBe("video");
  });

  test("普通回调自动跳过 Key，写入新会话并进入首页", async () => {
    fetchMe = spyOn(useMeStore.getState(), "fetchMe").mockResolvedValue(true);
    get = spyOn(service, "get").mockImplementation((async (url: string) => {
      if (url === "/me/hualong/credentials") {
        return { credentials: [], defaults: { image: null, video: null, text: null } };
      }
      throw new Error(`unexpected GET ${url}`);
    }) as never);
    post = spyOn(service, "post").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/callback") return rawSelection();
      if (url === "/auth/hualong/selection/complete") {
        return {
          token: "canvas-session",
          expire_at: 2_000_000_000,
          role: "admin",
          link_mode: false,
        };
      }
      throw new Error(`unexpected POST ${url}`);
    }) as never);

    const mounted = await mountCallback();
    await dom.flush();

    expect(post).toHaveBeenCalledWith("/auth/hualong/selection/complete", {
      usage: "image",
      skip: true,
    });
    expect(buttonWithText(mounted.container, "确认使用")).toBeUndefined();
    expect(mounted.container.textContent).not.toContain("画布专用");
    expect(mounted.container.textContent).toContain("首页");
    expect(dom.win.localStorage.getItem("video_design_token")).toBe("canvas-session");
    expect(JSON.stringify({ ...dom.win.localStorage })).not.toContain("satellite-access");
    expect(get).not.toHaveBeenCalledWith("/models", { kind: "image" });

    await mounted.unmount();
  });

  test("没有待兑换参数时通过 GET 恢复待选状态并继续普通登录", async () => {
    fetchMe = spyOn(useMeStore.getState(), "fetchMe").mockResolvedValue(true);
    get = spyOn(service, "get").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/selection") return rawSelection();
      if (url === "/me/hualong/credentials") {
        return { credentials: [], defaults: { image: null, video: null, text: null } };
      }
      throw new Error(`unexpected GET ${url}`);
    }) as never);
    post = spyOn(service, "post").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/selection/complete") {
        return {
          token: "restored-session",
          expire_at: 2_000_000_000,
          role: "admin",
          link_mode: false,
        };
      }
      throw new Error(`unexpected POST ${url}`);
    }) as never);

    const mounted = await mountCallback("/login/hualong");
    await dom.flush();

    expect(get).toHaveBeenCalledWith("/auth/hualong/selection");
    expect(post).toHaveBeenCalledWith("/auth/hualong/selection/complete", {
      usage: "image",
      skip: true,
    });
    expect(mounted.container.textContent).toContain("首页");
    expect(dom.win.localStorage.getItem("video_design_token")).toBe("restored-session");

    await mounted.unmount();
  });

  test("普通登录即使已有候选 Key 也只提交 skip，不提交 api_key_id", async () => {
    useModelsStore.setState({
      byKind: {
        image: { status: "ready", models: [], loadedAt: Date.now() },
      },
    });
    fetchMe = spyOn(useMeStore.getState(), "fetchMe").mockResolvedValue(true);
    get = spyOn(service, "get").mockImplementation((async (url: string) => {
      if (url === "/me/hualong/credentials") {
        return { credentials: [], defaults: { image: null, video: null, text: null } };
      }
      throw new Error(`unexpected GET ${url}`);
    }) as never);
    post = spyOn(service, "post").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/callback") return rawSelection();
      if (url === "/auth/hualong/selection/complete") {
        return {
          token: "canvas-session",
          expire_at: 2_000_000_000,
          role: "admin",
          link_mode: false,
        };
      }
      throw new Error(`unexpected POST ${url}`);
    }) as never);

    const mounted = await mountCallback();
    await dom.flush();

    expect(post).toHaveBeenCalledWith("/auth/hualong/selection/complete", {
      usage: "image",
      skip: true,
    });
    expect(get).not.toHaveBeenCalledWith("/models", { kind: "image" });
    expect(dom.win.localStorage.getItem("video_design_token")).toBe("canvas-session");
    expect(mounted.container.textContent).toContain("首页");

    await mounted.unmount();
  });

  test("普通登录回到授权前保存的站内页面", async () => {
    saveHualongReturnPath("/profile?tab=keys");
    fetchMe = spyOn(useMeStore.getState(), "fetchMe").mockResolvedValue(true);
    get = spyOn(service, "get").mockImplementation((async (url: string) => {
      if (url === "/me/hualong/credentials") {
        return { credentials: [], defaults: { image: null, video: null, text: null } };
      }
      throw new Error(`unexpected GET ${url}`);
    }) as never);
    post = spyOn(service, "post").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/callback") return rawSelection();
      if (url === "/auth/hualong/selection/complete") {
        return {
          token: "return-session",
          expire_at: 2_000_000_000,
          role: "admin",
          link_mode: false,
        };
      }
      throw new Error(`unexpected POST ${url}`);
    }) as never);

    const mounted = await mountCallback();
    await dom.flush();

    expect(mounted.container.querySelector('[data-testid="profile"]')?.textContent).toBe(
      "个人中心?tab=keys",
    );

    await mounted.unmount();
  });

  test("自动创建模式提交 group_id", async () => {
    const completed: unknown[] = [];
    const mounted = await dom.mount(
      <HualongSelectionPanel
        selection={{
          user: {
            id: "42",
            email: "owner@example.com",
            username: "华龙用户",
            role: "admin",
          },
          linkMode: false,
          keyOptions: { apiKeys: [], groups: [{ id: "5", name: "视频分组" }] },
          usage: "video",
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        }}
        onConfirm={(choice, skip) => completed.push({ choice, skip })}
      />,
    );

    const createTab = mounted.container.querySelector('[role="tab"][aria-selected="true"]');
    expect(createTab?.textContent).toContain("自动创建");
    await dom.click(buttonWithText(mounted.container, "确认使用"));

    expect(completed).toEqual([{ choice: { groupId: "5" }, skip: false }]);
    await mounted.unmount();
  });

  test("绑定模式不覆盖已有画布会话", async () => {
    dom.win.localStorage.setItem("video_design_token", "existing-session");
    dom.win.localStorage.setItem("video_design_token_expire_at", "2000000000");
    dom.win.localStorage.setItem("video_design_role", "user");
    useModelsStore.setState({
      byKind: {
        video: { status: "ready", models: [], loadedAt: Date.now() },
      },
    });
    get = spyOn(service, "get").mockResolvedValue([] as never);
    post = spyOn(service, "post").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/callback") return rawSelection({ link_mode: true });
      if (url === "/auth/hualong/selection/complete") {
        return {
          token: "new-session",
          expire_at: 2_000_000_001,
          role: "admin",
          link_mode: true,
        };
      }
      throw new Error(`unexpected POST ${url}`);
    }) as never);

    const mounted = await mountCallback();
    await dom.flush();
    await dom.click(buttonWithText(mounted.container, "确认使用"));
    await dom.flush();

    expect(dom.win.localStorage.getItem("video_design_token")).toBe("existing-session");
    expect(dom.win.localStorage.getItem("video_design_role")).toBe("user");
    expect(get).toHaveBeenCalledWith("/me/hualong/credentials");
    expect(get).toHaveBeenCalledWith("/models", { kind: "image" });
    expect(mounted.container.querySelector('[data-testid="profile"]')?.textContent).toBe(
      "个人中心?tab=keys",
    );

    await mounted.unmount();
  });

  test("普通登录即使浏览器残留旧 token 也写入新会话", async () => {
    dom.win.localStorage.setItem("video_design_token", "stale-user-session");
    dom.win.localStorage.setItem("video_design_token_expire_at", "2000000000");
    dom.win.localStorage.setItem("video_design_role", "user");
    fetchMe = spyOn(useMeStore.getState(), "fetchMe").mockResolvedValue(true);
    get = spyOn(service, "get").mockResolvedValue([] as never);
    post = spyOn(service, "post").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/callback") return rawSelection({ link_mode: false });
      if (url === "/auth/hualong/selection/complete") {
        return {
          token: "fresh-user-session",
          expire_at: 2_000_000_002,
          role: "admin",
          link_mode: false,
        };
      }
      throw new Error(`unexpected POST ${url}`);
    }) as never);

    const mounted = await mountCallback();
    await dom.flush();

    expect(dom.win.localStorage.getItem("video_design_token")).toBe("fresh-user-session");
    expect(dom.win.localStorage.getItem("video_design_role")).toBe("admin");

    await mounted.unmount();
  });

  test("callback 与 complete 的 link_mode 不一致时以 completion 为准替换为普通登录", async () => {
    dom.win.localStorage.setItem("video_design_token", "stale-user-session");
    dom.win.localStorage.setItem("video_design_token_expire_at", "2000000000");
    dom.win.localStorage.setItem("video_design_role", "user");
    fetchMe = spyOn(useMeStore.getState(), "fetchMe").mockResolvedValue(true);
    get = spyOn(service, "get").mockResolvedValue([] as never);
    post = spyOn(service, "post").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/callback") return rawSelection({ link_mode: true });
      if (url === "/auth/hualong/selection/complete") {
        return {
          token: "server-login-session",
          expire_at: 2_000_000_003,
          role: "admin",
          link_mode: false,
        };
      }
      throw new Error(`unexpected POST ${url}`);
    }) as never);

    const mounted = await mountCallback();
    await dom.flush();
    await dom.click(buttonWithText(mounted.container, "确认使用"));
    await dom.flush();

    expect(dom.win.localStorage.getItem("video_design_token")).toBe("server-login-session");
    expect(dom.win.localStorage.getItem("video_design_role")).toBe("admin");
    expect(mounted.container.textContent).toContain("首页");

    await mounted.unmount();
  });

  test("普通回调即使 complete 误返回绑定模式也写入新会话", async () => {
    dom.win.localStorage.setItem("video_design_token", "existing-user-session");
    dom.win.localStorage.setItem("video_design_token_expire_at", "2000000000");
    dom.win.localStorage.setItem("video_design_role", "user");
    fetchMe = spyOn(useMeStore.getState(), "fetchMe").mockResolvedValue(true);
    get = spyOn(service, "get").mockResolvedValue([] as never);
    post = spyOn(service, "post").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/callback") return rawSelection({ link_mode: false });
      if (url === "/auth/hualong/selection/complete") {
        return {
          token: "unused-link-session",
          expire_at: 2_000_000_004,
          role: "super_admin",
          link_mode: true,
        };
      }
      throw new Error(`unexpected POST ${url}`);
    }) as never);

    const mounted = await mountCallback();
    await dom.flush();

    expect(dom.win.localStorage.getItem("video_design_token")).toBe("unused-link-session");
    expect(dom.win.localStorage.getItem("video_design_role")).toBe("super_admin");
    expect(mounted.container.textContent).toContain("首页");

    await mounted.unmount();
  });

  test("绑定期间旧 token 过期时保存 complete 返回的新会话", async () => {
    dom.win.localStorage.setItem("video_design_token", "expired-user-session");
    dom.win.localStorage.setItem("video_design_token_expire_at", "1");
    dom.win.localStorage.setItem("video_design_role", "user");
    fetchMe = spyOn(useMeStore.getState(), "fetchMe").mockResolvedValue(true);
    get = spyOn(service, "get").mockResolvedValue([] as never);
    post = spyOn(service, "post").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/callback") return rawSelection({ link_mode: true });
      if (url === "/auth/hualong/selection/complete") {
        return {
          token: "renewed-link-session",
          expire_at: 2_000_000_005,
          role: "admin",
          link_mode: true,
        };
      }
      throw new Error(`unexpected POST ${url}`);
    }) as never);

    const mounted = await mountCallback();
    await dom.flush();
    await dom.click(buttonWithText(mounted.container, "确认使用"));
    await dom.flush();

    expect(dom.win.localStorage.getItem("video_design_token")).toBe("renewed-link-session");
    expect(dom.win.localStorage.getItem("video_design_role")).toBe("admin");

    await mounted.unmount();
  });

  test("回调加载失败后显示可操作的重试按钮", async () => {
    let attempts = 0;
    let completes = 0;
    fetchMe = spyOn(useMeStore.getState(), "fetchMe").mockResolvedValue(true);
    get = spyOn(service, "get").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/selection") return rawSelection();
      if (url === "/me/hualong/credentials") {
        return { credentials: [], defaults: { image: null, video: null, text: null } };
      }
      throw new Error(`unexpected GET ${url}`);
    }) as never);
    post = spyOn(service, "post").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/callback") {
        attempts += 1;
        if (attempts === 1) throw new Error("network");
        return rawSelection();
      }
      if (url === "/auth/hualong/selection/complete") {
        completes += 1;
        return {
          token: "retry-session",
          expire_at: 2_000_000_000,
          role: "admin",
          link_mode: false,
        };
      }
      throw new Error(`unexpected POST ${url}`);
    }) as never);

    const mounted = await mountCallback();
    await dom.flush();

    expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain("重试");
    await dom.click(buttonWithText(mounted.container, "重试"));
    await dom.flush();

    expect(attempts).toBe(2);
    expect(completes).toBe(1);
    expect(mounted.container.textContent).toContain("首页");

    await mounted.unmount();
  });

  test("绑定模式完成选择失败后保留选择页并可用同一按钮重试", async () => {
    let completes = 0;
    dom.win.localStorage.setItem("video_design_token", "existing-session");
    dom.win.localStorage.setItem("video_design_token_expire_at", "2000000000");
    dom.win.localStorage.setItem("video_design_role", "user");
    fetchMe = spyOn(useMeStore.getState(), "fetchMe").mockResolvedValue(true);
    get = spyOn(service, "get").mockImplementation((async (url: string) => {
      if (url === "/me/hualong/credentials") {
        return { credentials: [], defaults: { image: null, video: null, text: null } };
      }
      if (url === "/models") return [];
      throw new Error(`unexpected GET ${url}`);
    }) as never);
    post = spyOn(service, "post").mockImplementation((async (url: string) => {
      if (url === "/auth/hualong/callback") return rawSelection({ link_mode: true });
      if (url === "/auth/hualong/selection/complete") {
        completes += 1;
        if (completes === 1) throw new Error("provision failed");
        return {
          token: "retry-session",
          expire_at: 2_000_000_000,
          role: "admin",
          link_mode: true,
        };
      }
      throw new Error(`unexpected POST ${url}`);
    }) as never);

    const mounted = await mountCallback();
    await dom.flush();
    await dom.click(buttonWithText(mounted.container, "确认使用"));
    await dom.flush();

    expect(mounted.container.textContent).toContain("未能完成 Key 选择，请重试");
    await dom.click(buttonWithText(mounted.container, "重试完成"));
    await dom.flush();

    expect(completes).toBe(2);
    expect(mounted.container.querySelector('[data-testid="profile"]')?.textContent).toBe(
      "个人中心?tab=keys",
    );

    await mounted.unmount();
  });

  test.each([false, true])(
    "complete 后刷新失败只重试刷新，保留完成后的正确入口（绑定=%s）",
    async (linkMode) => {
      let completes = 0;
      let meCalls = 0;
      useMeStore.setState({ me: null, status: "idle" });
      get = spyOn(service, "get").mockImplementation((async (url: string) => {
        if (url === "/me") {
          meCalls += 1;
          if (meCalls === 1) throw new Error("refresh failed");
          return {
            id: 42,
            username: "华龙用户",
            nickname: "",
            email: "owner@example.com",
            role: "admin",
            avatar_url: "",
            created_at: "2026-01-01T00:00:00Z",
            email_verified_at: null,
            hualong_bound: true,
          };
        }
        if (url === "/me/hualong/credentials") {
          return { credentials: [], defaults: { image: null, video: null, text: null } };
        }
        if (url === "/models") return [];
        throw new Error(`unexpected GET ${url}`);
      }) as never);
      post = spyOn(service, "post").mockImplementation((async (url: string) => {
        if (url === "/auth/hualong/callback") return rawSelection({ link_mode: linkMode });
        if (url === "/auth/hualong/selection/complete") {
          completes += 1;
          return {
            token: "completed-session",
            expire_at: 2_000_000_000,
            role: "admin",
            link_mode: linkMode,
          };
        }
        throw new Error(`unexpected POST ${url}`);
      }) as never);

      const mounted = await mountCallback();
      await dom.flush();
      if (linkMode) {
        await dom.click(buttonWithText(mounted.container, "确认使用"));
        await dom.flush();
      }

      expect(mounted.container.textContent).toContain(linkMode ? "华龙 Key 已更新" : "登录已完成");
      if (!linkMode) expect(buttonWithText(mounted.container, "确认使用")).toBeUndefined();
      expect(completes).toBe(1);

      await dom.click(buttonWithText(mounted.container, "重试刷新"));
      await dom.flush();

      expect(meCalls).toBe(2);
      expect(completes).toBe(1);
      expect(mounted.container.textContent).toContain(linkMode ? "个人中心?tab=keys" : "首页");

      await mounted.unmount();
      useMeStore.setState({ me: null, status: "idle" });
    },
  );

  test("提交期间锁定选择方式、Key 单选和确认避免选错", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const mounted = await dom.mount(
      <HualongSelectionPanel
        selection={{
          user: {
            id: "42",
            email: "owner@example.com",
            username: "华龙用户",
            role: "admin",
          },
          linkMode: false,
          keyOptions: {
            apiKeys: [
              {
                id: "7",
                name: "画布专用",
                maskedKey: "sk-hualong••••••••1234",
                groupIds: ["3"],
                groupNames: ["画布分组"],
              },
            ],
            groups: [{ id: "3", name: "画布分组" }],
          },
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        }}
        onConfirm={() => pending}
      />,
    );

    await dom.click(buttonWithText(mounted.container, "确认使用"));
    await dom.flush();

    const tabs = [...mounted.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const keys = [...mounted.container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(tabs.every((tab) => tab.disabled)).toBe(true);
    expect(keys.every((key) => key.disabled)).toBe(true);

    await dom.act(async () => finish());
    await mounted.unmount();
  });

  test("没有已有 Key 也没有自动创建分组时显示可返回的空态", async () => {
    const mounted = await dom.mount(
      <HualongSelectionPanel
        selection={{
          user: {
            id: "42",
            email: "owner@example.com",
            username: "华龙用户",
            role: "admin",
          },
          linkMode: false,
          keyOptions: { apiKeys: [], groups: [] },
          usage: "text",
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        }}
        onConfirm={() => {}}
      />,
    );

    expect(mounted.container.textContent).toContain("暂不设置 Key");
    expect(buttonWithText(mounted.container, "稍后设置")).toBeTruthy();
    expect(buttonWithText(mounted.container, "确认使用")).toBeUndefined();

    await mounted.unmount();
  });

  test("普通登录可跳过 Key，绑定模式不能跳过", async () => {
    const completed: unknown[] = [];
    const normal = await dom.mount(
      <HualongSelectionPanel
        selection={{
          user: { id: "42", email: "owner@example.com", username: "华龙用户", role: "admin" },
          linkMode: false,
          keyOptions: {
            apiKeys: [
              {
                id: "7",
                name: "画布专用",
                maskedKey: "sk-hualong••••••••1234",
                groupIds: ["3"],
                groupNames: ["画布分组"],
              },
            ],
            groups: [],
          },
          usage: "image",
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        }}
        onConfirm={(choice, skip) => completed.push({ choice, skip })}
      />,
    );

    await dom.click(buttonWithText(normal.container, "稍后设置"));
    expect(completed).toEqual([{ choice: null, skip: true }]);
    await normal.unmount();

    const linked = await dom.mount(
      <HualongSelectionPanel
        selection={{
          user: { id: "42", email: "owner@example.com", username: "华龙用户", role: "admin" },
          linkMode: true,
          keyOptions: {
            apiKeys: [
              {
                id: "7",
                name: "画布专用",
                maskedKey: "sk-hualong••••••••1234",
                groupIds: ["3"],
                groupNames: ["画布分组"],
              },
            ],
            groups: [],
          },
          usage: "image",
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        }}
        onConfirm={() => {}}
      />,
    );

    expect(buttonWithText(linked.container, "稍后配置")).toBeUndefined();
    await linked.unmount();
  });

  test("过期待选状态禁止确认并提示重新登录", async () => {
    const mounted = await dom.mount(
      <HualongSelectionPanel
        selection={{
          user: {
            id: "42",
            email: "owner@example.com",
            username: "华龙用户",
            role: "admin",
          },
          linkMode: false,
          keyOptions: {
            apiKeys: [
              {
                id: "7",
                name: "画布专用",
                maskedKey: "sk-hualong••••••••1234",
                groupIds: ["3", "5"],
                groupNames: ["画布分组", "视频分组"],
              },
            ],
            groups: [{ id: "3", name: "画布分组" }],
          },
          expiresAt: 1,
        }}
        onConfirm={() => {}}
        onRestart={() => {}}
        now={2_000}
      />,
    );

    expect(mounted.container.textContent).toContain("选择已过期");
    expect(buttonWithText(mounted.container, "确认使用")).toBeUndefined();
    expect(buttonWithText(mounted.container, "重新登录")).toBeTruthy();

    await mounted.unmount();
  });
});
