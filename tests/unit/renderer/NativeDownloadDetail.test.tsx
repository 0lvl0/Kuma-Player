import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import type { NasDownloadJob, NasDownloadNativeConfig, NasDownloadPreview, NasWorkInventory } from "../../../src/shared/nasDownload";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../../src/shared/types";
import { KikoeruSourceHint, useKikoeruSource } from "../../../src/renderer/components/KikoeruSourceHint";
import { NasDownloadJobs, nasDownloadTargetKey } from "../../../src/renderer/components/NasDownloadJobs";
import { NasSaveButton, nasConnectionChanged } from "../../../src/renderer/components/NasSaveButton";
import { useNasDownloadJobs } from "../../../src/renderer/hooks/useNasDownloadJobs";

const target: NasDownloadNativeConfig = {
  mode: "native", serviceUrl: "http://127.0.0.1:8888", hasToken: false, kikoeruRootId: 12,
  rootFolderName: "音声", watcherEnabled: true, independentServiceUrl: "https://independent.example.test", independentHasToken: true,
};
const activeRoot = { id: target.kikoeruRootId, path: target.serviceUrl };
const source = { sourceUrl: "https://api.asmr-200.com", workId: "RJ01000001" };
const work = {
  sourceType: "kikoeru", id: "kikoeru:root-2:1000001", rootPaths: [source.sourceUrl], rjCode: source.workId,
  title: "测试音声", workKind: "folder", externalId: "1000001", language: "ja", creator: null, coverPath: null,
  audioCount: 2, imageCount: 0, videoCount: 0, hasSubtitles: false, progress: 0, mediaFiles: [], subtitleFiles: [],
  metadataJson: { kikoeruWorkId: "1000001" },
} satisfies LibraryWorkSummary;
const preview: NasDownloadPreview = {
  ...source, title: work.title, manifestId: "fixture", totalFiles: 2, totalBytes: 3, unknownSizeFiles: 0,
  entries: [{ type: "file", path: "01.wav", size: 1 }, { type: "file", path: "02.wav", size: 2 }],
};
const missing: NasWorkInventory = {
  workId: source.workId, state: "missing", indexed: false, inLibrary: false, destination: null, job: null, message: null,
};
const pending: NasDownloadJob = {
  ...source, id: "test-job", title: work.title, state: "scan_pending", retryInSeconds: 3, totalFiles: 1, completedFiles: 1,
  currentFile: null, destination: source.workId, totalBytes: 1, downloadedBytes: 1, createdAt: "", updatedAt: "", error: null,
};

function install(overrides: Record<string, () => unknown> = {}) {
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
    if (overrides[channel]) return overrides[channel]();
    if (channel === channels.nasDownloadConfig) return target;
    if (channel === channels.nasDownloadJobs) return [];
    if (channel === channels.nasDownloadInventory) return missing;
    if (channel === channels.nasDownloadPreview) return preview;
    if (channel === channels.nasDownloadEnqueue) return { ...pending, state: "queued", serverAccepted: true };
    throw new Error(channel);
  });
  window.dlsitePlayer = { supportsNasDownload: true, invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn(() => vi.fn()) };
  return invoke;
}

afterEach(() => { localStorage.clear(); vi.useRealTimers(); });

