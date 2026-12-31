import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { channels } from "../../../src/main/ipc/channels";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function startImport(platform: string, rejectStop = false) {
  let finish!: (result: unknown) => void;
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
    if (channel === channels.libraryScan) return new Promise<unknown>(resolve => { finish = resolve; });
    if (channel === channels.libraryScanStop && rejectStop) throw new Error("停止请求未送达。");
    if (channel === channels.settingsGet) return null;
    return [];
  });
  let progress!: (data: unknown) => void;
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.stubGlobal("dlsitePlayer", {
    invoke, isMobile: true, isTauri: true, platform,
    on: (channel: string, listener: (payload: unknown) => void) => {
      if (channel === channels.libraryScanProgress) progress = listener;
      return () => {};
    },
  });
  localStorage.setItem("mobile.showLocalLibrary", "true");
  render(<App />);
  const click = async (name: string) => {
    const button = await screen.findByRole("button", { name });
    await act(async () => { fireEvent.click(button); });
  };
  await click("本机");
  await click("导入文件");
  const report = (phase: string, batch = 32) => act(() => {
    progress({
      phase, batch, visitedDirectories: 0, visitedFiles: 0, worksFound: 0, unclassifiedPaths: 0,
      ...(phase === "copying" || phase === "paused" ? { totalFiles: 2, copiedBytes: 2 ** 21 } : {}),
    });
  });
  return { invoke, click, report, complete: (result: unknown) => act(async () => { finish(result); }) };
}

it.each(["ios", "android"])("%s 选取时不提供暂停停止，复制可控，停止以实际结果为准", async platform => {
  const { invoke, click, report, complete } = await startImport(platform);
  expect(screen.getByText("等待系统选取并准备文件…")).toBeVisible();
  expect(screen.queryByRole("button", { name: /^(暂停|停止)$/ })).toBeNull();
  report("preparing");
  expect(screen.getByText("正在核对所选文件…")).toBeVisible();
  report("copying");
  expect(screen.getByText(/正在复制.*1 \/ 2.*2.0 MB/)).toBeVisible();
  await click("暂停");
  expect(invoke).toHaveBeenCalledWith(channels.libraryScanPause, { batch: 32 });
  report("paused");
  expect(screen.getByText(/复制已暂停/)).toBeVisible();
  expect(screen.getByRole("progressbar", { name: "本机文件处理进度" })).toHaveAttribute("aria-valuetext", expect.stringContaining("复制已暂停"));
  await click("继续");
  expect(invoke).toHaveBeenCalledWith(channels.libraryScanResume, { batch: 32 });
  report("copying");
  report("completed", 31);
  const before = invoke.mock.calls.filter(([channel]) => channel === channels.libraryListWorks).length;
  await click("停止");
  expect(invoke).toHaveBeenCalledWith(channels.libraryScanStop, { batch: 32 });
  report("completed");
  expect(screen.getByText("正在停止导入…")).toBeVisible();
  expect(screen.queryByRole("button", { name: /^(暂停|停止)$/ })).toBeNull();
  await complete({ cancelled: false, stopped: true, rootPath: null, works: [] });
  expect(screen.getByText("导入已停止，本次没有新增作品。")).toBeVisible();
  report("started");
  expect(screen.getByText("导入已停止，本次没有新增作品。")).toBeVisible();
  expect(invoke.mock.calls.filter(([channel]) => channel === channels.libraryListWorks)).toHaveLength(before);
  await click("导入文件");
  report("copying");
  expect(screen.queryByRole("button", { name: /^(暂停|停止)$/ })).toBeNull();
  await complete({ cancelled: true, rootPath: null, works: [] });
  expect(screen.queryByText(/已停止|等待系统/)).toBeNull();
});

it.each([false, true])("停止请求晚于入库时只显示真实完成结果，命令失败为 %s", async rejectStop => {
  const { click, report, complete } = await startImport("ios", rejectStop);
  report("copying");
  report("started");
  expect(screen.getByText("正在为导入文件建立索引…")).toBeVisible();
  await click("停止");
  if (rejectStop) {
    expect(screen.getByText("停止请求未送达。")).toBeVisible();
    expect(screen.getByRole("button", { name: "停止" })).toBeEnabled();
  }
  await complete({ cancelled: false, rootPath: "/imports/album", works: [{
    id: "local:1", title: "合成音轨", sourceType: "local", workKind: "folder", language: "zh",
    audioCount: 1, videoCount: 0, imageCount: 0, mediaFiles: [], subtitleFiles: [],
  }] });
  expect(await screen.findByText("已导入 1 个作品。")).toBeVisible();
  expect(screen.queryByText(/已停止|正在停止|停止请求未送达/)).toBeNull();
});

it.each(["ios", "android"])("%s 隐藏最后一份导入后仍能在来源中恢复，永久删除必须再次确认", async platform => {
  const root = { id: 7, name: "雨声", type: "local", workDirectoryDepth: 0, path: "/imports/batch/雨声",
    status: "available", imported: true, workCount: 1 };
  const manageImport = vi.fn(async (id, op) => {
    expect(id).toBe(root.id);
    root.status = op === "hide" ? "removed" : op === "restore" ? "available" : "deleted";
  });
  const invoke = vi.fn(async (channel: string) => {
    if (channel === channels.libraryListRoots) return root.status === "deleted" ? [] : [{ ...root }];
    if (channel === channels.settingsGet) return null;
    return [];
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.stubGlobal("dlsitePlayer", { invoke, on: () => () => {}, isMobile: true, isTauri: true, manageImport, platform });
  localStorage.setItem("mobile.showLocalLibrary", "true");
  render(<App />);
  const click = async (name: string | RegExp) => {
    const button = await screen.findByRole("button", { name });
    await act(async () => { fireEvent.click(button); });
  };
  await click("本机");
  const show = async (name: string) => {
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await click(/^来源/);
    await click(name);
  };
  const hide = async () => {
    await show("隐藏 雨声");
    expect(screen.getByRole("alertdialog")).toHaveTextContent("仍占用本机空间");
    await click("隐藏作品");
  };
  await hide();
  await show("管理副本 雨声");
  await click("恢复作品");
  await hide();
  await show("管理副本 雨声");
  await click("删除副本");
  expect(manageImport.mock.calls).toEqual([[7, "hide"], [7, "restore"], [7, "hide"]]);
  expect(within(screen.getByRole("alertdialog")).getByRole("button", { name: "取消" })).toHaveFocus();
  await click("确认永久删除");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(manageImport).toHaveBeenLastCalledWith(7, "delete");
  expect(screen.queryByRole("button", { name: /^来源/ })).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith(channels.libraryScan, expect.anything());
});
