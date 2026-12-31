import { fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { watchDetailPress } from "../../../src/renderer/mobile/detailPress";

const finger = { clientX: 90, clientY: 200, identifier: 3 };
function release() {
  fireEvent.touchEnd(window, { cancelable: false, touches: [], changedTouches: [finger] });
}

afterEach(() => {
  fireEvent.blur(window);
  vi.useRealTimers();
});

it("无法取消松手时，浏览器补发的点击只交给落指时的图片", () => {
  const open = vi.fn();
  watchDetailPress(finger, undefined, open);
  release();
  expect(open).not.toHaveBeenCalled();
  expect(fireEvent.click(document.body, { detail: 1 })).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  expect(fireEvent.click(document.body, { detail: 1 })).toBe(true);
});

it("长按弹出菜单后不误播，也不拦截下一次操作", () => {
  vi.useFakeTimers();
  const menu = vi.fn();
  const play = vi.fn();
  watchDetailPress(finger, menu, play);
  vi.advanceTimersByTime(480);
  release();
  expect(menu).toHaveBeenCalledOnce();
  expect(fireEvent.click(document.body, { detail: 1 })).toBe(false);
  watchDetailPress(finger, undefined, play);
  release();
  fireEvent.pointerDown(document.body);
  expect(fireEvent.click(document.body, { detail: 1 })).toBe(true);
  expect(play).not.toHaveBeenCalled();
});
