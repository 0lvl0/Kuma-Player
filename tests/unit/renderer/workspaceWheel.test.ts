import { afterEach, expect, it, vi } from "vitest";
import type { WorkspacePan } from "../../../src/renderer/hooks/reelGesture";
import { watchWorkspaceWheel } from "../../../src/renderer/hooks/workspaceWheel";

let controller: AbortController;
afterEach(() => {
  controller.abort();
  document.body.replaceChildren();
  vi.useRealTimers();
});

function setup() {
  vi.useFakeTimers();
  controller = new AbortController();
  document.body.innerHTML = '<main class="workspace"><article></article><aside></aside></main><footer></footer>';
  const origin = document.querySelector("article")!;
  const other = document.querySelector("aside")!;
  const outside = document.querySelector("footer")!;
  const pan = vi.fn((_sample: WorkspacePan, _time: number) => true);
  watchWorkspaceWheel(controller.signal, pan);
  const wheel = (target: Element, deltaX: number, init: WheelEventInit = {}) => {
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, clientY: 33, deltaX, ...init });
    Object.defineProperty(event, "timeStamp", { value: performance.now() });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { origin, other, outside, pan, wheel };
}

it("精确触控板抓住起点，累加反向和惯性位移，同一段滚动只结束一次", () => {
  const { origin, other, outside, pan, wheel } = setup();
  expect(wheel(origin, -1, { deltaY: 2 })).toBe(false);
  expect(wheel(other, -12, { clientY: 104 })).toBe(true);
  expect(pan).toHaveBeenLastCalledWith({ origin, y: 33, distance: -13, phase: "start" }, 0);
  for (const delta of [-170, 50, -35, -12, -5, -1]) {
    vi.advanceTimersByTime(40);
    expect(wheel(outside, delta)).toBe(true);
  }
  expect(pan).toHaveBeenLastCalledWith({ origin, y: 33, distance: -186, phase: "move" }, 240);
  vi.advanceTimersByTime(150);
  expect(pan).toHaveBeenCalledTimes(8);
  expect(pan).toHaveBeenLastCalledWith({ origin, y: 33, distance: -186, phase: "end" }, 240);
  expect(wheel(other, 90)).toBe(true);
  expect(pan).toHaveBeenLastCalledWith({ origin: other, y: 33, distance: 90, phase: "start" }, 390);
});

it("纵滚、工作区外、修饰键、行页滚动和已处理事件都不被中途接管", () => {
  const { origin, outside, wheel, pan } = setup();
  for (const init of [{ deltaY: 150 }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true },
    { deltaMode: 1 }, { deltaMode: 2 }]) {
    expect(wheel(origin, 90, init)).toBe(false);
    expect(wheel(origin, 120)).toBe(false);
    vi.advanceTimersByTime(150);
  }
  expect(wheel(outside, 80)).toBe(false);
  expect(wheel(origin, 100)).toBe(false);
  vi.advanceTimersByTime(150);
  origin.addEventListener("wheel", event => event.preventDefault(), { once: true });
  wheel(origin, -120);
  expect(wheel(origin, -60)).toBe(false);
  expect(pan).not.toHaveBeenCalled();
});

it("横向控件保留整段未认领的手势，下一次手势可以重新认领", () => {
  const { origin, other, wheel, pan } = setup();
  pan.mockReturnValueOnce(false);
  expect(wheel(origin, -40)).toBe(false);
  expect(wheel(other, -120)).toBe(false);
  vi.advanceTimersByTime(150);
  expect(pan).toHaveBeenCalledOnce();
  expect(wheel(other, -140)).toBe(true);
});

it("失焦、隐藏、按修饰键或卸载取消等待中的操作，不延迟提交", () => {
  const { origin, wheel, pan } = setup();
  for (const interrupt of [() => window.dispatchEvent(new Event("blur")),
    () => document.dispatchEvent(new Event("visibilitychange")), () => wheel(origin, 50, { ctrlKey: true }),
    () => controller.abort()]) {
    pan.mockClear();
    expect(wheel(origin, 160)).toBe(true);
    interrupt();
    vi.advanceTimersByTime(150);
    expect(pan.mock.calls.map(([sample]) => sample.phase)).toEqual(["start", "cancel"]);
  }
  expect(wheel(origin, 180)).toBe(false);
});
