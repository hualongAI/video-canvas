import { describe, expect, test } from "bun:test";

import type { FlowNode } from "@/types";
import { selectedDownloadFiles } from "@/components/canvas-editor/selection-toolbar";
import {
  getManagedObjectUrl,
  releaseLocalAssetObjectUrl,
} from "@/utils/local-content/object-url-registry";

const selectedNode = (id: string, src: string, assetId?: string): FlowNode =>
  ({
    id,
    type: "canvas",
    selected: true,
    position: { x: 0, y: 0 },
    data: {
      kind: "image",
      label: id,
      src,
      assetId,
      mediaType: "image",
      fileName: `${id}.png`,
    },
  }) as FlowNode;

describe("选区批量下载", () => {
  test("本地已存媒体可下载，未登记纯预览不可", () => {
    const managed = getManagedObjectUrl(
      "selection-user",
      "20",
      new Blob(["image"]),
      "i1",
      () => "blob:managed-selection",
      () => {},
    )!;
    const files = selectedDownloadFiles([
      selectedNode("preview", "blob:pure-preview"),
      selectedNode("stale", "blob:with-stale-id", "21"),
      selectedNode("managed", managed),
      selectedNode("remote", "https://cdn/a.png"),
    ]);
    expect(files).toEqual([
      { url: managed, name: "managed.png" },
      { url: "https://cdn/a.png", name: "remote.png" },
    ]);
    releaseLocalAssetObjectUrl("selection-user", "20");
  });
});
