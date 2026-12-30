import { afterEach, expect, it, vi } from "vitest";
import { createLyricScroll } from "../../../src/renderer/mobile/lyricScroll";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(hideFuture = false) {
  let now = 0;
  let next: FrameRequestCallback | undefined;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    expect(next).toBeUndefined();
    next = cb;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => { next = undefined; });
  const box = { scrollTop: 0, clientHeight: 500, scrollHeight: 50000, animate: vi.fn() };
  const scroll = createLyricScroll(box as unknown as HTMLElement, hideFuture);
  function line(target: number) {
    return { offsetTop: target + 225, offsetHeight: 50 } as HTMLElement;
  }
  function advance(ms: number) {
    const cb = next;
    next = undefined;
    now += ms;
    cb?.(now);
    return box.scrollTop;
  }
  return { box, scroll, line, advance };
}

it("防剧透贴底跟随，当前句太长时优先显示句首", () => {
  const { box, scroll, line } = setup(true);
  box.scrollHeight = 1000;
  scroll.center(line(650), false);
  expect(box.scrollTop).toBe(500);
  const tall = { offsetTop: 350, offsetHeight: 580 } as HTMLElement;
  scroll.center(tall, false);
  expect(box.scrollTop).toBe(350);
});

it.each([60, 120])("拖动按时间平滑跟随，反向立即掉头，松手不回弹（%i Hz）", hz => {
  const { box, scroll, line, advance } = setup();
  scroll.center(line(80), true, true);
  const positions = Array.from({ length: hz / 12 }, () => advance(1000 / hz));
  expect(positions[0]).toBeGreaterThan(0);
  expect(positions.at(-1)).toBeGreaterThan(72);
  expect(positions.at(-1)).toBeLessThan(80);
  const previous = box.scrollTop;
  const back = line(0);
  scroll.center(back, true, true);
  scroll.center(back, true);
  expect(advance(16)).toBeLessThan(previous);
  expect(advance(70)).toBeLessThan(previous / 10);
  expect(advance(160)).toBe(0);
  scroll.center(line(80), true);
  expect(advance(84)).toBeLessThan(40);
});

it("拖动跨越长字幕时不反复淡入，补测上方多行字幕时保持当前句的屏幕位置", () => {
  const { box, scroll, line, advance } = setup();
  const target = line(20000);
  scroll.center(target, true, true);
  expect(box.animate).not.toHaveBeenCalled();
  const remaining = 20000 - advance(16);
  expect(remaining).toBeGreaterThan(0);
  expect(remaining).toBeLessThan(100);
  Object.defineProperty(target, "offsetTop", { value: target.offsetTop - 180 });
  scroll.center(target, true, true);
  expect(19820 - box.scrollTop).toBeCloseTo(remaining);
  expect(advance(200)).toBe(19820);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  scroll.center(line(100), true, true);
  expect(box.scrollTop).toBe(100);
  expect(box.animate).not.toHaveBeenCalled();
});
