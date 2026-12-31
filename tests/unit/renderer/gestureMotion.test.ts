import { expect, it } from "vitest";
import { dragVelocity, releaseEasing, releaseProgress, releaseSlope } from "../../../src/renderer/hooks/gestureMotion";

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
