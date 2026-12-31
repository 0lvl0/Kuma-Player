import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { useLibrarySearch } from "../../../src/renderer/hooks/useLibrarySearch";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const works: LibraryWorkSummary[] = ["标题", "另一部"].map((title, index) => ({
  id: `local:${index}`, title, sourceType: "local", externalId: null, rjCode: null, workKind: "folder",
  language: "ja", creator: null, coverPath: null, audioCount: 1, imageCount: 0, videoCount: 0,
  hasSubtitles: false, progress: 0, mediaFiles: [], subtitleFiles: [], metadataJson: null, filesDeferred: true,
}));
const hits = [["local:0", [[0, "海风.wav"]]], ["local:1", [[0, null]]]];
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(120); });
const pressure = () => window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: "memory-warning" }));
const search = (query: string, revision = 1, items = works) => ({ query, revision, items });
function setup(mobile: boolean, invoke: ReturnType<typeof vi.fn>) {
  vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: mobile, invoke });
  return renderHook(({ query, revision, items }) => useLibrarySearch(items, query, revision), {
    initialProps: search("海风"),
  });
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([false, true])("折返复用在途和已完成的文件搜索，每个视图仍只显示自己的作品，移动端 %s", async mobile => {
  let finish!: (value: unknown) => void;
  const invoke = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const { result, rerender } = setup(mobile, invoke);
  await tick();
  rerender(search(""));
  rerender(search(" 海风  海风 "));
  await tick();
  expect(result.current.pending).toBe(true);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(channels.librarySearchMedia, { terms: ["海风"] });
  await act(async () => finish(hits));
  expect(result.current.works).toHaveLength(2);
  rerender(search(""));
  rerender(search("海风", 1, works.slice(1)));
  expect(result.current.works).toEqual([works[1]]);
  expect(result.current.pending).toBe(false);
  await tick();
  expect(invoke).toHaveBeenCalledOnce();
});

it("索引变化后忽略旧结果，失败不作为空命中复用", async () => {
  let old!: (value: unknown) => void;
  const invoke = vi.fn().mockImplementationOnce(() => new Promise(resolve => { old = resolve; }))
    .mockRejectedValueOnce(new Error("暂时不可用")).mockResolvedValueOnce(hits.slice(1));
  const { result, rerender } = setup(true, invoke);
  await tick();
  rerender(search("海风", 2));
  await act(async () => old(hits));
  expect(result.current.pending).toBe(true);
  expect(result.current.works).toEqual([]);
  await tick();
  expect(result.current.failed).toBe(true);
  rerender(search("", 2));
  rerender(search("海风", 2));
  await tick();
  expect(result.current.works).toEqual([works[1]]);
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("后台刷新不清空当前查询，移除作品或主动切词立即生效", async () => {
  let finish!: (value: unknown) => void;
  const invoke = vi.fn().mockResolvedValueOnce(hits)
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { result, rerender } = setup(true, invoke);
  await tick();
  expect(result.current.works).toHaveLength(2);
  rerender(search("海风", 2));
  expect(result.current.pending).toBe(true);
  expect(result.current.works).toHaveLength(2);
  await tick();
  rerender(search("海风", 2, works.slice(0, 1)));
  expect(result.current.works).toEqual([works[0]]);
  rerender(search("海风", 2));
  await act(async () => finish(hits.slice(1)));
  expect(result.current.pending).toBe(false);
  expect(result.current.works).toEqual([works[1]]);
  rerender(search("海风", 3));
  rerender(search("星夜", 3));
  expect(result.current.pending).toBe(true);
  expect(result.current.works).toEqual([]);
});

it.each([false, true])("内存警告回收可复用结果，保留当前正在阅读的命中，警告发生在读取期间 %s", async during => {
  let finish!: (value: unknown) => void;
  const invoke = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(hits);
  const { result, rerender } = setup(true, invoke);
  await tick();
  if (during) pressure();
  await act(async () => finish(hits));
  if (!during) pressure();
  rerender(search("海风"));
  expect(result.current.works).toHaveLength(2);
  rerender(search(""));
  rerender(search("海风"));
  expect(result.current.pending).toBe(true);
  await tick();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("按最近使用顺序控制可复用查询数量，超大命中仅供当前页面使用", async () => {
  const invoke = vi.fn().mockResolvedValue([]);
  const { result, rerender } = setup(true, invoke);
  await tick();
  for (let i = 1; i <= 8; i++) {
    rerender(search(String(i)));
    await tick();
  }
  rerender(search("海风"));
  expect(result.current.pending).toBe(true);
  invoke.mockResolvedValueOnce([["local:0", [[0, "风".repeat(1024 * 1024)]]]]);
  await tick();
  expect(result.current.works).toHaveLength(1);
  rerender(search(""));
  rerender(search("海风"));
  expect(result.current.pending).toBe(true);
  rerender(search("8"));
  expect(result.current.pending).toBe(false);
});
