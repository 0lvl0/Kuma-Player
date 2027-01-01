import type { ComponentProps } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { LibraryMediaItem } from "../../../src/shared/types";
import { PlaybackQueue } from "../../../src/renderer/components/PlaybackControls";
import { MobileQueueSheet } from "../../../src/renderer/mobile/MobileTransport";

it("移动队列当前轨时长跟随进度条，切轨和实测值缺失时保留目录时长", () => {
  const queue: LibraryMediaItem[] = ["mp3", "wav"].map(ext => ({
    type: "audio", path: "/" + ext, url: "/" + ext, relativePath: "雨声." + ext, durationMs: 1_473_000,
  }));
  const view = (queueIndex: number, durationSeconds: number) =>
    <MobileQueueSheet inline close={vi.fn()} player={{ queue, queueIndex, playing: false, durationSeconds }} />;
  const { rerender } = render(view(0, 1472.999));
  const times = () => screen.getAllByRole("button", { name: /^播放队列第/ })
    .map(row => row.querySelector("time")?.textContent);
  expect(times()).toEqual(["24:32", "24:33"]);
  for (const value of [0, -1, NaN, Infinity]) {
    rerender(view(1, value));
    expect(times()).toEqual(["24:33", "24:33"]);
  }
  rerender(view(1, 1474.2));
  expect(times()).toEqual(["24:33", "24:34"]);
});

it.each(["桌面同名", "移动同名", "移动不同目录"])("%s共用链接时排序只移动目标行，不重复渲染", device => {
  const first: LibraryMediaItem = {
    type: "audio", id: "same", path: "/rain", url: "https://audio.test/rain", relativePath: "A/rain.wav",
  };
  const second = { ...first, relativePath: device === "移动不同目录" ? "B/rain.wav" : first.relativePath };
  const last = { ...first, id: "wind", path: "/wind", url: "https://audio.test/wind", relativePath: "wind.wav" };
  const mobile = device.startsWith("移动");
  const move = vi.fn();
  const view = (queue: LibraryMediaItem[]) => {
    const queueIndex = queue.indexOf(first);
    return mobile
      ? <MobileQueueSheet inline close={vi.fn()} player={{ queue, queueIndex, playing: false, queueActions: { move } }} />
      : <PlaybackQueue queue={queue} queueIndex={queueIndex} paused actions={{ move }} />;
  };
  const { rerender } = render(view([first, second, last]));
  const rows = () => screen.getAllByRole("button", { name: /^播放队列第/ });
  const original = rows();
  if (mobile) {
    fireEvent.click(screen.getByRole("button", { name: "调整第 2 项顺序" }));
    expect(screen.getAllByRole("group", { name: "队列排序" })).toHaveLength(1);
  }
  fireEvent.keyDown(original[2], { key: "Home", altKey: true });
  expect(move).toHaveBeenCalledWith(2, 0);
  rerender(view([last, first, second]));
  const reordered = rows();
  expect(reordered).toHaveLength(3);
  expect(reordered[0]).toBe(original[2]);
  expect(reordered[1]).toBe(original[0]);
  expect(reordered[2]).toBe(original[1]);
  expect(reordered[1]).toHaveAttribute("aria-pressed", "true");
  if (mobile) expect(screen.getByRole("button", { name: "调整第 3 项顺序" })).toHaveAttribute("aria-expanded", "true");
});

it.each([true, false])("移动队列只在当前行显示实时状态，切换状态不替换按钮（内嵌 %s）", inline => {
  const queue: LibraryMediaItem[] = ["rain", "wind"].map(id => ({
    type: "audio", id, path: "/" + id, url: "https://audio.test/" + id, relativePath: id + ".wav",
  }));
  const close = vi.fn();
  const onPlayQueueItem = vi.fn();
  const view = (state: Omit<ComponentProps<typeof MobileQueueSheet>["player"], "queue" | "queueIndex">) =>
    <MobileQueueSheet inline={inline} close={close} player={{ queue, queueIndex: 0, onPlayQueueItem, ...state }} />;
  const { rerender } = render(view({ playing: true }));
  const [current, next] = screen.getAllByRole("button", { name: /^播放队列第/ });
  for (const [state, label] of [
    [{ playing: false, mediaUrl: null }, "正在连接"],
    [{ playing: true, buffering: true }, "正在缓冲"],
    [{ playing: false, buffering: true, reconnecting: true }, "正在重新连接"],
    [{ playing: false, retryMedia: vi.fn() }, "连接失败，点播放重试"],
    [{ playing: false, playbackPhase: "error" }, "播放失败"],
    [{ playing: false, playbackPhase: "ended" }, "已结束"],
    [{ playing: false }, "已暂停"],
    [{ playing: true }, "正在播放"],
  ] as const) {
    rerender(view(state));
    expect(current).toHaveTextContent(label);
    expect(current).toHaveAttribute("aria-description", label + "，rain.wav");
    expect(current).toHaveAttribute("aria-pressed", "true");
    expect(next).not.toHaveTextContent(label);
    expect(next).toHaveAttribute("aria-description", "wind.wav");
  }
  fireEvent.click(current);
  expect(onPlayQueueItem).toHaveBeenCalledWith(0);
  expect(close).toHaveBeenCalledOnce();
});
