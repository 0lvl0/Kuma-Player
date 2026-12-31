import { isCancelledError, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import {
  OfflineDownloadPicker, OfflineFileManager, useOfflineDownloads,
} from "../../../src/renderer/components/OfflineLibrary";
import { offlineFiles, offlineIndex, summarize } from "../../../src/renderer/hooks/offlineCatalog";
import type { OfflineAlbum, OfflineStore } from "../../../src/shared/offline";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const selected = [1, 2].map(i => ({ id: "track" + i, relativePath: i + ".mp3" }));
const source: LibraryWorkSummary = {
  id: "kikoeru:root-1:7", sourceType: "kikoeru", workKind: "folder", externalId: "7", title: "雨声",
  creator: null, coverPath: null, rjCode: null, language: "ja", metadataJson: null,
  audioCount: 2, videoCount: 0, imageCount: 0, hasSubtitles: false, progress: 0,
  mediaFiles: selected.map(track => ({ ...track, sizeBytes: 10, type: "audio", path: "test", url: "test" })),
  subtitleFiles: [],
};
function album(title: string, n = 1): OfflineAlbum {
  return {
    work: { ...source, id: "local:offline:" + title, title, sourceType: "local", audioCount: n,
      mediaFiles: [], filesDeferred: true },
    files: selected.slice(0, n).map(track => ({ relativePath: track.relativePath, type: "audio", sizeBytes: 10 })),
  };
}
const first = album("雨夜");
const second = album("夜风");
const byId = (id: string | undefined) => [first, second].filter(a => a.work.id === id);
const detail = (albums: OfflineAlbum[]) => ({ albums, availableBytes: 2 ** 30 });
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const pressure = () => act(() => {
  window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: "memory-warning" }));
});

function mount(visible = true) {
  const client = new QueryClient();
  const store = {
    summary: vi.fn<NonNullable<OfflineStore["summary"]>>(async () => [first, second].map(summarize)),
    list: vi.fn<OfflineStore["list"]>(async id => detail(byId(id))),
    progress: vi.fn(async () => null),
    download: vi.fn<OfflineStore["download"]>(),
    cancel: vi.fn(), remove: vi.fn(),
  };
  const onChange = vi.fn();
  const onRemoved = vi.fn();
  function View({ show }: { show: boolean }) {
    const downloads = useOfflineDownloads(store, show, onChange, onRemoved);
    if (downloads.source) return <OfflineDownloadPicker source={downloads.source} downloads={downloads} onOpen={vi.fn()} />;
    if (downloads.album) return <OfflineFileManager downloads={downloads} album={downloads.album}
      playing={false} onBack={() => downloads.setManaging("")} />;
    return <>
      <button onClick={() => downloads.setSource(source)}>下载</button>
      {show && <>
        <button disabled={downloads.index.isFetching} onClick={() => void downloads.index.refetch()}>刷新</button>
        {downloads.status}
        {downloads.works.map(work => <article key={work.id}>
          {work.title}{downloads.footer(work, () => downloads.setManaging(work.id))}
        </article>)}
      </>}
    </>;
  }
  const app = (show: boolean) => <QueryClientProvider client={client}><View show={show} /></QueryClientProvider>;
  const { rerender } = render(app(visible));
  return { store, client, onChange, onRemoved, show: (value: boolean) => rerender(app(value)) };
}

it("回访目录复用摘要，管理只读一个作品，内存警告保留当前明细和已访问作品的摘要", async () => {
  const { store, client, show } = mount();
  await screen.findByText("雨夜");
  show(false);
  show(true);
  expect(screen.getByText("夜风")).toBeVisible();
  expect(store.summary).toHaveBeenCalledExactlyOnceWith(false);
  expect(store.list).not.toHaveBeenCalled();
  expect(JSON.stringify(client.getQueryData(offlineIndex))).not.toContain("1.mp3");

  click("管理离线文件 雨夜");
  await screen.findByRole("checkbox");
  click("返回离线下载");
  click("管理离线文件 雨夜");
  expect(screen.getByRole("checkbox")).toBeEnabled();
  expect(store.list).toHaveBeenCalledExactlyOnceWith(first.work.id);
  click("返回离线下载");
  click("管理离线文件 夜风");
  await screen.findByRole("checkbox");
  pressure();
  expect(client.getQueryData(offlineFiles(first.work.id))).toBeUndefined();
  expect(client.getQueryData(offlineFiles(second.work.id))).toBeDefined();
  expect(screen.getByRole("checkbox")).toBeEnabled();
  click("返回离线下载");
  show(false);
  pressure();
  expect(client.getQueryData(offlineFiles(second.work.id))).toBeUndefined();
  show(true);
  expect(screen.getByText("雨夜")).toBeVisible();
  expect(store.summary).toHaveBeenCalledTimes(1);
  click("管理离线文件 雨夜");
  await screen.findByRole("checkbox");
  expect(store.list.mock.calls).toEqual([[first.work.id], [second.work.id], [first.work.id]]);
});

