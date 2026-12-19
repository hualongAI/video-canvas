import { describe, expect, test } from "bun:test";

import { formatWorkTime } from "@/components/home/work-card";

describe("formatWorkTime", () => {
  const now = new Date(2026, 11, 19, 18, 30);

  test("今天显示时分", () => {
    const today = new Date(2026, 11, 19, 9, 5).toISOString();

    expect(formatWorkTime(today, now)).toBe("今天 09:05");
  });

  test("昨天只显示昨天", () => {
    const yesterday = new Date(2026, 11, 18, 23, 59).toISOString();

    expect(formatWorkTime(yesterday, now)).toBe("昨天");
  });

  test("更早显示月日", () => {
    const earlier = new Date(2026, 10, 3, 12, 0).toISOString();

    expect(formatWorkTime(earlier, now)).toBe("11月3日");
  });

  test("跨年时昨天仍按本地日历判断", () => {
    const newYear = new Date(2027, 0, 1, 8, 0);
    const lastDay = new Date(2026, 11, 31, 22, 0).toISOString();

    expect(formatWorkTime(lastDay, newYear)).toBe("昨天");
  });

  test("无法解析的时间返回空串", () => {
    expect(formatWorkTime("not-a-date", now)).toBe("");
  });
});
