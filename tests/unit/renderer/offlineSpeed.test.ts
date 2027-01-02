import { expect, it } from "vitest";
import { createOfflineSpeed, remainingTime } from "../../../src/renderer/hooks/offlineSpeed";

it("按累计新增字节和实际间隔估速，不把已有缓存或短时突发当作稳定速度", () => {
  const speed = createOfflineSpeed();
  expect(speed("a", 5000, 0)).toBeUndefined();
  expect(speed("a", 5100, 20)).toBeUndefined();
  expect(speed("a", 5450, 450)).toBe(1000);
  expect(speed("a", 5450, 900)).toBe(500);
  expect(speed("a", 6400, 1400)).toBe(1000);
});

it("滑动窗口淘汰早期的速度峰值", () => {
  const speed = createOfflineSpeed();
  speed("a", 0, 0);
  expect(speed("a", 5000, 500)).toBe(10000);
  for (let time = 1000; time <= 4000; time += 500) speed("a", time + 4500, time);
  expect(speed("a", 9000, 4500)).toBe(1000);
});

it("任务切换、计数回退、时间回退和无效读数清空旧速度", () => {
  const speed = createOfflineSpeed();
  speed("a", 0, 0);
  expect(speed("a", 450, 450)).toBe(1000);
  expect(speed("b", 900, 900)).toBeUndefined();
  expect(speed("b", 100, 1350)).toBeUndefined();
  expect(speed("b", 250, 1000)).toBeUndefined();
  expect(speed("b", 700, 1450)).toBe(1000);
  expect(speed("b", NaN, 1900)).toBeUndefined();
  expect(speed("b", 1000, 2350)).toBeUndefined();
});

it("停滞或长时间没有轮询，恢复后重新取样", () => {
  const speed = createOfflineSpeed();
  speed("a", 0, 0);
  expect(speed("a", 0, 500)).toBeUndefined();
  expect(speed("a", 1000, 1000)).toBe(1000);
  for (let time = 1500; time < 4000; time += 500) speed("a", 1000, time);
  expect(speed("a", 1000, 4000)).toBeUndefined();
  expect(speed("a", 1200, 4500)).toBeUndefined();
  expect(speed("a", 1300, 5000)).toBe(200);
  expect(speed("a", 6100, 18000)).toBeUndefined();
  expect(speed("a", 6400, 18500)).toBe(600);
});

it("区分大小未知、等待估速和已完成", () => {
  expect(remainingTime(undefined, 100)).toBe("大小未知");
  expect(remainingTime(undefined, undefined)).toBe("大小未知");
  for (const speed of [undefined, 0, -1, NaN, Infinity]) {
    expect(remainingTime(100, speed)).toBe("估算中");
  }
  expect(remainingTime(0, undefined)).toBe("0 秒");
});

it("按秒向上取整，长任务只显示小时和分钟", () => {
  expect(remainingTime(1, 100)).toBe("约 1 秒");
  expect(remainingTime(1190, 100)).toBe("约 12 秒");
  expect(remainingTime(5999, 100)).toBe("约 1 分");
  expect(remainingTime(8000, 100)).toBe("约 1 分 20 秒");
  expect(remainingTime(360000, 100)).toBe("约 1 小时");
  expect(remainingTime(372000, 100)).toBe("约 1 小时 2 分");
});
