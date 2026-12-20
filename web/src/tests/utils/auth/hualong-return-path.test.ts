import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import {
  HUALONG_RETURN_PATH_STORAGE_KEY,
  consumeHualongReturnPath,
  getHualongDestination,
  safeHualongReturnPath,
  saveCurrentHualongReturnPath,
  saveHualongReturnPath,
} from "@/utils/auth/hualong-return-path";
import { installDom, type DomEnv } from "@/tests/helpers/dom";

let dom: DomEnv;

beforeAll(async () => {
  dom = await installDom();
});

afterAll(() => dom.restore());

beforeEach(() => {
  dom.win.sessionStorage.clear();
  dom.win.history.pushState({}, "", "/");
});

describe("华龙授权返回地址", () => {
  test("只接受站内绝对路径", () => {
    expect(safeHualongReturnPath("/conversations/42?tab=video#composer")).toBe(
      "/conversations/42?tab=video#composer",
    );
    expect(safeHualongReturnPath("//evil.example/path")).toBeNull();
    expect(safeHualongReturnPath("/\\evil.example/path")).toBeNull();
    expect(safeHualongReturnPath("https://evil.example/path")).toBeNull();
    expect(safeHualongReturnPath("/login")).toBeNull();
    expect(safeHualongReturnPath("/login/hualong")).toBeNull();
  });

  test("保存后读取一次即清除，第二次使用回落地址", () => {
    expect(saveHualongReturnPath("/profile?tab=keys")).toBe(true);
    expect(consumeHualongReturnPath("/")).toBe("/profile?tab=keys");
    expect(dom.win.sessionStorage.getItem(HUALONG_RETURN_PATH_STORAGE_KEY)).toBeNull();
    expect(consumeHualongReturnPath("/")).toBe("/");
  });

  test("不安全地址不会写入，也不会被带回站外", () => {
    expect(saveHualongReturnPath("//evil.example/path")).toBe(false);
    expect(dom.win.sessionStorage.getItem(HUALONG_RETURN_PATH_STORAGE_KEY)).toBeNull();
    expect(consumeHualongReturnPath("/")).toBe("/");
  });

  test("从当前页面记录路径、查询串和 hash", () => {
    dom.win.history.pushState({}, "", "/?mode=video#composer");
    expect(saveCurrentHualongReturnPath()).toBe(true);
    expect(consumeHualongReturnPath("/")).toBe("/?mode=video#composer");
  });

  test("登录页 next 参数沿用同一套安全校验", () => {
    expect(getHualongDestination("?next=%2Fconversations%2F42%3Ftab%3Dvideo")).toBe(
      "/conversations/42?tab=video",
    );
    expect(getHualongDestination("?next=https%3A%2F%2Fevil.example")).toBe("/");
  });
});
