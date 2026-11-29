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
import {
  useLocation,
  type MemoryRouter as MemoryRouterType,
  type Route as RouteType,
  type Routes as RoutesType,
} from "react-router";

import type { AuthConfig } from "@/api/auth";
import type RegisterPageType from "@/pages/register";
import { installDom, type DomEnv } from "@/tests/helpers/dom";
import service from "@/utils/requests/service";

let dom: DomEnv;
let RegisterPage: typeof RegisterPageType;
let MemoryRouter: typeof MemoryRouterType;
let Routes: typeof RoutesType;
let Route: typeof RouteType;
let authConfig: AuthConfig;

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

beforeAll(async () => {
  dom = await installDom();
  RegisterPage = (await import("@/pages/register")).default;
  const router = await import("react-router");
  MemoryRouter = router.MemoryRouter;
  Routes = router.Routes;
  Route = router.Route;
});

afterAll(() => dom.restore());

let get: ReturnType<typeof spyOn>;

beforeEach(() => {
  get = spyOn(service, "get").mockImplementation((async () => authConfig) as never);
});

afterEach(() => get.mockRestore());

const mountRegister = async () => {
  const mounted = await dom.mount(
    <MemoryRouter initialEntries={["/register"]}>
      <Routes>
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/login" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
  await dom.flush();
  return mounted;
};

describe("注册直链", () => {
  test("本地登录关闭时回到 /login", async () => {
    authConfig = {
      register_enabled: true,
      email_verify_required: true,
      hualong_auth_enabled: true,
      hualong_billing_enabled: true,
      hualong_site_url: "https://hualong.example",
      local_login_enabled: false,
    };

    const mounted = await mountRegister();

    expect(mounted.container.querySelector('[data-testid="location"]')?.textContent).toBe("/login");

    await mounted.unmount();
  });

  test("本地登录可用时进入现有注册流程", async () => {
    authConfig = {
      register_enabled: true,
      email_verify_required: true,
      hualong_auth_enabled: true,
      hualong_billing_enabled: true,
      hualong_site_url: "https://hualong.example",
    };

    const mounted = await mountRegister();

    expect(mounted.container.querySelector('[data-testid="location"]')?.textContent).toBe(
      "/login?tab=register",
    );

    await mounted.unmount();
  });
});
