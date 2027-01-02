import { fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { attachSearchPull } from "../../../src/renderer/hooks/searchPull";
import { gallerySwipeRouter, type GallerySwipe } from "../../../src/renderer/hooks/reelGesture";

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

it("聚焦不会锁死下一次滚轮搜索，回顶后可以重新选中搜索词", () => {
  const { input, list, wheel } = setup();
  input.value = "夜风";
  wheel();
  vi.advanceTimersByTime(500);
  expect(input).toHaveFocus();
  input.setSelectionRange(2, 2);
  list.scrollTop = 320;
  wheel();
  list.scrollTop = 0;
  vi.advanceTimersByTime(250);
  expect(input.selectionStart).toBe(2);
  wheel();
  vi.advanceTimersByTime(500);
  expect(input.selectionStart).toBe(0);
});

it("Mac 双指慢拉、停顿、回拉、松手和再次下拉都以原生接触为准", () => {
  const { input, list, hint } = setup();
  const cover = document.createElement("span");
  list.append(cover);
  const route = gallerySwipeRouter();
  const hit = vi.fn((): Element => cover);
  const original = document.elementFromPoint;
  document.elementFromPoint = hit;
  const send = (mode: GallerySwipe[3], y: number) => route([90, 240, y, mode]);
  try {
    send("pull", 0);
    cover.remove();
    hit.mockReturnValue(list);
    for (const y of [9, 26, 51, 80, 105]) {
      send("move", y);
      vi.advanceTimersByTime(500);
      expect(input).not.toHaveFocus();
      expect(Number(hint.style.getPropertyValue("--fill"))).toBeCloseTo(Math.min(y / 96, 1));
    }
    expect(hit).toHaveBeenCalledOnce();
    expect(hint).toHaveAttribute("data-ready");
    send("move", 70);
    expect(hint).not.toHaveAttribute("data-ready");
    send("end", 70);
    expect(input).not.toHaveFocus();
    send("pull", 13);
    send("move", 125);
    send("end", 125);
    expect(input).toHaveFocus();
    input.value = "雨声";
    input.setSelectionRange(2, 2);
    list.scrollTop = 40;
    send("pull", 0);
    list.scrollTop = 0;
    send("move", 180);
    send("end", 180);
    expect(input.selectionStart).toBe(2);
    send("pull", 10);
    send("move", 120);
    vi.advanceTimersByTime(2000);
    expect(hint).toHaveAttribute("data-ready");
    expect(input.selectionStart).toBe(2);
    send("end", 120);
    expect(input.selectionStart).toBe(0);
    input.blur();
    send("pull", 140);
    send("cancel", 0);
    vi.advanceTimersByTime(650);
    expect(input).not.toHaveFocus();
    expect(list.style.filter).toBe("");
    send("pull", 0);
    send("move", -40);
    send("move", 130);
    send("end", 130);
    expect(input).not.toHaveFocus();
    send("wheel-y", -195);
    vi.advanceTimersByTime(220);
    expect(input).toHaveFocus();
  } finally { document.elementFromPoint = original; }
});

it("列表回顶后触点下的封面被换掉，仍能下拉并在松手时刷新焦点", () => {
  const { input, list, hint } = setup();
  const cover = document.createElement("span");
  list.append(cover);
  const at = (clientY: number) => ({ clientY, clientX: 60, identifier: 1 });
  fireEvent.touchStart(cover, { touches: [at(100)] });
  fireEvent.touchMove(cover, { touches: [at(136)] });
  cover.replaceWith(document.createElement("img"));
  fireEvent.touchMove(cover, { touches: [at(214)] });
  expect(hint).toHaveAttribute("data-ready");
  fireEvent.touchEnd(cover, { touches: [], changedTouches: [at(214)] });
  expect(input).toHaveFocus();
  vi.advanceTimersByTime(650);
  expect(list.style.filter).toBe("");
});

it.each([[0, 134], [0, -32], [380, 102], [380, -64]])("移动端列表从 %i 滑动 %i，保留搜索词，下一次下拉才能重新打开键盘", (top, dy) => {
  vi.stubGlobal("dlsitePlayer", { isMobile: true });
  try {
    const { input, list, hint, start, move, end } = setup();
    input.value = "夜风";
    input.focus();
    list.scrollTop = top;
    start();
    move(3);
    expect(input).toHaveFocus();
    expect(move(dy)).toBe(true);
    expect(input).not.toHaveFocus();
    list.scrollTop = 0;
    move(152);
    end(152);
    expect(input).not.toHaveFocus();
    expect(input).toHaveValue("夜风");
    expect(hint).not.toHaveAttribute("data-ready");
    start();
    move(120);
    end(120);
    expect(input).toHaveFocus();
  } finally { vi.unstubAllGlobals(); }
});