it("更换目录时可以取消并保留勾选，提交失败时留在选择目录界面", async () => {
  const invoke = install({
    [channels.nasDownloadNativeTargets]: () => ({ serverUrl: target.serviceUrl, libraries: [target.rootFolderName, "备用库"] }),
    [channels.nasDownloadConfigure]: () => { throw new Error("目录已被移除"); },
  });
  render(<NasSaveButton work={work} root={activeRoot} />);
  fireEvent.click(await screen.findByRole("button", { name: "保存到自建库" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: "选择 02.wav" }));
  fireEvent.click(screen.getByRole("button", { name: "更换目录" }));
  const directory = await screen.findByRole("combobox", { name: "作品根目录" });
  expect(directory).toHaveValue(target.rootFolderName);
  fireEvent.change(directory, { target: { value: "备用库" } });
  fireEvent.click(screen.getByRole("button", { name: "继续选择文件" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("目录已被移除");
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfigure,
    { mode: "native", kikoeruRootId: activeRoot.id, rootFolderName: "备用库" });
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(screen.getByRole("checkbox", { name: "选择 02.wav" })).not.toBeChecked();
  expect(screen.getByRole("dialog")).toHaveTextContent(target.rootFolderName);
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
});

it("首次读取目录失败可重试，单目录默认选中，关闭后迟到的库存结果不再弹出选文件", async () => {
  let resolve!: (result: NasWorkInventory) => void;
  const read = vi.fn().mockRejectedValueOnce(new Error("请先登录"))
    .mockResolvedValue({ serverUrl: target.serviceUrl, libraries: [target.rootFolderName] });
  const invoke = install({
    [channels.nasDownloadConfig]: () => ({ serviceUrl: "", hasToken: false }),
    [channels.nasDownloadNativeTargets]: read,
    [channels.nasDownloadConfigure]: () => target,
    [channels.nasDownloadInventory]: () => new Promise(done => { resolve = done; }),
  });
  render(<NasSaveButton work={work} root={activeRoot} />);
  fireEvent.click(await screen.findByRole("button", { name: "保存到自建库" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("请先登录");
  fireEvent.click(screen.getByRole("button", { name: "重新读取目录" }));
  expect(await screen.findByRole("combobox", { name: "作品根目录" })).toHaveValue(target.rootFolderName);
  fireEvent.click(screen.getByRole("button", { name: "继续选择文件" }));
  fireEvent.click(await screen.findByRole("button", { name: "关闭下载内容选择" }));
  await act(async () => resolve(missing));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadPreview, expect.anything());
});

it.each([true, false])("原生模式使用 Kikoeru 目标，不需要独立服务令牌，目录监控=%s", async watcherEnabled => {
  const invoke = install({ [channels.nasDownloadConfig]: () => ({ ...target, watcherEnabled, independentHasToken: false }) });
  render(<NasSaveButton work={work} root={activeRoot} />);
  fireEvent.click(await screen.findByRole("button", { name: "保存到自建库" }));
  const dialog = await screen.findByRole("dialog", { name: "选择下载内容" });
  expect(dialog).toHaveTextContent(target.rootFolderName);
  expect(dialog).toHaveTextContent(target.serviceUrl);
  expect(dialog).not.toHaveTextContent(target.independentServiceUrl);
  expect(dialog).toHaveAccessibleDescription(/请等待服务端确认/);
  expect(dialog).not.toHaveTextContent(/可关闭此页|可退出/);
  expect(dialog).toHaveAccessibleDescription(watcherEnabled ? /目录监控已开启/ : /目录监控未开启/);
  fireEvent.click(await within(dialog).findByRole("checkbox", { name: "选择 02.wav" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "保存所选内容" }));
  await screen.findByRole("button", { name: "排队中" });
  const hint = screen.getByRole("status");
  expect(hint).toHaveTextContent(/Kikoeru 已接收任务。可关闭此页或退出播放器，服务端会继续下载/);
  if (!watcherEnabled) expect(hint).toHaveTextContent(/目录监控未开启.*重新打开播放器.*扫描入库/);
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadPreview, source);
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadEnqueue, {
    ...source, manifestId: preview.manifestId, selectedPaths: ["01.wav"],
  });
});

it("提交中和未确认回执都不承诺可退出，刷新确认后才显示后台下载提示和当前文件进度", async () => {
  let resolve!: (value: NasDownloadJob) => void;
  const waiting: NasDownloadJob = { ...pending, state: "preparing", serverAccepted: false, completedFiles: 0 };
  const invoke = install({
    [channels.nasDownloadEnqueue]: () => new Promise(done => { resolve = done; }),
    [channels.nasDownloadJobs]: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([
      { ...pending, state: "downloading", serverAccepted: true, totalFiles: 4, completedFiles: 1, currentFilePercent: 50 },
    ]),
  });
  render(<NasSaveButton work={work} root={activeRoot} />);
  fireEvent.click(await screen.findByRole("button", { name: "保存到自建库" }));
  fireEvent.click(await screen.findByRole("button", { name: "保存所选内容" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything()));
  expect(screen.getByRole("dialog")).toHaveTextContent(/暂时不要退出/);
  expect(screen.getByRole("button", { name: "关闭下载内容选择" })).toBeDisabled();
  await act(async () => resolve(waiting));
  expect(screen.getByRole("button", { name: "等待服务端确认" })).toBeDisabled();
  expect(screen.queryByText(/可关闭此页|可退出/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "刷新任务" }));
  expect(await screen.findByText(/可关闭此页或退出播放器/)).toBeVisible();
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1.5");
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuemax", "4");
  expect(screen.getByText("当前文件约 50%")).toBeVisible();
  expect(invoke.mock.calls.filter(([channel]) => channel === channels.nasDownloadEnqueue)).toHaveLength(1);
});

it("丢失的原生任务明确要求重新选择，不自动续传或扩大下载范围", async () => {
  const lost = { ...pending, state: "failed", resubmitRequired: true, error: "Kikoeru 已无此任务。" };
  const invoke = install({
    [channels.nasDownloadJobs]: () => [lost],
    [channels.nasDownloadInventory]: () => ({ ...missing, job: lost }),
  });
  render(<><Jobs config={target} /><NasSaveButton work={work} root={activeRoot} /></>);
  expect(await screen.findByText(/请回到原作品页重新选择文件/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /重试下载/ })).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "重新选择文件" }));
  const confirm = await screen.findByRole("button", { name: "保存所选内容" });
  expect(confirm).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox", { name: "选择 02.wav" }));
  fireEvent.click(confirm);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadEnqueue, {
    ...source, manifestId: preview.manifestId, selectedPaths: ["02.wav"],
  }));
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadRetry, expect.anything());
});