it("只有缺失文件时才提示从在线作品详情补齐，管理页仍可移除记录", async () => {
  const { store } = mount();
  await screen.findByText("雨夜");
  store.list.mockResolvedValueOnce(detail([{ ...first, files: [{ ...first.files[0], missing: true }] }]));
  click("管理离线文件 雨夜");
  expect(await screen.findByText(/在线作品详情.*下载到本机/)).toBeVisible();
  fireEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByRole("button", { name: /移除所选/ })).toBeEnabled();
  click("返回离线下载");
  click("管理离线文件 夜风");
  await screen.findByRole("checkbox");
  expect(screen.queryByText(/在线作品详情/)).toBeNull();
});

it("刷新失败明确标出上次记录，原地重试后显示实际缺失文件", async () => {
  const { store } = mount();
  await screen.findByText("雨夜");
  store.summary.mockRejectedValueOnce(new Error("暂时繁忙"))
    .mockResolvedValueOnce([{ ...summarize(first), missing: true, sizeBytes: 0 }]);
  click("刷新");
  expect(await screen.findByRole("alert")).toHaveTextContent("上次记录");
  expect(screen.getByText("雨夜")).toBeVisible();
  click("重新加载");
  await screen.findByText(/部分文件缺失/);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(store.summary.mock.calls).toEqual([[false], [true], [true]]);
  expect(store.list).not.toHaveBeenCalled();
});

it("核对离线文件后，重开详情立即排除缺失音轨，恢复后重新显示，正常作品继续复用目录", async () => {
  const { store, client } = mount();
  await screen.findByText("雨夜");
  const track = source.mediaFiles[0];
  const manifest = (id: string) => [channels.libraryWorkFiles, id];
  const files = (available: boolean) => ({ mediaFiles: available ? [track] : [], subtitleFiles: [] });
  const read = vi.fn(async () => files(true));
  const options = { queryKey: manifest(first.work.id), queryFn: read, staleTime: 30_000 };
  await client.fetchQuery(options);
  client.setQueryData(manifest(second.work.id), files(true));
  client.setQueryData(manifest("local:root-1:other"), files(true));

  store.summary.mockResolvedValueOnce([{ ...summarize(first), missing: true, sizeBytes: 0 }, summarize(second)]);
  read.mockResolvedValueOnce(files(false));
  click("刷新");
  await screen.findByText(/部分文件缺失/);
  expect(client.getQueryData(options.queryKey)).toBeUndefined();
  expect(await client.fetchQuery(options)).toEqual(files(false));
  expect(await client.fetchQuery(options)).toEqual(files(false));

  click("刷新");
  await waitFor(() => expect(screen.queryByText(/部分文件缺失/)).toBeNull());
  expect(await client.fetchQuery(options)).toEqual(files(true));
  expect(read).toHaveBeenCalledTimes(3);
  expect(await client.fetchQuery({ ...options, queryKey: manifest(second.work.id) })).toEqual(files(true));
  expect(await client.fetchQuery({ ...options, queryKey: manifest("local:root-1:other") })).toEqual(files(true));
  expect(read).toHaveBeenCalledTimes(3);
  expect(store.list).not.toHaveBeenCalled();
});

