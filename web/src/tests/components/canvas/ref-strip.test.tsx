import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";

import type { RefStrip as RefStripType } from "@/components/canvas/ref-strip";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

/**
 * 引用条：点上游缩略图是把画布视口飞到那个源节点，不再往提示词里插 chip。
 */

// 引用条会拉官方音色：只拦住底层请求（用完还原），不整模块替换。
// bun 的 mock.module 会跨文件生效，换掉 @/api/official-voice 会让别的测试文件拿到假的接口。
const service = (await import("@/utils/requests/service")).default;
const getSpy = spyOn(service, "get").mockResolvedValue({ items: [], total: 0 } as never);

const located: string[] = [];
const focusNodeModule = await import("@/components/canvas-editor/use-focus-node");
mock.module("@/components/canvas-editor/use-focus-node", () => ({
  ...focusNodeModule,
  useLocateNode: () => (id: string) => {
    located.push(id);
    return true;
  },
}));

let dom: DomEnv;
let RefStrip: typeof RefStripType;
beforeAll(async () => {
  dom = await installDom();
  RefStrip = (await import("@/components/canvas/ref-strip")).RefStrip;
});
afterAll(() => {
  dom.restore();
  getSpy.mockRestore();
});

describe("引用条上的上游缩略图", () => {
  test("点击定位到画布上的源节点，不插入到提示词", async () => {
    const { container, unmount } = await dom.mount(
      <RefStrip
        items={[
          { id: "n1", kind: "image", label: "图片", src: "https://example.com/a.png", used: true },
        ]}
        manual={[]}
        candidates={() => []}
        onLink={() => {}}
        onUnlink={() => {}}
        uploadKinds={[]}
        onUpload={() => {}}
        onRemoveManual={() => {}}
        errors={[]}
      />,
    );
    const thumb = container.querySelector('button[aria-label^="引用：图片"]');
    expect(thumb?.getAttribute("aria-label")).not.toContain("插入到提示词");
    await dom.click(thumb);
    expect(located).toEqual(["n1"]);
    await unmount();
  });

  test("模型支持参考音频时，+ 菜单提供 音色库入口", async () => {
    const { container, unmount } = await dom.mount(
      <RefStrip
        items={[]}
        manual={[]}
        candidates={() => []}
        onLink={() => {}}
        onUnlink={() => {}}
        uploadKinds={[]}
        onUpload={() => {}}
        officialVoice={{ onPick: () => {} }}
        onRemoveManual={() => {}}
        errors={[]}
      />,
    );
    await dom.click(container.querySelector('button[aria-label="引用画布里的素材"]'));
    await dom.flush();
    expect(dom.win.document.body.textContent).toContain("音色库");
    await unmount();
  });
});

const uploadAssetModule = await import("@/api/asset");

describe("引用条上传参考素材", () => {
  const baseProps = {
    items: [],
    candidates: () => [] as never[],
    onLink: () => {},
    onUnlink: () => {},
    onRemoveManual: () => {},
    errors: [],
  };
  const imageFile = (name: string) => new File([new Uint8Array(10)], name, { type: "image/png" });
  /** 文件选择框支持多选；把选中的文件塞进去再派发 change */
  const pick = async (files: File[]) => {
    const input = dom.win.document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.multiple).toBe(true);
    await dom.act(async () => {
      Object.defineProperty(input, "files", { value: files, configurable: true });
      input.dispatchEvent(new dom.win.Event("change", { bubbles: true }));
    });
    await dom.flush();
    await dom.flush();
  };

  test("一次选中多张图片时按顺序逐个上传", async () => {
    const uploaded: string[] = [];
    let nextId = 0;
    const assetSpy = spyOn(uploadAssetModule, "uploadAsset").mockImplementation(async (file) => {
      uploaded.push(file.name);
      nextId += 1;
      return { id: nextId, url: `https://example.com/${file.name}` } as never;
    });
    const { unmount } = await dom.mount(
      <RefStrip
        {...baseProps}
        manual={[]}
        uploadKinds={[{ key: "images", kind: "image", label: "参考图片", maxMb: 10 }]}
        onUpload={(_key, assetId) => uploaded.push(`#${assetId}`)}
      />,
    );
    await pick([imageFile("a.png"), imageFile("b.png")]);
    expect(uploaded).toEqual(["a.png", "#1", "b.png", "#2"]);
    assetSpy.mockRestore();
    await unmount();
  });

  test("上传前按模型上限校验，超出的文件不发起上传", async () => {
    const assetSpy = spyOn(uploadAssetModule, "uploadAsset")
      .mockClear()
      .mockResolvedValue({
        id: 1,
        url: "https://example.com/a.png",
      } as never);
    const { container, unmount } = await dom.mount(
      <RefStrip
        {...baseProps}
        manual={[]}
        uploadKinds={[{ key: "images", kind: "image", label: "参考图片", maxMb: 10 }]}
        validateUpload={() => "参考图片最多 1 个"}
        onUpload={() => {}}
      />,
    );
    await pick([imageFile("a.png")]);
    expect(assetSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain("参考图片最多 1 个");
    assetSpy.mockRestore();
    await unmount();
  });
});

describe("引用条的首尾帧标注", () => {
  test("首尾帧方式：两张手动图分别标首帧、尾帧，并给出交换按钮", async () => {
    const swaps: number[] = [];
    let count = 0;
    const { container, unmount } = await dom.mount(
      <RefStrip
        items={[]}
        manual={[
          {
            key: "images",
            assetId: "1",
            used: true,
            frame: "首帧",
            asset: { url: "https://example.com/a.png", fileName: "a.png", mediaType: "image" },
          },
          {
            key: "images",
            assetId: "2",
            used: true,
            frame: "尾帧",
            asset: { url: "https://example.com/b.png", fileName: "b.png", mediaType: "image" },
          },
        ]}
        candidates={() => []}
        onLink={() => {}}
        onUnlink={() => {}}
        uploadKinds={[]}
        onUpload={() => {}}
        onRemoveManual={() => {}}
        onSwapFrames={() => {
          swaps.push(++count);
        }}
        errors={[]}
      />,
    );
    const html = container.innerHTML;
    expect(html).toContain("首帧");
    expect(html).toContain("尾帧");
    await dom.click(container.querySelector('button[aria-label="交换首尾帧"]'));
    expect(swaps).toEqual([1]);
    await unmount();
  });

  test("不是首尾帧方式：没有标注和交换按钮", async () => {
    const { container, unmount } = await dom.mount(
      <RefStrip
        items={[]}
        manual={[{ key: "images", assetId: "1", used: true }]}
        candidates={() => []}
        onLink={() => {}}
        onUnlink={() => {}}
        uploadKinds={[]}
        onUpload={() => {}}
        onRemoveManual={() => {}}
        errors={[]}
      />,
    );
    expect(container.querySelector('button[aria-label="交换首尾帧"]')).toBeNull();
    expect(container.innerHTML).not.toContain("首帧");
    await unmount();
  });
});
