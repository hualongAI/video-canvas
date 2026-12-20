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
import type {
  MemoryRouter as MemoryRouterType,
  Route as RouteType,
  Routes as RoutesType,
} from "react-router";

import { mapAuthConfig, type AuthConfig } from "@/api/auth";
import type { Login as LoginType } from "@/pages/login";
import { HUALONG_RETURN_PATH_STORAGE_KEY } from "@/utils/auth/hualong-return-path";
import { installDom, type DomEnv } from "@/tests/helpers/dom";
import service from "@/utils/requests/service";

let dom: DomEnv;
let Login: typeof LoginType;
let MemoryRouter: typeof MemoryRouterType;
let Routes: typeof RoutesType;
let Route: typeof RouteType;
let authConfig: AuthConfig;

beforeAll(async () => {
  dom = await installDom();
  Login = (await import("@/pages/login")).default;
  const router = await import("react-router");
  MemoryRouter = router.MemoryRouter;
  Routes = router.Routes;
  Route = router.Route;
});

afterAll(() => dom.restore());

let get: ReturnType<typeof spyOn>;

beforeEach(() => {
  dom.win.localStorage.clear();
  dom.win.sessionStorage.clear();
  get = spyOn(service, "get").mockImplementation((async (url: string) => {
    if (url === "/auth/config") return authConfig;
    if (url === "/showcase") {
      return {
        settings: {
          clip_seconds: 7,
          show_on_login: true,
          poster_only_on_save_data: false,
        },
        items: [],
      };
    }
    if (url === "/auth/hualong/start") {
      return { authorize_url: "http://localhost/login/hualong" };
    }
    throw new Error(`unexpected GET ${url}`);
  }) as never);
});

afterEach(() => get.mockRestore());

const mountLogin = async (path = "/login") => {
  const mounted = await dom.mount(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login" element={<Login />} />
      </Routes>
    </MemoryRouter>,
  );
  await dom.flush();
  return mounted;
};

const buttonWithText = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === text);

describe("登录页本地登录开关", () => {
  test("配置接口误返回网页时显示重试，不显示密码表单", async () => {
    get.mockImplementation((async (url: string) => {
      if (url === "/auth/config") return "<html>不是登录配置</html>";
      if (url === "/showcase") return { settings: {}, items: [] };
      throw new Error(`unexpected GET ${url}`);
    }) as never);
    const mounted = await mountLogin();
    expect(mounted.container.querySelector("#password") === null).toBe(true);
    expect(mounted.container.textContent).toContain("登录配置加载失败");
    await mounted.unmount();
  });

  test("登录配置加载失败时不显示密码表单，重试成功后显示华龙登录", async () => {
    authConfig = {
      register_enabled: false,
      email_verify_required: false,
      hualong_auth_enabled: true,
      hualong_billing_enabled: true,
      hualong_site_url: "https://hualong.example",
      local_login_enabled: false,
    };
    let attempts = 0;
    get.mockImplementation((async (url: string) => {
      if (url === "/auth/config") {
        if (++attempts === 1) throw new Error("请求失败");
        return authConfig;
      }
      if (url === "/showcase") return { settings: {}, items: [] };
      throw new Error(`unexpected GET ${url}`);
    }) as never);

    const mounted = await mountLogin();
    expect(mounted.container.querySelector("#username")).toBeNull();
    expect(mounted.container.querySelector("#password")).toBeNull();
    expect(mounted.container.textContent).toContain("登录配置加载失败");
    await dom.click(buttonWithText(mounted.container, "重试"));
    await dom.flush();
    expect(buttonWithText(mounted.container, "使用华龙账号登录")).toBeTruthy();
    expect(mounted.container.querySelector("#password")).toBeNull();
    await mounted.unmount();
  });

  test("登录配置加载中不显示密码表单", async () => {
    get.mockImplementation((async (url: string) => {
      if (url === "/auth/config") return new Promise(() => {});
      if (url === "/showcase") return { settings: {}, items: [] };
      throw new Error(`unexpected GET ${url}`);
    }) as never);
    const mounted = await mountLogin();
    expect(mounted.container.querySelector("#username")).toBeNull();
    expect(mounted.container.querySelector("#password")).toBeNull();
    expect(mounted.container.textContent).toContain("正在加载登录方式");
    await mounted.unmount();
  });

  test("配置映射把缺失字段按本地登录开启处理", () => {
    const config = mapAuthConfig({
      register_enabled: true,
      email_verify_required: true,
      hualong_auth_enabled: true,
      hualong_billing_enabled: true,
      hualong_site_url: "https://hualong.example",
    });

    expect(config.local_login_enabled).toBe(true);
  });

  test("华龙登录且本地登录关闭时只显示华龙登录入口", async () => {
    authConfig = {
      register_enabled: true,
      email_verify_required: true,
      hualong_auth_enabled: true,
      hualong_billing_enabled: true,
      hualong_site_url: "https://hualong.example",
      local_login_enabled: false,
    };

    const mounted = await mountLogin();
    const html = mounted.container.innerHTML;

    expect(mounted.container.textContent).toContain("华龙");
    expect(buttonWithText(mounted.container, "使用华龙账号登录")).toBeTruthy();
    expect(html).toContain("生成费用从华龙账户扣除");
    expect(mounted.container.querySelector("form")).toBeNull();
    expect(mounted.container.querySelector("#username")).toBeNull();
    expect(mounted.container.querySelector("#password")).toBeNull();
    expect(buttonWithText(mounted.container, "免费注册")).toBeUndefined();
    expect(html).not.toContain("邮箱验证码");
    expect(html).not.toContain("忘记密码");

    await mounted.unmount();
  });

  test("普通登录使用视频用途并保存登录后的返回地址", async () => {
    authConfig = {
      register_enabled: true,
      email_verify_required: true,
      hualong_auth_enabled: true,
      hualong_billing_enabled: true,
      hualong_site_url: "https://hualong.example",
      local_login_enabled: false,
    };
    const mounted = await mountLogin("/login?next=%2Fconversations%2F42%3Ftab%3Dvideo");
    const assign = spyOn(dom.win.location, "assign").mockImplementation(() => undefined);

    await dom.click(buttonWithText(mounted.container, "使用华龙账号登录"));
    await dom.flush();

    expect(get).toHaveBeenCalledWith("/auth/hualong/start", { usage: "video" });
    expect(assign).toHaveBeenCalledWith("http://localhost/login/hualong");
    expect(dom.win.sessionStorage.getItem(HUALONG_RETURN_PATH_STORAGE_KEY)).toBe(
      "/conversations/42?tab=video",
    );
    assign.mockRestore();
    await mounted.unmount();
  });

  test("旧后端缺少 local_login_enabled 时继续显示本地登录和注册", async () => {
    authConfig = {
      register_enabled: true,
      email_verify_required: true,
      hualong_auth_enabled: true,
      hualong_billing_enabled: true,
      hualong_site_url: "https://hualong.example",
    };

    const mounted = await mountLogin();

    expect(mounted.container.querySelector("#username")).toBeTruthy();
    expect(mounted.container.querySelector("#password")).toBeTruthy();
    expect(buttonWithText(mounted.container, "免费注册")).toBeTruthy();
    expect(buttonWithText(mounted.container, "登录")).toBeTruthy();

    await mounted.unmount();
  });
});
