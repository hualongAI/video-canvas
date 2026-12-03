import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { HualongCredentialsView } from "@/api/credentials/type";
import {
  GenerationCredentialBadgeView,
  credentialForActiveSession,
} from "@/components/credentials/generation-credential-badge";

describe("生成附近凭据摘要", () => {
  test("显示用途、Key 名、脱敏值和全部分组", () => {
    const html = renderToStaticMarkup(
      <GenerationCredentialBadgeView
        usage="image"
        credential={{
          id: "cred-1",
          name: "主力图片",
          maskedKey: "sk-hualong••••1234",
          groupIds: ["25", "34"],
          groupNames: ["专业生图", "备用图组"],
          usages: ["image"],
          defaultFor: ["image"],
        }}
      />,
    );

    expect(html).toContain("图片 Key");
    expect(html).toContain("主力图片");
    expect(html).toContain("sk-hualong••••1234");
    expect(html).toContain("专业生图、备用图组");
  });

  test("未配置时明确提示，不隐藏生成入口的凭据状态", () => {
    const html = renderToStaticMarkup(
      <GenerationCredentialBadgeView usage="video" credential={null} />,
    );

    expect(html).toContain("未配置视频 Key");
  });

  test("当前默认 Key 已失效时在生成摘要中明确标记", () => {
    const html = renderToStaticMarkup(
      <GenerationCredentialBadgeView
        usage="video"
        invalid
        credential={{
          id: "deleted-video",
          name: "已删视频 Key",
          maskedKey: "sk-hualong••••1526",
          groupIds: [],
          groupNames: [],
          usages: ["video"],
          defaultFor: ["video"],
        }}
      />,
    );

    expect(html).toContain("已失效");
    expect(html).toContain("已删视频 Key");
  });

  test("登录令牌已换人时不展示旧用户凭据", () => {
    const oldView: HualongCredentialsView = {
      credentials: [
        {
          id: "old-user-key",
          name: "旧用户 Key",
          maskedKey: "sk-old••••1234",
          groupIds: ["25"],
          groupNames: ["旧分组"],
          usages: ["image"],
          defaultFor: ["image"],
        },
      ],
      defaults: { image: "old-user-key", video: null, text: null },
    };

    expect(credentialForActiveSession(oldView, "user:1", "user:2", "image")).toBeNull();
  });
});
