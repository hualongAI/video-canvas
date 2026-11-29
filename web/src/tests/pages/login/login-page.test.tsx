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
    throw new Error(`unexpected GET ${url}`);
  }) as never);
});

afterEach(() => get.mockRestore());

const mountLogin = async () => {
  const mounted = await dom.mount(
    <MemoryRouter initialEntries={["/login"]}>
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
