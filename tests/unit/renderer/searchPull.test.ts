import { fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { attachSearchPull } from "../../../src/renderer/hooks/searchPull";

let dispose: () => void;
afterEach(() => {
  dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});

function setup() {
  vi.useFakeTimers();
  const input = document.createElement("input");
  input.type = "search";
  const list = document.createElement("section");
  const hint = document.createElement("div");
  document.body.append(input, hint, list);
  dispose = attachSearchPull(list, input, hint);
  const at = (clientY: number, clientX = 0) => ({ clientY, clientX, identifier: 2 });
  const start = () => fireEvent.touchStart(list, { touches: [at(0)] });
  const move = (y: number, x = 0) => fireEvent.touchMove(list, { touches: [at(y, x)] });
  const end = (y = 130) => fireEvent.touchEnd(list, { touches: [], changedTouches: [at(y)] });
  const wheel = (options: WheelEventInit = {}) => {
    const event = new WheelEvent("wheel", { deltaY: -220, ...options });
    Object.defineProperty(event, "timeStamp", { value: performance.now() });
    list.dispatchEvent(event);
  };
  return { input, list, hint, start, move, end, wheel };
}

it("横滑、滚动中途到顶、多指和取消操作不会触发搜索", () => {
  const { input, list, start, move, end } = setup();
  start();
  expect(move(5, 45)).toBe(true);
  expect(move(130)).toBe(true);
  end();
  expect(input).not.toHaveFocus();
  list.scrollTop = 8;
  start();
  list.scrollTop = 0;
  expect(move(120)).toBe(true);
  end();
  expect(input).not.toHaveFocus();
  for (const interrupt of [() => fireEvent.touchCancel(list), () => fireEvent.touchStart(list, { touches: [{}, {}] }),
    () => list.setAttribute("inert", ""), () => window.dispatchEvent(new Event("blur"))]) {
    start();
    expect(move(120)).toBe(false);
    interrupt();
    end();
    list.removeAttribute("inert");
    expect(input).not.toHaveFocus();
  }
});

it("回弹时再次下拉可以接住当前画面，触发距离按这次手势计算", () => {
  const { list, input, start, move, end, hint } = setup();
  const offset = () => Number(hint.style.getPropertyValue("--pull"));
  start();
  move(78);
  vi.advanceTimersByTime(128);
  end(78);
  vi.advanceTimersByTime(64);
  const before = offset();
  expect(before).toBeGreaterThan(.2);
  start();
  move(12);
  vi.advanceTimersByTime(32);
  expect(offset()).toBeGreaterThanOrEqual(before);
  end(12);
  vi.advanceTimersByTime(600);
  expect(input).not.toHaveFocus();
  expect(list.style.filter).toBe("");
  expect(offset()).toBe(0);
});

it("滚轮按整段滚动判断起点、方向和修饰键，弹窗和切页取消待触发的搜索", () => {
  const { list, input, wheel } = setup();
  for (const first of [{ ctrlKey: true }, { deltaX: 260 }, { deltaY: 40 }, { deltaY: -22 }]) {
    if (first.deltaY === -22) list.scrollTop = 32;
    wheel(first);
    list.scrollTop = 0;
    vi.advanceTimersByTime(40);
    wheel();
    vi.advanceTimersByTime(200);
    expect(input).not.toHaveFocus();
  }
  wheel();
  const modal = document.createElement("div");
  modal.setAttribute("aria-modal", "true");
  document.body.append(modal);
  vi.advanceTimersByTime(200);
  expect(input).not.toHaveFocus();
  modal.remove();
  wheel();
  dispose();
  vi.advanceTimersByTime(200);
  expect(input).not.toHaveFocus();
});
