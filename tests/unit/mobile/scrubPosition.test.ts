import { expect, it, vi } from "vitest";
import { createScrubPosition } from "../../../src/renderer/mobile/scrubPosition";

function timeline(turn?: "landscape" | "portrait", current = 200, duration = 400, below = 200, start = 200) {
  const track = document.createElement("div");
  if (turn) track.dataset.videoTurn = turn;
  const y = window.innerHeight - below;
  const x = turn === "landscape" ? below : window.innerWidth - below;
  track.getBoundingClientRect = () => turn ? new DOMRect(x - 20, 0, 40, 400) : new DOMRect(0, y - 20, 400, 40);
  const point = (along: number, lift: number) => turn === "landscape" ? { clientX: x + lift, clientY: along }
    : turn === "portrait" ? { clientX: x - lift, clientY: 400 - along } : { clientX: along, clientY: y - lift };
  const setRate = vi.fn();
  const position = createScrubPosition(track, { ...point(start, 0), type: "pointerdown", timeStamp: 0 }, duration, current, setRate);
  return {
    move: (along: number, lift = 0) => position({ ...point(along, lift), type: "pointermove", timeStamp: 50 }),
    release: (along: number, timeStamp = 120) => position({ ...point(along, 0), type: "pointerup", timeStamp }),
    setRate,
  };
}

it("播放刚开始时可以在右侧按下，从原进度向前、向后调节", () => {
  const { move, release } = timeline(undefined, 3, 400, 200, 340);
  expect(move(340)).toBe(3);
  expect(move(343)).toBe(3);
  expect(move(360)).toBe(23);
  expect(move(340)).toBe(3);
  expect(release(339)).toBe(2);
});

it("短点松手定位，长按或单独切倍率再松手不跳转", () => {
  const tap = timeline(undefined, 3, 400, 200, 340);
  expect(tap.move(340)).toBe(3);
  expect(tap.release(340)).toBe(340);
  expect(timeline().release(200, 500)).toBeNull();
  const vertical = timeline(undefined, 3, 400, 200, 340);
  expect(vertical.move(340, 80)).toBe(3);
  expect(vertical.release(340)).toBeNull();
});

it.each([undefined, "portrait", "landscape"] as const)("按画面方向上移加速、下移精调，换档不跳时（%s）", turn => {
  const { move, setRate } = timeline(turn);
  let x = 200;
  let time = 200;
  for (const [lift, rate] of [[80, 2], [140, 4], [180, 8], [0, 1], [-55, .5], [-85, .25], [-115, .1], [-150, .05]]) {
    expect(move(x, lift)).toBe(time);
    expect(setRate).toHaveBeenLastCalledWith(rate);
    x += 8;
    time += 8 * rate;
    expect(move(x, lift)).toBeCloseTo(time);
  }
  expect(move(450, 180)).toBe(400);
  expect(move(449, 180)).toBe(392);
  expect(move(-20, 180)).toBe(0);
});

it("在档位边界轻微抖动不会反复换档，短屏也能调到最低倍率", () => {
  const { move, setRate } = timeline(undefined, 200, 400, 96);
  for (const lift of [60, 55, 58, 57, 54]) move(200, lift);
  expect(setRate).toHaveBeenCalledExactlyOnceWith(2);
  expect(move(200, -80)).toBe(200);
  expect(setRate).toHaveBeenLastCalledWith(.05);
});

it("长音频可以抓住当前滑块再微调，多次微小位移保留精度", () => {
  const { move } = timeline(undefined, 5460, 10800);
  expect(move(200)).toBe(5460);
  expect(move(210, -150)).toBe(5473.5);
  for (let i = 1; i <= 100; i++) move(210 + i / 100, -150);
  expect(move(211, -150)).toBe(5474.9);
  expect(move(211, 0)).toBe(5474.9);
});
