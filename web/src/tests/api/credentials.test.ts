import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  deleteHualongCredential,
  getHualongCredentials,
  setHualongDefaultCredential,
} from "@/api/credentials";
import type { BackendHualongCredentialsDto } from "@/api/credentials/type";
import { completeHualongSelection, hualongStart } from "@/api/auth";
import service from "@/utils/requests/service";

const rawCredentials: BackendHualongCredentialsDto = {
  credentials: [
    {
      id: "cred-1",
      name: "主力图片",
      masked_key: "sk-hualong••••1234",
      group_ids: [25, 34],
      group_names: ["图片", "视频"],
      usages: ["image", "video"],
      default_for: ["image"],
    },
  ],
  defaults: {
    image: "cred-1",
    video: null,
    text: null,
  },
};

describe("华龙凭据 API", () => {
  let get: ReturnType<typeof spyOn>;
  let post: ReturnType<typeof spyOn>;
  let put: ReturnType<typeof spyOn>;
  let del: ReturnType<typeof spyOn>;

  afterEach(() => {
    get?.mockRestore();
    post?.mockRestore();
    put?.mockRestore();
    del?.mockRestore();
  });

  test("普通登录 start 用 query 带 usage", async () => {
    get = spyOn(service, "get").mockResolvedValue({
      authorize_url: "https://hualong.example/satellite/authorize?usage=image",
    } as never);

    await hualongStart("image");

    expect(get).toHaveBeenCalledWith("/auth/hualong/start", { usage: "image" });
  });

  test("普通登录跳过 Key 时 complete 只带 usage 与 skip", async () => {
    post = spyOn(service, "post").mockResolvedValue({
      token: "canvas-session",
      expire_at: 2_000_000_000,
      role: "user",
      link_mode: false,
    } as never);

    await completeHualongSelection(null, "text", true);

    expect(post).toHaveBeenCalledWith("/auth/hualong/selection/complete", {
      usage: "text",
      skip: true,
    });
  });

  test("读取接口只在 API 层把 snake_case 转成 camelCase", async () => {
    get = spyOn(service, "get").mockResolvedValue(rawCredentials as never);

    const view = await getHualongCredentials();

    expect(get).toHaveBeenCalledWith("/me/hualong/credentials");
    expect(view).toEqual({
      credentials: [
        {
          id: "cred-1",
          name: "主力图片",
          maskedKey: "sk-hualong••••1234",
          groupIds: ["25", "34"],
          groupNames: ["图片", "视频"],
          usages: ["image", "video"],
          defaultFor: ["image"],
        },
      ],
      defaults: {
        image: "cred-1",
        video: null,
        text: null,
      },
    });
  });

  test("切换用途默认 Key 使用冻结的 wire 字段", async () => {
    put = spyOn(service, "put").mockResolvedValue(rawCredentials as never);

    await setHualongDefaultCredential("image", "cred-1");

    expect(put).toHaveBeenCalledWith("/me/hualong/credentials/defaults", {
      usage: "image",
      credential_id: "cred-1",
    });
  });

  test("移除画布引用只调用凭据删除接口，并安全编码 id", async () => {
    del = spyOn(service, "delete").mockResolvedValue(rawCredentials as never);

    await deleteHualongCredential("cred/1");

    expect(del).toHaveBeenCalledWith("/me/hualong/credentials/cred%2F1");
  });
});