it("刷新期间未完成的旧目录读取不能写回已核实缺失的音轨", async () => {
  const { store, client } = mount();
  await screen.findByText("雨夜");
  const queryKey = [channels.libraryWorkFiles, first.work.id];
  let finish!: () => void;
  const oldRead = client.fetchQuery({ queryKey, queryFn: () => new Promise(resolve => {
    finish = () => resolve({ mediaFiles: source.mediaFiles, subtitleFiles: [] });
  }) }).catch(isCancelledError);
  store.summary.mockResolvedValueOnce([{ ...summarize(first), missing: true, sizeBytes: 0 }, summarize(second)]);
  click("刷新");
  await screen.findByText(/部分文件缺失/);
  const after = { mediaFiles: [], subtitleFiles: [] };
  client.setQueryData(queryKey, after);
  finish();
  expect(await oldRead).toBe(true);
  expect(client.getQueryData(queryKey)).toEqual(after);
});

it("单部文件核对失败时保留记录并禁止移除，重试不影响另一部作品", async () => {
  const { store, client } = mount();
  await screen.findByText("雨夜");
  click("管理离线文件 雨夜");
  await screen.findByRole("checkbox");
  click("返回离线下载");
  await client.invalidateQueries({ queryKey: offlineFiles(first.work.id), refetchType: "none" });
  store.list.mockRejectedValueOnce(new Error("读取中断"));
  click("管理离线文件 雨夜");
  expect(await screen.findByRole("alert")).toHaveTextContent("上次记录");
  expect(screen.getByRole("checkbox")).toBeDisabled();
  click("重新加载");
  await waitFor(() => expect(screen.getByRole("checkbox")).toBeEnabled());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(store.list.mock.calls.every(([id]) => id === first.work.id)).toBe(true);
  expect(store.summary).toHaveBeenCalledTimes(1);
});

it("取消且没有新增时只反馈结果，不刷新摘要、明细或更改作品", async () => {
  const { store, onChange } = mount(false);
  store.download.mockResolvedValueOnce({ id: first.work.id, added: 0, cancelled: true });
  click("下载");
  fireEvent.click(await screen.findByRole("checkbox", { name: "选择 1.mp3" }));
  click("下载所选文件");
  await screen.findByText("已取消，已保存 0 个文件");
  expect(onChange).toHaveBeenCalledExactlyOnceWith("「雨声」已取消，已保存 0 个文件", false, undefined, undefined);
  expect(store.list).toHaveBeenCalledExactlyOnceWith(source.id);
  expect(store.summary).not.toHaveBeenCalled();
  expect(screen.getByRole("checkbox", { name: "选择 1.mp3" })).toBeChecked();
});

it("逐文件保存后中断，保留待下载选择，重试只补剩余文件且清除旧错误", async () => {
  const { store, onChange } = mount(false);
  const complete = album("雨夜", 2);
  store.list.mockResolvedValueOnce(detail([])).mockResolvedValueOnce(detail([first]))
    .mockResolvedValueOnce(detail([complete]));
  store.download.mockRejectedValueOnce(new Error("下载中断"))
    .mockResolvedValueOnce({ id: first.work.id, added: 1, cancelled: false });
  click("下载");
  fireEvent.click(await screen.findByRole("checkbox", { name: "选择 1.mp3" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "选择 2.mp3" }));
  click("下载所选文件");
  await screen.findByText("下载中断");
  expect(onChange).toHaveBeenCalledWith("「雨声」下载中断", true, first.work.id, first.work);
  expect(screen.getByRole("checkbox", { name: "选择 2.mp3" })).toBeChecked();
  click("下载所选文件");
  await screen.findByText("已离线保存 1 个文件");
  expect(store.download.mock.calls[1][0].selected).toEqual([selected[1]]);
  expect(screen.queryByText("下载中断")).toBeNull();
  expect(onChange).toHaveBeenLastCalledWith("「雨声」已离线保存 1 个文件", false, first.work.id, complete.work);
  expect(store.summary).not.toHaveBeenCalled();
  expect(store.list.mock.calls).toEqual([[source.id], [source.id], [source.id]]);
});

it("移除最后一个文件只修订该卡片，不重复读取离线列表", async () => {
  const { store, onChange, onRemoved } = mount();
  await screen.findByText("雨夜");
  click("管理离线文件 雨夜");
  fireEvent.click(await screen.findByRole("checkbox"));
  store.list.mockResolvedValueOnce(detail([]));
  click("移除所选（1）");
  click("确认移除（1）");
  await screen.findByText("夜风");
  expect(screen.queryByText("雨夜")).toBeNull();
  expect(onRemoved).toHaveBeenCalledExactlyOnceWith(first.work.id, ["1.mp3"]);
  expect(onChange).toHaveBeenCalledExactlyOnceWith("已移除所选本机文件", false, first.work.id, null);
  expect(store.list.mock.calls).toEqual([[first.work.id], [first.work.id]]);
  expect(store.summary).toHaveBeenCalledTimes(1);
});

