import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import {
  LocalStorageManager,
  type LocalStorageManagerOperations,
} from "@/components/local-storage";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

let dom: DomEnv;

beforeAll(async () => {
  dom = await installDom();
});

afterAll(() => {
  dom.restore();
});

const operations = (
  overrides: Partial<LocalStorageManagerOperations> = {},
): LocalStorageManagerOperations => ({
  inspect: async () => ({ usage: 25, quota: 100, persisted: false, supported: true }),
  requestPersistent: async () => true,
  exportBackup: async () => ({
    blob: new Blob(["backup"]),
    fileName: "backup.vcbak",
  }),
  importBackup: async () => ({
    records: 2,
    files: 1,
    skippedRecords: 0,
    skippedFiles: 0,
    drafts: 0,
    skippedDrafts: 0,
  }),
  download: () => {},
  ...overrides,
});

describe("本地存储管理", () => {
  test("展示容量和持久状态，显式请求持久保存", async () => {
    const requestPersistent = mock(async () => true);
    const mounted = await dom.mount(
      <LocalStorageManager operations={operations({ requestPersistent })} />,
    );
    await dom.flush();

    expect(mounted.container.textContent).toContain("25 B / 100 B");
    expect(mounted.container.textContent).toContain("浏览器可能自动清理");
    const button = Array.from(mounted.container.querySelectorAll("button")).find(
      (item) => item.textContent === "允许持久保存",
    );
    await dom.click(button);
    expect(requestPersistent).toHaveBeenCalledTimes(1);
    expect(mounted.container.textContent).toContain("浏览器已保护本机作品");
    await mounted.unmount();
  });

  test("只有点击导出后才生成并下载备份，取消会中止任务", async () => {
    let signal: AbortSignal | undefined;
    const download = mock(() => {});
    const mounted = await dom.mount(
      <LocalStorageManager
        operations={operations({
          exportBackup: async (nextSignal) => {
            signal = nextSignal;
            await new Promise((resolve) => setTimeout(resolve, 50));
            return { blob: new Blob(["backup"]), fileName: "backup.vcbak" };
          },
          download,
        })}
      />,
    );
    await dom.flush();
    expect(download).not.toHaveBeenCalled();

    const exportButton = Array.from(mounted.container.querySelectorAll("button")).find(
      (item) => item.textContent === "导出备份",
    );
    await dom.click(exportButton);
    const cancelButton = Array.from(mounted.container.querySelectorAll("button")).find(
      (item) => item.textContent === "取消",
    );
    expect(cancelButton).toBeTruthy();
    await dom.click(cancelButton);
    expect(signal?.aborted).toBe(true);
    await dom.flush(60);
    expect(download).not.toHaveBeenCalled();
    await mounted.unmount();
  });

  test("迁移入口必须由用户点击，完成前不会自动执行", async () => {
    const migrate = mock(async () => ({ records: 1, files: 1, skipped: false }));
    const mounted = await dom.mount(<LocalStorageManager operations={operations({ migrate })} />);
    await dom.flush();
    expect(migrate).not.toHaveBeenCalled();

    const button = Array.from(mounted.container.querySelectorAll("button")).find(
      (item) => item.textContent === "迁移旧作品",
    );
    await dom.click(button);
    expect(migrate).toHaveBeenCalledTimes(1);
    await dom.flush();
    expect(mounted.container.textContent).toContain("迁移完成：1 个作品，1 个文件");
    await mounted.unmount();
  });
});
