import { describe, expect, test } from "bun:test";

import type { HualongCredentialDefaults } from "@/api/credentials/type";
import { refreshChangedCredentialUsages } from "@/utils/credentials/foreground";

const defaults = (
  image: string | null,
  video: string | null,
  text: string | null,
): HualongCredentialDefaults => ({ image, video, text });

describe("回前台刷新凭据", () => {
  test("默认值只有图片变化时只重载图片模型", async () => {
    const reloaded: string[] = [];

    const changed = await refreshChangedCredentialUsages({
      before: defaults("image-a", "video-a", "text-a"),
      refreshCredentials: async () => ({
        ready: true,
        after: defaults("image-b", "video-a", "text-a"),
      }),
      reloadUsage: async (usage) => {
        reloaded.push(usage);
        return true;
      },
    });

    expect(changed).toEqual(["image"]);
    expect(reloaded).toEqual(["image"]);
  });

  test("多个用途默认值同时变化时只刷新这几个用途", async () => {
    const reloaded: string[] = [];

    const changed = await refreshChangedCredentialUsages({
      before: defaults("image-a", "video-a", "text-a"),
      refreshCredentials: async () => ({
        ready: true,
        after: defaults("image-b", "video-a", "text-b"),
      }),
      reloadUsage: async (usage) => {
        reloaded.push(usage);
        return true;
      },
    });

    expect(changed).toEqual(["image", "text"]);
    expect(reloaded).toEqual(["image", "text"]);
  });

  test("凭据刷新失败时保留旧模型，不误清空", async () => {
    let reloadCount = 0;

    const changed = await refreshChangedCredentialUsages({
      before: defaults("image-a", "video-a", "text-a"),
      refreshCredentials: async () => ({ ready: false, after: null }),
      reloadUsage: async () => {
        reloadCount += 1;
        return true;
      },
    });

    expect(changed).toEqual([]);
    expect(reloadCount).toBe(0);
  });

  test("会话身份变化时即使默认 Key id 相同也刷新全部用途", async () => {
    const reloaded: string[] = [];

    const changed = await refreshChangedCredentialUsages({
      before: defaults("same-key", "same-key", "same-key"),
      sessionChanged: true,
      refreshCredentials: async () => ({
        ready: true,
        after: defaults("same-key", "same-key", "same-key"),
      }),
      reloadUsage: async (usage) => {
        reloaded.push(usage);
        return true;
      },
    });

    expect(changed).toEqual(["image", "video", "text"]);
    expect(reloaded).toEqual(["image", "video", "text"]);
  });
});