it.each(["unknown", "exists", "changed"])("重新提交丢失任务时再次检查库存和任务，阻止 %s", async result => {
  const lost = { ...pending, state: "failed", resubmitRequired: true };
  const before = { ...missing, job: lost };
  const changed = result === "changed" ? { ...before, job: { ...lost, id: "other" } } : { ...before, state: result };
  const invoke = install({
    [channels.nasDownloadJobs]: () => [lost],
    [channels.nasDownloadInventory]: vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(before).mockResolvedValue(changed),
  });
  render(<NasSaveButton work={work} root={activeRoot} />);
  fireEvent.click(await screen.findByRole("button", { name: "重新选择文件" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: "选择 01.wav" }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "保存所选内容" })); });
  if (result === "unknown") expect(screen.getByRole("alert")).toHaveTextContent(/暂时无法确认/);
  if (result === "exists") expect(screen.getByRole("button", { name: "已入库" })).toBeDisabled();
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadRetry, expect.anything());
});

it("外部删除后，旧的已完成任务不阻止手动重新选择和保存，未知状态仍须先检查", async () => {
  const completed = { ...pending, state: "completed" };
  let state = "unknown";
  const invoke = install({
    [channels.nasDownloadJobs]: () => [completed],
    [channels.nasDownloadInventory]: () => ({ ...missing, state, job: completed }),
  });
  render(<NasSaveButton work={work} root={activeRoot} />);
  const check = await screen.findByRole("button", { name: "重新检查库存" });
  expect(screen.queryByRole("button", { name: "保存到自建库" })).toBeNull();
  state = "missing";
  fireEvent.click(check);
  const again = await screen.findByRole("button", { name: "保存到自建库" });
  expect(again).toBeEnabled();
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadPreview, expect.anything());
  fireEvent.click(again);
  fireEvent.click(await screen.findByRole("checkbox", { name: "选择 02.wav" }));
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  fireEvent.click(screen.getByRole("button", { name: "保存所选内容" }));
  await screen.findByRole("button", { name: "排队中" });
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadEnqueue, {
    ...source, manifestId: preview.manifestId, selectedPaths: ["01.wav"],
  });
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadRetry, expect.anything());
});

it("同一服务器切换根目录后关闭原预览，忽略前一目标的提交前检查", async () => {
  let config = target;
  let resolve!: (inventory: NasWorkInventory) => void;
  const inventory = vi.fn(async () => missing);
  const invoke = install({ [channels.nasDownloadConfig]: () => config, [channels.nasDownloadInventory]: inventory });
  render(<NasSaveButton work={work} root={activeRoot} />);
  fireEvent.click(await screen.findByRole("button", { name: "保存到自建库" }));
  const confirm = await screen.findByRole("button", { name: "保存所选内容" });
  inventory.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  fireEvent.click(confirm);
  config = { ...target, rootFolderName: "备选目录" };
  await act(async () => nasConnectionChanged(config));
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => resolve(missing));
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  fireEvent.click(await screen.findByRole("button", { name: "保存到自建库" }));
  expect(await screen.findByRole("dialog")).toHaveTextContent(config.rootFolderName);
});

