import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SleepTimerSettings } from "../../../src/renderer/components/SleepTimerSettings";
import { SleepTimerContext, useSleepTimer } from "../../../src/renderer/hooks/useSleepTimer";
import { SleepTimerButton } from "../../../src/renderer/components/SleepTimerButton";

function QuickTimer({ stop, track = "one", native = false }: { stop: () => void; track?: string; native?: boolean }) {
  const controller = useSleepTimer(stop, track, native);
  return <SleepTimerContext.Provider value={controller}>
    <SleepTimerButton />
    <SleepTimerSettings {...controller} />
  </SleepTimerContext.Provider>;
}

function Player({ stop, settings = true }: { stop: () => void; settings?: boolean }) {
  const timer = useSleepTimer(stop);
  return settings ? <SleepTimerSettings {...timer} /> : null;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const enter = (value: string) => fireEvent.change(screen.getByLabelText("定时分钟数"), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

it("播放页快捷定时和设置共用倒计时，支持预设、自定义、切歌与取消", async () => {
  const stop = vi.fn();
  const { rerender } = render(<QuickTimer stop={stop} />);
  click("定时关闭");
  expect(screen.getByRole("button", { name: "30 分钟" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "60 分钟" })).toBeEnabled();
  await act(async () => { click("15 分钟"); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("timer")).toHaveTextContent("15:00");
  rerender(<QuickTimer stop={stop} track="two" />);
  advance(30_000);
  expect(screen.getByRole("timer")).toHaveTextContent("14:30");
  click("定时关闭");
  const input = screen.getByLabelText("自定义定时分钟数");
  const submit = screen.getByRole("dialog").querySelector("button[type=submit]")!;
  fireEvent.change(input, { target: { value: "1441" } });
  expect(submit).toBeDisabled();
  fireEvent.change(input, { target: { value: "3" } });
  await act(async () => { fireEvent.click(submit); });
  expect(screen.getByRole("timer")).toHaveTextContent("03:00");
  click("定时关闭");
  await act(async () => { click("播完本轨暂停"); });
  expect(screen.getByRole("status")).toHaveTextContent("播完本轨暂停");
  expect(screen.queryByRole("timer")).toBeNull();
  advance(180_000);
  expect(stop).not.toHaveBeenCalled();
  rerender(<QuickTimer stop={stop} track="three" />);
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("button", { name: "定时关闭" })).toHaveAttribute("aria-pressed", "false");
  click("定时关闭");
  await act(async () => { click("60 分钟"); });
  click("取消定时");
  expect(screen.queryByRole("timer")).toBeNull();
});

it("移动端原生播完本轨由后台消费，重建页面能恢复且旧结束事件不能取消新定时", async () => {
  const stop = vi.fn();
  let cleared!: (id: number) => void;
  const set = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ track: true, id: 2 });
  window.dlsitePlayer.sleepTimer = {
    read: async () => ({ track: true, id: 1 }), set,
    onExpired: () => vi.fn(),
    onTrackCleared(listener) { cleared = listener; return vi.fn(); },
  };
  await act(async () => { render(<QuickTimer stop={stop} native />); });
  expect(screen.getByRole("status")).toHaveTextContent("播完本轨暂停");
  await act(async () => { click("取消定时"); });
  expect(set).toHaveBeenCalledWith(null);
  click("定时关闭");
  await act(async () => { click("播完本轨暂停"); });
  expect(set).toHaveBeenCalledWith("track");
  act(() => cleared(1));
  expect(screen.getByRole("status")).toHaveTextContent("播完本轨暂停");
  act(() => cleared(2));
  expect(screen.queryByRole("status")).toBeNull();
  expect(stop).not.toHaveBeenCalled();
});

it("同一音频从系统解码切到网页时，保留单次定时至网页播放结束", async () => {
  let cleared!: (id: number) => void;
  window.dlsitePlayer.sleepTimer = {
    read: async () => ({ track: true, id: 7 }), set: vi.fn(),
    onExpired: () => vi.fn(),
    onTrackCleared(listener) { cleared = listener; return vi.fn(); },
  };
  const {result, rerender} = renderHook(native => useSleepTimer(vi.fn(), "audio", native), {initialProps: true});
  await act(async () => {});
  act(() => result.current.handoffWebTrack());
  rerender(false);
  act(() => cleared(7));
  expect(result.current.timer).toEqual({ track: true });
  act(() => { expect(result.current.finishWebTrack()).toBe(true); });
  expect(result.current.finishWebTrack()).toBe(false);
});

it.each(["读取", "设置"])("%s本轨定时的答复晚于解码交接时，网页仍能消费一次", async operation => {
  let resolve!: (timer: { track: true; id: number }) => void;
  let cleared!: (id: number) => void;
  const reply = new Promise<{ track: true; id: number }>(done => { resolve = done; });
  window.dlsitePlayer.sleepTimer = {
    read: async () => operation === "读取" ? reply : null,
    set: () => reply,
    onExpired: () => vi.fn(),
    onTrackCleared(listener) { cleared = listener; return vi.fn(); },
  };
  const { result, rerender } = renderHook(native => useSleepTimer(vi.fn(), "audio", native), { initialProps: true });
  if (operation === "设置") {
    await act(async () => {});
    act(() => { void result.current.change("track"); });
  }
  act(() => result.current.handoffWebTrack());
  rerender(false);
  if (operation === "读取") act(() => cleared(8));
  await act(async () => resolve({ track: true, id: 8 }));
  if (operation === "设置") act(() => cleared(8));
  expect(result.current.timer).toEqual({ track: true });
  act(() => { expect(result.current.finishWebTrack()).toBe(true); });
  expect(result.current.finishWebTrack()).toBe(false);
});

