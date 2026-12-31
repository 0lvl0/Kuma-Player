import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MobileLyrics } from "../../../src/renderer/mobile/MobileLyrics";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function transcript(height: number) {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const cues = ["第一句", "第二句"].map((sourceText, index) => ({
    sourceText, workId: 1, fileId: 1, startMs: index * 1000, endMs: (index + 1) * 1000,
    translatedText: null, editedText: null,
  }));
  render(<MobileLyrics cues={cues} index={0} anchor={0} count={1} preview={cues[1]}
    hideFuture size="medium" onSeek={vi.fn()} />);
  const pane = screen.getByLabelText("同步字幕");
  Object.defineProperties(pane, { clientHeight: { value: 200 }, scrollHeight: { value: height } });
  return pane;
}

it.each([[200, 0, 0], [600, 0, -25], [600, 400, 425]])(
  "防剧透字幕没有可浏览位移时保持跟随（高度 %i，位置 %i → %i）", (height, top, stretch) => {
    const pane = transcript(height);
    pane.scrollTop = top;
    fireEvent.scroll(pane);
    fireEvent.touchStart(pane, { touches: [{ clientX: 20, clientY: 120 }] });
    fireEvent.touchMove(pane, { touches: [{ clientX: 20, clientY: top ? 50 : 190 }] });
    pane.scrollTop = stretch;
    fireEvent.scroll(pane);
    fireEvent.touchEnd(pane);
    expect(screen.queryByText("回到当前句")).toBeNull();
  },
);

it("手动翻阅时保持位置，松手后等待惯性滚动停止再恢复跟随", () => {
  const pane = transcript(600);
  fireEvent.touchStart(pane);
  pane.scrollTop = 100;
  fireEvent.scroll(pane);
  act(() => vi.advanceTimersByTime(4500));
  expect(screen.getByText("回到当前句")).toBeInTheDocument();
  // A second finger may still be resting outside the transcript.
  fireEvent.touchEnd(pane, { touches: [{ identifier: 2 }] });
  act(() => vi.advanceTimersByTime(500));
  pane.scrollTop = 150;
  fireEvent.scroll(pane);
  act(() => vi.advanceTimersByTime(3500));
  expect(pane.scrollTop).toBe(150);
  act(() => vi.advanceTimersByTime(500));
  expect(screen.queryByText("回到当前句")).toBeNull();
  expect(pane.scrollTop).toBe(0);
});

it("滚轮在边界被挡住时不暂停跟随，原生滚动先于滚轮回调时仍能浏览", () => {
  const pane = transcript(600);
  fireEvent.scroll(pane);
  fireEvent.wheel(pane, { deltaY: -80 });
  act(() => vi.advanceTimersByTime(300));
  expect(screen.queryByText("回到当前句")).toBeNull();
  pane.scrollTop = 80;
  fireEvent.wheel(pane, { deltaY: 80 });
  fireEvent.scroll(pane);
  fireEvent.click(screen.getByText("回到当前句"));
  expect(pane.scrollTop).toBe(0);
});

it("防剧透模式下按键浏览不超时，焦点离开后恢复跟随，手动恢复不留下旧句焦点", () => {
  const pane = transcript(600);
  const line = screen.getByRole("button", { name: "第一句" });
  act(() => line.focus());
  pane.scrollTop = 80;
  fireEvent.scroll(pane);
  act(() => vi.advanceTimersByTime(5000));
  expect(pane.scrollTop).toBe(80);
  expect(line).toHaveFocus();
  act(() => line.blur());
  act(() => vi.advanceTimersByTime(4000));
  expect(pane.scrollTop).toBe(0);
  expect(screen.queryByText("回到当前句")).toBeNull();
  act(() => line.focus());
  const resume = screen.getByText("回到当前句");
  act(() => resume.focus());
  act(() => vi.advanceTimersByTime(5000));
  expect(resume).toHaveFocus();
  fireEvent.click(resume);
  expect(pane).toHaveFocus();
  expect(screen.queryByText("回到当前句")).toBeNull();
});
