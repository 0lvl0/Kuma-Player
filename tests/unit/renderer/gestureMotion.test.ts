import { expect, it } from "vitest";
import { detailCurve, dragVelocity, releaseEasing, releaseProgress, releaseSlope } from "../../../src/renderer/hooks/gestureMotion";

it("松手按最后一段速度衔接，停住或反向时不沿原方向冲出", () => {
  const speed = dragVelocity(0);
  speed.sample(150, 240);
  speed.sample(140, 256);
  expect(speed.at(260)).toBe(-.625);
  expect(releaseSlope(200, 240, speed.at(260))).toBe(0);
  expect(releaseSlope(-200, 240, speed.at(260))).toBe(.75);
  expect(releaseEasing(-200, 240, speed.at(260))).toContain(",0.25,");
  expect(speed.at(360)).toBe(0);
});

it("短距离快甩不会越界，非手势翻页保留原减速曲线", () => {
  for (const velocity of [-2, 0, .02, 30, undefined]) {
    const slope = releaseSlope(8, 120, velocity);
    let previous = 0;
    for (let i = 0; i <= 60; i++) {
      const t = i / 60;
      const x = releaseProgress(t, slope);
      expect(x).toBeGreaterThanOrEqual(previous);
      expect(x).toBeLessThanOrEqual(1);
      if (velocity === undefined) expect(x).toBeCloseTo(1 - (1 - t) ** 3, 10);
      previous = x;
    }
    expect(previous).toBe(1);
  }
});

it("手机和平板的切页曲线在不同速度下均贴合桌面轨迹，减速时不越过终点", () => {
  for (const distance of [1, 34, 180, 360, 778, 920, 1300]) {
    for (const speed of [-2, 0, .6, 2, 30]) {
      const curve = detailCurve(distance, speed);
      const stops = curve.keyframes();
      expect(stops[0].progress).toBe(0);
      expect(stops.at(-1)?.progress).toBe(1);
      let maxError = 0, previous = 0;
      for (let i = 0; i < stops.length - 1; i++) {
        const { progress, easing } = stops[i];
        const [x1, y1, x2, y2] = easing.slice("cubic-bezier(".length, -1).split(",").map(Number);
        expect([x1, x2]).toEqual([1 / 3, 2 / 3]);
        for (let sample = 0; sample <= 20; sample++) {
          const t = sample / 20;
          const mix = 3 * t * (1 - t) ** 2 * y1 + 3 * t ** 2 * (1 - t) * y2 + t ** 3;
          const value = progress + (stops[i + 1].progress - progress) * mix;
          expect(value).toBeGreaterThanOrEqual(previous - 1e-10);
          const target = 1 - curve.remaining((i + t) / (stops.length - 1));
          maxError = Math.max(maxError, Math.abs(value - target) * distance);
          previous = value;
        }
      }
      expect(maxError).toBeLessThan(.25);
    }
  }
});