it("交接网页前已被切歌清除的本轨定时不会被旧读取答复重新激活", async () => {
  let resolve!: (timer: { track: true; id: number }) => void;
  let cleared!: (id: number) => void;
  window.dlsitePlayer.sleepTimer = {
    read: () => new Promise(done => { resolve = done; }), set: vi.fn(),
    onExpired: () => vi.fn(),
    onTrackCleared(listener) { cleared = listener; return vi.fn(); },
  };
  const { result, rerender } = renderHook(track => useSleepTimer(vi.fn(), track, true), { initialProps: "a" });
  act(() => cleared(8));
  rerender("b");
  act(() => result.current.handoffWebTrack());
  await act(async () => resolve({ track: true, id: 8 }));
  expect(result.current.timer).toBeNull();
});

it.each([true, false])("移动端视频启用播完本轨时先取消后台倒计时，初始状态读取成功 %s", async readable => {
  const stop = vi.fn();
  const set = vi.fn().mockResolvedValue(null);
  window.dlsitePlayer.sleepTimer = {
    read: async () => {
      if (!readable) throw new Error("timer state unavailable");
      return { minutes: 15, deadline: Date.now() + 60_000 };
    }, set,
    onExpired: () => vi.fn(),
  };
  await act(async () => { render(<QuickTimer stop={stop} track="movie" />); });
  click("定时关闭");
  await act(async () => { click("播完本轨暂停"); });
  expect(set).toHaveBeenCalledExactlyOnceWith(null);
  click("定时关闭");
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("播完本轨暂停");
  advance(60_000);
  expect(stop).not.toHaveBeenCalled();
});

it("只接受有效分钟数，重新计时替换旧时间，取消后不会停止后续播放", () => {
  const stop = vi.fn();
  render(<Player stop={stop} />);
  for (const input of ["", "0", "-2", "1.5", "1441"]) {
    enter(input);
    expect(screen.getByRole("button", { name: "开始定时" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("1–1440");
  }
  enter("1");
  click("开始定时");
  advance(30_000);
  expect(screen.getByRole("timer")).toHaveTextContent("00:30");
  enter("1440");
  click("重新计时");
  advance(30_000);
  expect(screen.getByRole("timer")).toHaveTextContent("23:59:30");
  enter("");
  click("取消定时");
  advance(86_400_000);
  expect(stop).not.toHaveBeenCalled();
  expect(screen.queryByRole("timer")).toBeNull();
});

it("离开设置后按原时间停止最新的播放会话，倒计时只触发一次", () => {
  const first = vi.fn(), current = vi.fn();
  const { rerender } = render(<Player stop={first} />);
  enter("1");
  click("开始定时");
  advance(30_000);
  rerender(<Player stop={current} settings={false} />);
  advance(29_999);
  expect(current).not.toHaveBeenCalled();
  advance(1);
  expect(current).toHaveBeenCalledOnce();
  expect(first).not.toHaveBeenCalled();
  advance(60_000);
  expect(current).toHaveBeenCalledOnce();
});

it("手机重建页面时恢复倒计时，丢弃旧回调，取消失败仍保留原定时", async () => {
  const stop = vi.fn();
  const first = { minutes: 5, deadline: Date.now() + 90_000 };
  const next = { minutes: 2, deadline: Date.now() + 120_000 };
  const callbacks: ((deadline: number) => void)[] = [];
  const set = vi.fn().mockResolvedValueOnce(next).mockRejectedValueOnce(new Error());
  window.dlsitePlayer.sleepTimer = {
    read: async () => first, set,
    onExpired(listener) { callbacks.push(listener); return vi.fn(); },
  };
  await act(async () => { render(<Player stop={stop} />); });
  expect(screen.getByRole("timer")).toHaveTextContent("01:30");
  expect(screen.getByLabelText("定时分钟数")).toHaveValue(5);
  enter("2");
  await act(async () => { click("重新计时"); });
  expect(set).toHaveBeenCalledWith(2);
  await act(async () => { click("取消定时"); });
  expect(set).toHaveBeenCalledWith(null);
  expect(screen.getByRole("alert")).toHaveTextContent("取消定时失败");
  act(() => callbacks.forEach(callback => callback(first.deadline)));
  expect(stop).not.toHaveBeenCalled();
  act(() => callbacks.forEach(callback => callback(next.deadline)));
  expect(stop).toHaveBeenCalledOnce();
  expect(screen.queryByRole("timer")).toBeNull();
  advance(120_000);
  expect(stop).toHaveBeenCalledOnce();
});