it("下载目标已入库时不会把另一个正在浏览的库作为播放来源", async () => {
  const root: LibraryRootSummary = {
    id: 42, type: "kikoeru", path: "http://127.0.0.1:9999", name: "另一座库", status: "available",
    workDirectoryDepth: 1, workCount: 0, lastScannedAt: null, lastSeenAt: null, lastError: null,
  };
  const invoke = install({ [channels.nasDownloadInventory]: () => ({
    ...missing, state: "exists", indexed: true, mediaStatus: "present", kikoeru: { state: "missing" },
  }) });
  function Detail() {
    const lookup = useKikoeruSource(work, root);
    return <><NasSaveButton root={activeRoot} work={work} lookup={lookup} />
      {lookup && <KikoeruSourceHint source={lookup} onOpen={vi.fn()} />}</>;
  }
  render(<QueryClientProvider client={new QueryClient()}><Detail /></QueryClientProvider>);
  expect(await screen.findByRole("button", { name: "已入库" })).toBeDisabled();
  expect(screen.getByText("下载目标已收录，当前 Kikoeru 尚未收录。")).toBeVisible();
  expect(screen.queryByRole("button", { name: "打开自建版本" })).toBeNull();
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadInventory, {
    workId: source.workId, kikoeruRootId: root.id, includeDownloader: true, followKikoeru: true,
  });
});

function Jobs({ config }: { config: NasDownloadNativeConfig }) {
  const targetKey = nasDownloadTargetKey(config);
  const controller = useNasDownloadJobs(true, targetKey);
  return <NasDownloadJobs key={targetKey} targetKey={targetKey} native={config} controller={controller} switching={false} />;
}

it("等待自动入库期间只轮询，超时后可重试入库，不重复下载", async () => {
  vi.useFakeTimers();
  const list = vi.fn().mockResolvedValueOnce([pending]).mockResolvedValue([{ ...pending, retryInSeconds: null, error: "超时" }]);
  const invoke = install({ [channels.nasDownloadJobs]: list, [channels.nasDownloadRetry]: () => ({ ...pending, state: "completed" }) });
  await act(async () => { render(<Jobs config={target} />); });
  expect(screen.getByText("正在核对入库")).toBeVisible();
  expect(screen.queryByRole("button", { name: /重试入库/ })).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /重试入库/ })); });
  expect(screen.getByText("已入库")).toBeVisible();
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadRetry, { jobId: pending.id });
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
});

it("即使已有同编号索引，也要等原生任务确认全部所选音视频后才显示已入库", async () => {
  let job = pending;
  const invoke = install({
    [channels.nasDownloadInventory]: () => ({ ...missing, state: "exists", indexed: true, job }),
    [channels.nasDownloadJobs]: () => [job],
    [channels.nasDownloadRetry]: () => (job = { ...pending, state: "completed" }),
  });
  render(<NasSaveButton work={work} root={activeRoot} />);
  expect(await screen.findByRole("button", { name: "等待入库" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "已入库" })).toBeNull();
  job = { ...pending, retryInSeconds: null, error: "尚未扫描完成" };
  fireEvent.click(screen.getByRole("button", { name: "重新检查库存" }));
  fireEvent.click(await screen.findByRole("button", { name: "重试入库" }));
  expect(await screen.findByRole("button", { name: "已入库" })).toBeDisabled();
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadRetry, { jobId: pending.id });
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
});

it.each([0, 2])("原生任务与详情都按文件数显示已处理进度 %i / 5，不推测字节数", async completedFiles => {
  install({ [channels.nasDownloadJobs]: () => [{ ...pending, state: "downloading", totalFiles: 5, completedFiles,
    totalBytes: 100000, downloadedBytes: 0 }] });
  render(<><Jobs config={target} /><NasSaveButton work={work} root={activeRoot} /></>);
  expect(await screen.findByRole("button", { name: "下载中" })).toBeDisabled();
  const bars = screen.getAllByRole("progressbar", { name: `${pending.workId} 文件进度` });
  expect(bars).toHaveLength(2);
  for (const bar of bars) {
    expect(bar).toHaveAttribute("aria-valuemax", "5");
    expect(bar).toHaveAttribute("aria-valuenow", String(completedFiles));
  }
  expect(screen.getAllByText(`已处理 ${completedFiles} / 5 个文件`)).toHaveLength(2);
  expect(screen.getByRole("listitem")).not.toHaveTextContent(/\d (B|KB|MB|GB)/);
});

it("移出列表的记录按原生根目录隔离，旧独立服务继续按地址隔离", async () => {
  install({ [channels.nasDownloadJobs]: () => [{ ...pending, state: "completed" }] });
  const view = render(<Jobs config={target} />);
  fireEvent.click(await screen.findByRole("button", { name: /移出列表/ }));
  expect(screen.queryByText(work.title)).toBeNull();
  view.rerender(<Jobs config={{ ...target, rootFolderName: "备选目录" }} />);
  await waitFor(() => expect(screen.getByText(work.title)).toBeVisible());
  expect(nasDownloadTargetKey({ serviceUrl: target.serviceUrl, hasToken: true })).toBe(target.serviceUrl);
});
