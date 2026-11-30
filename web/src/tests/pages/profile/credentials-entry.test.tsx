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
  useLocation as UseLocationType,
} from "react-router";

import type ProfilePageType from "@/pages/profile";
import { useBillingStore } from "@/store/billing";
import { useHualongCredentialsStore } from "@/store/credentials";
import { useMeStore } from "@/store/me";
import { installDom, type DomEnv } from "@/tests/helpers/dom";
import service from "@/utils/requests/service";

let dom: DomEnv;
let ProfilePage: typeof ProfilePageType;
let MemoryRouter: typeof MemoryRouterType;
let useLocation: typeof UseLocationType;
let credentialsFetch: ReturnType<typeof spyOn>;
let balanceRefresh: ReturnType<typeof spyOn>;
let post: ReturnType<typeof spyOn>;

/** 把内存路由地址展示出来，验证管理入口不会丢失目标页签。 */
function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

beforeAll(async () => {
  dom = await installDom();
  ProfilePage = (await import("@/pages/profile")).default;
  ({ MemoryRouter, useLocation } = await import("react-router"));
});

beforeEach(() => {
  useBillingStore.setState({
    hualongBillingEnabled: true,
    localLoginEnabled: false,
    hualongBound: true,
    balance: 12.5,
    balanceStatus: "ready",
  });
  useMeStore.setState({
    status: "ready",
    me: {
      id: "42",
      username: "owner",
      nickname: "创作者",
      email: "owner@example.com",
      role: "user",
      avatarUrl: null,
      createdAt: "2026-01-01T00:00:00Z",
      emailVerifiedAt: null,
      hualongBound: true,
    },
  });
  useHualongCredentialsStore.setState({
    status: "ready",
    view: {
      credentials: [
        {
          id: "image-key",
          name: "专业生图",
          maskedKey: "sk-hualong••••1234",
          groupIds: ["120"],
          groupNames: ["专业生图分组"],
          usages: ["image"],
          defaultFor: ["image"],
        },
      ],
      defaults: { image: "image-key", video: null, text: null },
    },
  });
  credentialsFetch = spyOn(useHualongCredentialsStore.getState(), "fetch").mockResolvedValue(true);
  balanceRefresh = spyOn(useBillingStore.getState(), "refreshBalance").mockResolvedValue();
  post = spyOn(service, "post");
});

afterEach(() => {
  credentialsFetch.mockRestore();
  balanceRefresh.mockRestore();
  post.mockRestore();
  useHualongCredentialsStore.getState().clear();
  useMeStore.setState({ me: null, status: "idle" });
  useBillingStore.setState({
    hualongBillingEnabled: false,
    localLoginEnabled: true,
    hualongBound: false,
    balance: null,
    balanceStatus: "idle",
  });
});

afterAll(() => dom.restore());

const mountProfile = (path: string) =>
  dom.mount(
    <MemoryRouter initialEntries={[path]}>
      <ProfilePage />
      <LocationProbe />
    </MemoryRouter>,
  );

describe("个人中心统一 Key 配置入口", () => {
  test("直达页签可以查看已有图片 Key，并分别配置视频和文字", async () => {
    const mounted = await mountProfile("/profile?tab=keys");
    try {
      expect(
        mounted.container.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
      ).toBe("Key 与模型");
      expect(mounted.container.textContent).toContain("专业生图分组");
      expect(mounted.container.textContent).toContain("sk-hualong••••1234");
      expect(mounted.container.textContent).toContain("添加视频 Key");
      expect(mounted.container.textContent).toContain("添加文字 Key");
      expect(credentialsFetch).toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });

  test("计费页的管理入口回到同一套三类配置，不直接发起视频授权", async () => {
    const mounted = await mountProfile("/profile?tab=credits");
    try {
      const manage = [...mounted.container.querySelectorAll("a")].find(
        (link) => link.textContent?.trim() === "管理 Key",
      );
      expect(manage).toBeTruthy();
      await dom.click(manage);
      expect(mounted.container.querySelector('[data-testid="location"]')?.textContent).toBe(
        "/profile?tab=keys",
      );
      expect(mounted.container.textContent).toContain("添加视频 Key");
      expect(mounted.container.textContent).toContain("添加文字 Key");
      expect(post).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });
});
