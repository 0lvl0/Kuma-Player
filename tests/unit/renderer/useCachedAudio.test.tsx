import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useCachedAudio } from "../../../src/renderer/hooks/useCachedAudio";
import type { LibraryMediaItem } from "../../../src/shared/types";

const files: LibraryMediaItem[] = Array.from({length: 1300}, (_, i) => ({
  type: "audio", url: "http://nas.invalid/" + i, path: String(i), relativePath: i + ".mp3",
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("空缓存不会重绘详情，后续仍能标记命中、保留失败前状态和移除被清理的标记", async () => {
  const album = files.slice(0, 40);
  const invoke = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([9])
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([]);
  let refresh!: () => void;
  vi.stubGlobal("dlsitePlayer", { isMobile: true, supportsMediaCache: true, invoke,
    on: (_: string, callback: () => void) => { refresh = callback; return () => {}; } });
  let renders = 0;
  const { result } = renderHook(() => {
    renders++;
    return useCachedAudio("remote", album);
  });
  const initial = result.current;
  await act(async () => {});
  expect(invoke).toHaveBeenCalledOnce();
  expect(renders).toBe(1);
  expect(result.current).toBe(initial);
  await act(async () => refresh());
  expect(result.current.has(album[9])).toBe(true);
  await act(async () => refresh());
  expect(result.current.has(album[9])).toBe(true);
  await act(async () => refresh());
  expect(result.current).toBe(initial);
});

it("只保留两批并发检查，合并连续通知，返回页面后重新核对", async () => {
  let refresh!: () => void;
  let pending = 0;
  let peak = 0;
  const invoke = vi.fn(async (_: string, {tracks}: {tracks: unknown[]}) => {
    peak = Math.max(++pending, peak);
    await new Promise(resolve => setTimeout(resolve, 5));
    pending--;
    return [0, tracks.length - 1, tracks.length, -1];
  });
  const unsubscribe = vi.fn();
  const page = document.createElement("section");
  page.className = "mobile-page";
  page.setAttribute("inert", "");
  const pane = {current:page};
  vi.stubGlobal("dlsitePlayer", {isMobile:true, supportsMediaCache:true, invoke,
    on: (_: string, fn: () => void) => { refresh = fn; return unsubscribe; }});
  const {result, unmount} = renderHook(() => useCachedAudio("remote", files, pane));
  expect(invoke).not.toHaveBeenCalled();
  act(() => page.removeAttribute("inert"));
  await waitFor(() => expect(result.current.size).toBe(12));
  expect(peak).toBe(2);
  expect(invoke).toHaveBeenCalledTimes(6);
  expect(result.current.has(files.at(-1)!)).toBe(true);
  act(() => {
    page.setAttribute("inert", "");
    for (let i = 0; i < 12; i++) refresh();
  });
  expect(invoke).toHaveBeenCalledTimes(6);
  act(() => page.removeAttribute("inert"));
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(12));
  expect(peak).toBe(2);
  unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("切换作品或卸载后，旧的 5,000 首查询不会继续排队", async () => {
  const pending: Array<() => void> = [];
  const invoke = vi.fn(() => new Promise<number[]>(resolve => pending.push(() => resolve([0]))));
  vi.stubGlobal("dlsitePlayer", { isTauri:true, supportsMediaCache:true, invoke, on: () => () => {} });
  const list = Array.from({ length: 5000 }, (_,i) => files[i % files.length]);
  const {result, rerender} = renderHook((key: string) => useCachedAudio(key, list), {initialProps:"remote"});
  expect(invoke).toHaveBeenCalledTimes(2);
  rerender("local:root-2");
  await act(async () => { for (const finish of pending) finish(); });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(result.current.size).toBe(0);
});
