import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import App from "../../../src/renderer/App";
import { useWorkFavorites } from "../../../src/renderer/components/WorkFavorites";
import type { FavoriteWork, LibraryWorkSummary } from "../../../src/shared/types";

function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const rows = (...ids: string[]): FavoriteWork[] => ids.map(id => ({ id, remote: null }));
const card = (id: string) => ({ id, title: id });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("我喜欢的与列表刷新交错", () => {
  async function setup() {
    const client = new QueryClient();
    const error = vi.fn();
    const read = vi.fn(async () => rows("甲", "乙", "丙"));
    const save = vi.fn(async () => {});
    vi.stubGlobal("dlsitePlayer", { invoke: (name: string) => name === channels.favoriteList ? read() : save() });
    const { result } = renderHook(() => useWorkFavorites(error), {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.entries).toHaveLength(3));
    const toggle = (id: string, liked: boolean) => result.current.controls.toggle(card(id), liked);
    return { result, read, save, error, toggle };
  }

  it("爱心保存重试成功只撤销同一作品的失败提示，并保留其他新通知", async () => {
    const { error, save, toggle } = await setup();
    let notice: string | null = null;
    error.mockImplementation(next => { notice = typeof next === "function" ? next(notice) : next; });
    const fail = async (id: string) => {
      save.mockRejectedValueOnce(new Error("保存失败"));
      await toggle(id, false);
    };
    await act(async () => {
      await fail("甲");
      await toggle("乙", false);
      expect(notice).toContain("未能保存喜欢的作品");
      await toggle("甲", false);
      expect(notice).toBeNull();
      await fail("丙");
      notice = "新的同步提示";
      await toggle("丙", false);
      expect(notice).toBe("新的同步提示");
    });
  });

  it("刷新接纳其他新条目，按完成顺序合并成功的多次修改，保留保存失败的条目", async () => {
    const { read, save, result, error, toggle } = await setup();
    const delayed = deferred<FavoriteWork[]>();
    const saving = deferred<void>();
    read.mockReturnValueOnce(delayed.promise);
    save.mockReturnValueOnce(saving.promise);
    const first = toggle("丙", false);
    const refresh = result.current.refetch();
    await act(async () => {
      saving.resolve();
      await first;
      await toggle("丁", true);
      save.mockRejectedValueOnce(new Error("写入失败"));
      await toggle("乙", false);
      await toggle("甲", false);
      await toggle("甲", true);
    });
    await waitFor(() => expect(result.current.entries).toEqual(rows("甲", "丁", "乙")));
    expect(result.current.controls.disabled).toBe(false);
    expect(error).toHaveBeenCalledOnce();
    await act(async () => { delayed.resolve(rows("戊", "甲", "乙", "丙")); await refresh; });
    await waitFor(() => expect(result.current.entries).toEqual(rows("甲", "丁", "戊", "乙")));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => { await result.current.refetch(); });
    await waitFor(() => expect(result.current.entries).toEqual(rows("甲", "乙", "丙")));
  });

  it.each([false, true])("读取先完成，随后确认的取消仍生效，同一轮回执 %s", async together => {
    const { read, save, result, toggle } = await setup();
    const delayed = deferred<FavoriteWork[]>();
    const saving = deferred<void>();
    read.mockReturnValueOnce(delayed.promise);
    save.mockReturnValueOnce(saving.promise);
    const refresh = result.current.refetch();
    const write = toggle("丙", false);
    await act(async () => {
      delayed.resolve(rows("丁", "丙"));
      if (!together) await refresh;
      saving.resolve();
      await Promise.all([refresh, write]);
    });
    await waitFor(() => expect(result.current.entries).toEqual(rows("丁")));
  });

  it("上一次刷新失败不打断后一次刷新期间的改动", async () => {
    const { read, result, toggle } = await setup();
    const older = deferred<FavoriteWork[]>();
    const latest = deferred<FavoriteWork[]>();
    read.mockReturnValueOnce(older.promise).mockReturnValueOnce(latest.promise);
    const first = result.current.refetch();
    const second = result.current.refetch();
    await act(async () => {
      older.reject(new Error("旧快照读取失败"));
      await toggle("丙", false);
      latest.resolve(rows("戊", "甲", "丙"));
      await Promise.all([first, second]);
    });
    await waitFor(() => expect(result.current.entries).toEqual(rows("戊", "甲")));
    expect(result.current.isError).toBe(false);
  });
});

it.each([false, true])("同名音轨搜索保留来源，操作指向各自的作品，移动端 %s", async mobile => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  if (mobile) vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const works: LibraryWorkSummary[] = ["https://library.test", "https://api.asmr-200.com"].map((path, index) => ({
    id: `kikoeru:root-${index + 1}:100001`, title: "同名作品", sourceType: "kikoeru", externalId: "100001",
    rjCode: "RJ100001", workKind: "folder", language: "ja", creator: null, coverPath: null, rootPaths: [path],
    audioCount: 1, imageCount: 0, videoCount: 0, hasSubtitles: false, progress: 0, lastPlayedAt: "2026-12-01T00:00:00Z",
    filesDeferred: true, subtitleFiles: [], mediaFiles: [], metadataJson: { kikoeruWorkId: "100001" },
  }));
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
    if (channel === channels.libraryListWorks) return works;
    if (channel === channels.librarySearchMedia) return works.map(work => [work.id, [[0, "01.海风.mp3"]]]);
    if (channel === channels.collectionList) return [{ id: 3, name: "睡前", workIds: [] }];
    if (channel === channels.settingsGet) return null;
    return [];
  });
  vi.stubGlobal("dlsitePlayer", { invoke, on: () => () => {}, isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin" });
  render(<App />);
  await screen.findAllByText("同名作品");
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索作品" }), { target: { value: "海风" } });
  await screen.findAllByText(/01\.海风\.mp3/);
  for (const [source, id] of [["Kikoeru", works[0].id], ["ASMR.ONE", "asmr.one:100001"]]) {
    const title = `同名作品 · ${source}`;
    const open = screen.getByRole("button", { name: `打开作品 ${title}` });
    expect(open).toHaveAttribute("aria-description", "音轨 · 01.海风.mp3");
    const item = within(open.closest("article")!);
    expect(item.getByText(/01\.海风\.mp3/).closest("small")).toHaveTextContent(
      mobile ? `${source} · 01.海风.mp3` : `${source} · 音轨 · 01.海风.mp3`,
    );
    fireEvent.click(item.getByRole("button", { name: `管理列表 ${title}` }));
    const dialog = screen.getByRole("dialog", { name: `${title} 列表操作` });
    expect(within(dialog).getByRole("combobox", { name: `${title} 加入列表` })).toBeVisible();
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(item.getByRole("button", { name: `加入我喜欢的 ${title}` }));
    expect(invoke).toHaveBeenCalledWith(channels.favoriteSet, expect.objectContaining({ id, liked: true }));
    expect(await item.findByRole("button", { name: `取消喜欢 ${title}` })).toBeEnabled();
  }
  expect(invoke.mock.calls.filter(([c]) => c === channels.librarySearchMedia)).toHaveLength(1);
  expect(invoke.mock.calls.some(([c]) => c === channels.libraryWorkFiles)).toBe(false);
});