it("较早的慢刷新不能把刚补好的文件覆盖回旧记录", async () => {
  const { store, client } = mount();
  await screen.findByText("雨夜");
  const complete = album("雨夜", 2);
  let finish!: (value: ReturnType<typeof summarize>[]) => void;
  store.summary.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  store.list.mockResolvedValueOnce(detail([first])).mockResolvedValueOnce(detail([complete]));
  store.download.mockResolvedValueOnce({ id: first.work.id, added: 1, cancelled: false });
  click("刷新");
  click("下载");
  fireEvent.click(await screen.findByRole("checkbox", { name: "选择 2.mp3" }));
  click("下载所选文件");
  await screen.findByText("已离线保存 1 个文件");
  click("关闭离线下载");
  const directory = [channels.libraryWorkFiles, first.work.id];
  const latest = { mediaFiles: source.mediaFiles, subtitleFiles: [] };
  client.setQueryData(directory, latest);
  await act(async () => finish([first, second].map(summarize)));
  expect(client.getQueryData(directory)).toEqual(latest);
  expect(client.getQueryData(offlineIndex)).toEqual([complete, second].map(summarize));
  expect(await screen.findByText(/2 项 ·/)).toBeVisible();
});

it("关闭选择器后的部分取消照常确认已保存文件，内存回收不打断结果核对", async () => {
  const { store, client, onChange } = mount(false);
  let finish!: (value: Awaited<ReturnType<OfflineStore["download"]>>) => void;
  let check!: (value: ReturnType<typeof detail>) => void;
  store.download.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  store.list.mockResolvedValueOnce(detail([])).mockImplementationOnce(() => new Promise(resolve => { check = resolve; }));
  click("下载");
  fireEvent.click(await screen.findByRole("checkbox", { name: "选择 1.mp3" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "选择 2.mp3" }));
  click("下载所选文件");
  await waitFor(() => expect(store.download).toHaveBeenCalled());
  click("关闭离线下载");
  await act(async () => finish({ id: first.work.id, added: 1, cancelled: true }));
  await waitFor(() => expect(store.list).toHaveBeenLastCalledWith(first.work.id));
  pressure();
  await act(async () => check(detail([first])));
  expect(onChange).toHaveBeenCalledExactlyOnceWith("「雨声」已取消，已保存 1 个文件", false, first.work.id, first.work);
  await waitFor(() => expect(client.getQueryData(offlineFiles(first.work.id))).toBeUndefined());
  expect(store.summary).not.toHaveBeenCalled();
});

it("后台另有下载时可以先勾选下一部作品，任务释放后沿用选择", async () => {
  const { store, client } = mount(false);
  click("下载");
  const option = await screen.findByRole("checkbox", { name: "选择 1.mp3" });
  await act(async () => {
    client.setQueryData(["offline-progress"], {
      workId: "kikoeru:root-1:9", title: "夜风", relativePath: "1.mp3", bytes: 1, completed: 1, total: 2,
    });
  });
  await screen.findByText("夜风");
  fireEvent.click(option);
  expect(option).toBeChecked();
  expect(button("下载所选文件")).toBeDisabled();
  await act(async () => { client.setQueryData(["offline-progress"], null); });
  await waitFor(() => expect(button("下载所选文件")).toBeEnabled());
  expect(option).toBeChecked();
  expect(store.download).not.toHaveBeenCalled();
});

it("管理入口暂时找不到这部作品时给出重试，不留空白页或误删卡片", async () => {
  const { store, onRemoved } = mount();
  await screen.findByText("雨夜");
  store.list.mockResolvedValueOnce(detail([]));
  click("管理离线文件 雨夜");
  expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法读取离线文件");
  click("重新加载");
  expect(await screen.findByRole("checkbox")).toBeEnabled();
  click("返回离线下载");
  expect(screen.getByText("雨夜")).toBeVisible();
  expect(onRemoved).not.toHaveBeenCalled();
});
