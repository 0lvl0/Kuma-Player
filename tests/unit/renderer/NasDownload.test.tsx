import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { useNasDownloadJobs } from "../../../src/renderer/hooks/useNasDownloadJobs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { normalizeNasWorkId, type NasDownloadConfig, type NasDownloadJob, type NasDownloadStatus, type NasDownloadPreview, type NasWorkInventory } from "../../../src/shared/nasDownload";
import { useKikoeruSource } from "../../../src/renderer/components/KikoeruSourceHint";
import { NasDownloadSettings } from "../../../src/renderer/components/NasDownloadSettings";
import { DetailCollectionButton } from "../../../src/renderer/components/DetailCollectionButton";
import { getNasDownloadSource, NasSaveButton } from "../../../src/renderer/components/NasSaveButton";
import { SettingsView } from "../../../src/renderer/components/SettingsView";
import { WorkDetail } from "../../../src/renderer/components/WorkDetail";
import type { WorkSummary } from "../../../src/renderer/components/types";

const config: NasDownloadConfig = { serviceUrl: "http://nas.example.test:8080", hasToken: true };
const status: NasDownloadStatus = { version: "1", proxyConfigured: true, proxyOnline: true, sourceOnline: true, kikoeruOnline: true, libraryWritable: true, freeBytes: 10 * 1024 ** 3, message: null };
const job: NasDownloadJob = {
  id: "job-1", workId: "RJ01000001", title: "示例音声", sourceUrl: "https://api.asmr-200.com", state: "downloading",
  totalFiles: 5, completedFiles: 2, totalBytes: 1000, downloadedBytes: 400,
  currentFile: "音声/01.wav", error: null, destination: null, createdAt: "2026-11-05T00:00:00Z", updatedAt: "2026-11-05T00:00:00Z",
};
const work: WorkSummary = {
  id: "kikoeru:root-2:1000001", sourceType: "kikoeru", externalId: "RJ01000001", rjCode: "RJ01000001",
  rootPaths: ["https://api.asmr-200.com"], title: "示例音声", creator: "示例社团", workKind: "folder", language: "ja",
  coverPath: null, audioCount: 0, imageCount: 0, videoCount: 0, hasSubtitles: false, progress: 0,
  mediaFiles: [], subtitleFiles: [], metadataJson: { kikoeruWorkId: "1000001" },
};
const inventory: NasWorkInventory = { workId: job.workId, state: "missing", inLibrary: false, indexed: false,
  destination: null, job: null, message: null };
const preview: NasDownloadPreview = {
  workId: job.workId, title: "中性测试文件", sourceUrl: job.sourceUrl, manifestId: "manifest-1",
  entries: [
    { path: "含 SE", type: "directory", size: null },
    { path: "含 SE/MP3", type: "directory", size: null },
    { path: "含 SE/MP3/01.mp3", type: "file", size: 100 },
    { path: "含 SE/MP3/02.mp3", type: "file", size: 150 },
    { path: "含 SE/WAV", type: "directory", size: null },
    { path: "含 SE/WAV/01.wav", type: "file", size: 1000 },
    { path: "无 SE", type: "directory", size: null },
    { path: "无 SE/MP3", type: "directory", size: null },
    { path: "无 SE/MP3/01.mp3", type: "file", size: 200 },
    { path: "无 SE/WAV", type: "directory", size: null },
    { path: "无 SE/WAV/01.wav", type: "file", size: null },
    { path: "Cover.jpg", type: "file", size: 10 },
  ],
  totalFiles: 6, totalBytes: 1460, unknownSizeFiles: 1,
};
const allScopes = ["含 SE", "无 SE", "Cover.jpg"];
function install(overrides: Record<string, (payload?: unknown) => unknown> = {}) {
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (overrides[channel]) return overrides[channel](payload);
    if (channel === channels.nasDownloadConfig) return config;
    if (channel === channels.nasDownloadJobs) return [];
    if (channel === channels.nasDownloadStatus) return status;
    if (channel === channels.nasDownloadConfigure) return config;
    if (channel === channels.nasDownloadInventory) return { ...inventory, workId: normalizeNasWorkId((payload as { workId: string }).workId) };
    if (channel === channels.nasDownloadPreview) return { ...preview, ...(payload as object) };
    if (channel === channels.nasDownloadEnqueue) return { ...job, state: "queued" };
    return null;
  });
  window.dlsitePlayer = { invoke: invoke as typeof window.dlsitePlayer.invoke, on: vi.fn(() => vi.fn()), supportsNasDownload: true };
  return invoke;
}
async function openSelection() {
  fireEvent.click(await screen.findByRole("button", { name: "保存到自建库" }));
  const dialog = await screen.findByRole("dialog", { name: "选择下载内容" });
  await within(dialog).findByRole("button", { name: "保存所选内容" });
  return dialog;
}
async function saveAllFiles() {
  const dialog = await openSelection();
  await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "保存所选内容" })); });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { resolve, reject, promise };
}

afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

describe("NAS download entry", () => {
  it("详情切换分屏宽度时保留播放列表草稿、焦点和自建库下载勾选，不重新加载预览", async () => {
    const invoke = install();
    const viewport = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", () => viewport);
    vi.stubGlobal("dlsitePlayer", { ...window.dlsitePlayer, isMobile: true, isTauri: true, platform: "ios" });
    const resize = (compact: boolean) => {
      viewport.matches = compact;
      act(() => { viewport.dispatchEvent(new Event("change")); });
    };
    try {
      render(<WorkDetail work={work} onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()} onDownload={vi.fn()}
        collectionAction={<DetailCollectionButton work={work} collections={[]} onAdd={vi.fn()} />} />);
      const trigger = screen.getByRole("button", { name: "添加到 Kuma 播放列表" });
      trigger.focus();
      fireEvent.click(trigger);
      const input = screen.getByRole("textbox", { name: "新列表名称" });
      fireEvent.change(input, { target: { value: "留到晚上" } });
      resize(true);
      expect(input).toHaveFocus();
      expect(input).toHaveValue("留到晚上");
      fireEvent.click(screen.getByRole("button", { name: "关闭列表选择" }));
      expect(trigger).toHaveFocus();

      const download = await screen.findByRole("button", { name: "下载" });
      fireEvent.click(download);
      fireEvent.click(await screen.findByRole("menuitem", { name: "保存到资源库" }));
      const dialog = await screen.findByRole("dialog", { name: "选择下载内容" });
      await within(dialog).findByRole("button", { name: "保存所选内容" });
      fireEvent.click(screen.getByRole("button", { name: "全不选" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "选择 无 SE/WAV" }));
      resize(false);
      expect(dialog).toBeVisible();
      expect(screen.getByRole("checkbox", { name: "选择 无 SE/WAV" })).toBeChecked();
      expect(screen.getByRole("checkbox", { name: "选择 含 SE" })).not.toBeChecked();
      expect(invoke.mock.calls.filter(([channel]) => channel === channels.nasDownloadPreview)).toHaveLength(1);
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(screen.getByRole("button", { name: "下载" })).toBe(download);
      fireEvent.click(download);
      expect(screen.getByRole("menuitem", { name: "缓存到本地" })).toBeDisabled();
      expect(screen.getByRole("menuitem", { name: "保存到资源库" })).toHaveFocus();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(download).toHaveFocus();
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("recognizes the actual ASMR source and RJ code, including legacy numeric IDs", () => {
    expect(getNasDownloadSource(work)).toEqual({ workId: "RJ01000001", sourceUrl: "https://api.asmr-200.com" });
    expect(getNasDownloadSource({ ...work, rjCode: null, externalId: "12345", metadataJson: null })?.workId).toBe("RJ012345");
    expect(getNasDownloadSource({ ...work, sourceType: "local" })).toBeNull();
    expect(getNasDownloadSource({ ...work, rootPaths: ["https://kikoeru.example.com"] })).toBeNull();
    expect(getNasDownloadSource({ ...work, rootPaths: ["https://api.asmr-200.com.evil.test"] })).toBeNull();
    expect(getNasDownloadSource({ ...work, rjCode: "VJ01000001" })).toBeNull();
    expect(getNasDownloadSource({ ...work, rjCode: "rj1234567", externalId: null, metadataJson: null })?.workId).toBe("RJ01234567");
  });

  it("integrates the button in ASMR work detail and hides it for NAS and local works", async () => {
    const invoke = install();
    const { rerender } = render(<WorkDetail work={work} onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()} />);
    const button = await screen.findByRole("button", { name: "保存到自建库" });
    expect(button).toHaveTextContent("保存到自建库");
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog", { name: "选择下载内容" });
    expect(within(dialog).getByText(config.serviceUrl)).toBeVisible();
    expect(dialog).toHaveAccessibleDescription(/此下载服务配置的 Kikoeru 自建库/);
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
    fireEvent.click(await screen.findByRole("button", { name: "保存所选内容" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadEnqueue, {
      workId: job.workId, sourceUrl: job.sourceUrl, manifestId: preview.manifestId, selectedPaths: allScopes,
    }));
    expect(await screen.findByRole("button", { name: "排队中" })).toHaveAccessibleDescription("2/5 个文件");
    expect(screen.getByText(/下载服务已接收任务。可关闭此页或退出播放器/)).toBeVisible();
    expect(screen.getByText("400 B / 1000 B")).toBeVisible();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "400");
    rerender(<WorkDetail work={{ ...work, rootPaths: ["https://kikoeru.example.com"] }} onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "保存到自建库" })).toBeNull();
  });

  it.each([{ serviceUrl: "", hasToken: false }, { serviceUrl: config.serviceUrl, hasToken: false }])(
    "hides NAS actions while loading and when configuration is incomplete ($serviceUrl)", async (saved) => {
      const read = deferred<NasDownloadConfig>();
      const invoke = install({ [channels.nasDownloadConfig]: () => read.promise });
      const { container } = render(<NasSaveButton work={work} />);
      expect(container).toBeEmptyDOMElement();
      await act(async () => read.resolve(saved));
      expect(container).toBeEmptyDOMElement();
      expect(invoke.mock.calls).toEqual([[channels.nasDownloadConfig]]);
    },
  );

  it("allows retrying an unreadable configuration before checking inventory", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("暂不可读")).mockResolvedValue(config);
    const invoke = install({ [channels.nasDownloadConfig]: read });
    render(<NasSaveButton work={work} root={{ id: 1, path: "http://127.0.0.1:8888" }} />);
    const retry = await screen.findByRole("button", { name: "重新读取下载设置" });
    expect(retry).toHaveAccessibleDescription("读取下载服务配置失败：暂不可读");
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadInventory, expect.anything());
    fireEvent.click(retry);
    expect(await screen.findByRole("button", { name: "保存到自建库" })).toBeEnabled();
    expect(read).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadInventory, { workId: job.workId });
  });

  it("displays an existing work and does not offer a duplicate download", async () => {
    const invoke = install({
      [channels.nasDownloadInventory]: () => ({ ...inventory, state: "exists", indexed: true }),
      [channels.nasDownloadJobs]: () => [{ ...job, workId: "rj1000001", state: "exists" }],
    });
    render(<NasSaveButton work={work} />);
    expect(await screen.findByRole("button", { name: "已入库" })).toBeDisabled();
    expect(screen.queryByText("自建库已有这部作品，无需重复下载。")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  });

  it("retries indexing existing files without a second download, until the index confirms the work", async () => {
    const pending = { ...job, state: "scan_pending" };
    const stored = { ...inventory, state: "exists", inLibrary: true, mediaStatus: "present", job: pending };
    const invoke = install({
      [channels.nasDownloadInventory]: vi.fn().mockResolvedValueOnce(stored).mockResolvedValue({ ...stored, indexed: true }),
      [channels.nasDownloadRetry]: () => pending,
    });
    render(<NasSaveButton work={work} />);
    fireEvent.click(await screen.findByRole("button", { name: "重试入库" }));
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadRetry, { jobId: job.id });
    expect(await screen.findByRole("button", { name: "重试入库" })).toHaveAccessibleDescription(/文件已保存，等待入库/);
    fireEvent.click(screen.getByRole("button", { name: "重新检查库存" }));
    expect(await screen.findByRole("button", { name: "已入库" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "重试入库" })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadPreview, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  });

  it("does not claim that files alone are indexed when there is no scan job", async () => {
    install({ [channels.nasDownloadInventory]: () => ({ ...inventory, state: "exists", inLibrary: true, mediaStatus: "present" }) });
    render(<NasSaveButton work={work} />);
    expect(await screen.findByRole("button", { name: "已有文件" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "已有文件" })).toHaveAccessibleDescription(/尚未确认 Kikoeru 收录/);
  });

  it("keeps manual scan retry available on older services without claiming media is present", async () => {
    const pending = { ...job, state: "scan_pending" };
    const invoke = install({
      [channels.nasDownloadInventory]: () => ({ ...inventory, state: "exists", inLibrary: true, job: pending }),
      [channels.nasDownloadRetry]: () => pending,
    });
    render(<NasSaveButton work={work} />);
    const retry = await screen.findByRole("button", { name: "重试入库" });
    expect(retry).toHaveAccessibleDescription(/旧版下载服务/);
    expect(retry).not.toHaveAccessibleDescription(/文件已保存/);
    expect(screen.getByRole("button", { name: "重新检查库存" })).toBeEnabled();
    await act(async () => { fireEvent.click(retry); });
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadRetry, { jobId: job.id });
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  });

  it.each([
    ["placeholder", /同名路径/], ["link", /链接/], ["unreadable", /读取权限/], [undefined, /旧版下载服务/],
  ] as const)("shows a visible warning for %s and lets the user recheck without enqueueing", async (mediaStatus, message) => {
    const check = vi.fn().mockResolvedValueOnce({ ...inventory, mediaStatus, destination: job.workId,
      state: mediaStatus ? "unknown" : "exists", inLibrary: mediaStatus ? null : true }).mockResolvedValue(inventory);
    const invoke = install({ [channels.nasDownloadInventory]: check });
    render(<NasSaveButton work={work} />);
    const button = await screen.findByRole("button", { name: "重新检查库存" });
    expect(button).toHaveAccessibleDescription(message);
    expect(button).not.toHaveAttribute("data-saved");
    expect(screen.getByText(message)).toBeVisible();
    expect(screen.queryByRole("button", { name: "已有文件" })).toBeNull();
    fireEvent.click(button);
    expect(await screen.findByRole("button", { name: "保存到自建库" })).toBeEnabled();
    expect(screen.queryByText(message)).toBeNull();
    expect(check).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadPreview, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  });

  it.each(["completed", "exists"])("does not confuse a historical %s job with current NAS inventory", async (state) => {
    const historical = { ...job, workId: "rj1000001", state };
    const invoke = install({
      [channels.nasDownloadInventory]: () => ({ ...inventory, job: historical }),
      [channels.nasDownloadJobs]: () => [historical],
    });
    render(<NasSaveButton work={work} />);
    expect(await screen.findByRole("button", { name: "重新检查库存" })).toHaveAccessibleDescription(/历史任务.*库存/);
    expect(screen.queryByRole("button", { name: "已入库" })).toBeNull();
    expect(screen.getByRole("button", { name: "重新检查库存" })).toBeEnabled();
    expect(screen.queryByText("自建库已有这部作品，无需重复下载。")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadPreview, expect.anything());
  });

  it("keeps the selected scope after a failed submission and retries that exact selection", async () => {
    const enqueue = vi.fn().mockRejectedValueOnce(new Error("下载服务不在线")).mockResolvedValueOnce({ ...job, state: "queued" });
    install({ [channels.nasDownloadEnqueue]: enqueue });
    render(<NasSaveButton work={work} />);
    await openSelection();
    fireEvent.click(screen.getByRole("button", { name: "全不选" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 无 SE/WAV" }));
    fireEvent.click(screen.getByRole("button", { name: "保存所选内容" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("提交自建库下载失败：下载服务不在线");
    expect(screen.getByRole("checkbox", { name: "选择 无 SE/WAV" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "选择 含 SE" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "保存所选内容" }));
    expect(await screen.findByRole("button", { name: "排队中" })).toHaveAccessibleDescription("2/5 个文件");
    const expected = { workId: job.workId, sourceUrl: job.sourceUrl, manifestId: preview.manifestId, selectedPaths: ["无 SE/WAV"] };
    expect(enqueue.mock.calls).toEqual([[expected], [expected]]);
  });

  it("does not let a stale poll erase a newly submitted task", async () => {
    const poll = deferred<NasDownloadJob[]>();
    install({ [channels.nasDownloadJobs]: () => poll.promise });
    render(<NasSaveButton work={work} />);
    await saveAllFiles();
    await screen.findByRole("button", { name: "排队中" });
    await act(async () => poll.resolve([]));
    expect(screen.getByRole("button", { name: "排队中" })).toHaveAccessibleDescription("2/5 个文件");
  });

  it("列表仍在读取时操作失败，已有任务和操作错误都保留", async () => {
    const poll=deferred<NasDownloadJob[]>();
    install({[channels.nasDownloadJobs]:()=>poll.promise,
      [channels.nasDownloadRetry]:()=>{throw new Error("暂不可用");}});
    const {result}=renderHook(()=>useNasDownloadJobs(true,config.serviceUrl));
    await act(async()=>{await result.current.perform("retry",{jobId:"other"});});
    await act(async()=>poll.resolve([job]));
    expect(result.current.jobs).toEqual([job]);
    expect(result.current.error).toContain("暂不可用");
    expect(result.current.refreshing).toBe(false);
  });

  it("手动刷新与暂停重叠时保留暂停后的行和未涉及的行", async () => {
    const poll=deferred<NasDownloadJob[]>();
    const paused={...job,state:"paused" as const};
    const other={...job,id:"other"};
    install({[channels.nasDownloadJobs]:()=>poll.promise,[channels.nasDownloadPause]:()=>paused});
    const {result}=renderHook(()=>useNasDownloadJobs(true,config.serviceUrl));
    await act(async()=>{await result.current.perform("pause",{jobId:job.id});});
    await act(async()=>poll.resolve([job,other]));
    expect(result.current.jobs).toEqual([paused,other]);
  });

  it("discards the previous work's pending submission after switching works", async () => {
    const enqueue = deferred<NasDownloadJob>();
    const invoke = install({ [channels.nasDownloadEnqueue]: () => enqueue.promise });
    const { rerender } = render(<NasSaveButton work={work} />);
    await saveAllFiles();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything()));
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-busy", "true");
    rerender(<NasSaveButton work={{ ...work, rjCode: "RJ01000002", externalId: "RJ01000002" }} />);
    await screen.findByRole("button", { name: "保存到自建库" });
    await act(async () => enqueue.resolve({ ...job, state: "completed" }));
    expect(screen.getByRole("button", { name: "保存到自建库" })).toBeEnabled();
    expect(screen.queryByText("所选文件已完整保存并加入 Kikoeru。")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows both NAS failures on touch screens and refreshes both queries on retry", async () => {
    const lookup = deferred<NasWorkInventory>();
    const list = vi.fn().mockRejectedValueOnce(new Error("下载服务请求超时")).mockResolvedValue([]);
    const check = vi.fn().mockReturnValueOnce(lookup.promise).mockResolvedValue(inventory);
    const invoke = install({ [channels.nasDownloadInventory]: check, [channels.nasDownloadJobs]: list });
    render(<NasSaveButton work={work} />);
    const button = await screen.findByRole("button", { name: "正在检查自建库…" });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    expect(button.querySelector(".work-detail-spin")).toBeVisible();
    await act(async () => lookup.resolve({ ...inventory, state: "unknown", message: "库存未确认" }));
    expect(button).toHaveAccessibleName("重新检查库存");
    expect(button.title).toContain("库存未确认");
    expect(button.title).toContain("下载服务请求超时");
    expect(button.firstElementChild).toHaveClass("nas-save-warning");
    expect(screen.getByRole("alert")).toHaveTextContent(/下载服务请求超时.*库存未确认/);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(button);
    expect(await screen.findByRole("button", { name: "保存到自建库" })).toBe(button);
    expect(button.querySelector(".nas-save-warning")).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadPreview, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  });

  it("详情断线时保留进度并停止提示可退出，刷新后重试同一个失败任务", async () => {
    vi.useFakeTimers();
    try {
      const list = vi.fn().mockResolvedValueOnce([job]).mockRejectedValueOnce(new Error("下载服务离线"))
        .mockResolvedValue([{ ...job, state: "failed", error: "磁盘空间不足", succeededFiles: 2, failedFiles: 1 }]);
      const invoke = install({ [channels.nasDownloadJobs]: list, [channels.nasDownloadRetry]: () => job });
      await act(async () => { render(<NasSaveButton work={work} />); });
      expect(screen.getByText(/可关闭此页/)).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(screen.getByRole("alert")).toHaveTextContent(/下载服务离线/);
      expect(screen.getByText(/上次读取的进度/)).toBeVisible();
      expect(screen.queryByText(/可关闭此页/)).toBeNull();
      expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "400");
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "刷新任务" })); });
      expect(screen.getByText("磁盘空间不足")).toBeVisible();
      expect(screen.getByText(/共 5 个文件 · 成功 2 · 失败 1 · 未完成 2/)).toBeVisible();
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试下载" })); });
      expect(invoke).toHaveBeenCalledWith(channels.nasDownloadRetry, { jobId: job.id });
      expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
      expect(screen.getByText(/可关闭此页/)).toBeVisible();
    } finally { vi.useRealTimers(); }
  });

  it.each([0, 100])("大小未知或仅有部分文件大小时按文件显示进度，暂停后继续原任务 (totalBytes=%i)", async totalBytes => {
    const invoke = install({
      [channels.nasDownloadJobs]: () => [{ ...job, state: "paused", totalBytes }],
      [channels.nasDownloadRetry]: () => job,
    });
    render(<NasSaveButton work={work} />);
    const resume = await screen.findByRole("button", { name: "继续下载" });
    expect(screen.getByText("已下载 400 B")).toBeVisible();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "2");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuemax", "5");
    expect(screen.queryByText(/可关闭此页/)).toBeNull();
    fireEvent.click(resume);
    expect(await screen.findByText(/可关闭此页/)).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadRetry, { jobId: job.id });
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  });

  it("waits for a manual jobs refresh when inventory returns before the task list", async () => {
    const slow = deferred<NasDownloadJob[]>();
    const retry = deferred<NasDownloadJob[]>();
    const list = vi.fn().mockReturnValueOnce(slow.promise).mockReturnValueOnce(retry.promise);
    const invoke = install({ [channels.nasDownloadJobs]: list });
    render(<NasSaveButton work={work} />);
    const button = await screen.findByRole("button", { name: "保存到自建库" });
    await act(async () => slow.reject(new Error("下载服务超时")));
    expect(button.querySelector(".nas-save-warning")).toBeVisible();
    await act(async () => { fireEvent.click(button); });
    expect(button).toBeDisabled();
    expect(button.querySelector(".work-detail-spin")).toBeVisible();
    await act(async () => retry.resolve([]));
    expect(button).toHaveAccessibleName("保存到自建库");
    expect(button).toBeEnabled();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadPreview, expect.anything());
  });

  it("blocks unknown inventory and permits a deliberate recheck", async () => {
    const check = vi.fn().mockResolvedValueOnce({ ...inventory, state: "unknown", message: "测试下载服务暂时不可达" }).mockResolvedValue(inventory);
    const invoke = install({ [channels.nasDownloadInventory]: check });
    render(<NasSaveButton work={work} />);
    const retry = await screen.findByRole("button", { name: "重新检查库存" });
    expect(retry).toHaveAccessibleDescription("测试下载服务暂时不可达");
    expect(screen.queryByRole("button", { name: "保存到自建库" })).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByRole("button", { name: "保存到自建库" })).toBeEnabled();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadPreview, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("allows rechecking after inventory IPC fails instead of treating the error as missing", async () => {
    const check = vi.fn().mockRejectedValueOnce(new Error("离线测试")).mockResolvedValue(inventory);
    const invoke = install({ [channels.nasDownloadInventory]: check });
    render(<NasSaveButton work={work} />);
    const retry = await screen.findByRole("button", { name: "重新检查库存" });
    expect(retry).toHaveAccessibleDescription("检查自建库失败：离线测试");
    expect(retry.querySelector(".nas-save-warning")).toBeVisible();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole("button", { name: "保存到自建库" })).toBeEnabled());
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  });

  it("checks again at confirmation and closes without enqueue if the work now exists", async () => {
    const check = vi.fn().mockResolvedValueOnce(inventory).mockResolvedValueOnce(inventory)
      .mockResolvedValueOnce({ ...inventory, state: "exists", indexed: true });
    const invoke = install({ [channels.nasDownloadInventory]: check });
    render(<NasSaveButton work={work} />);
    await saveAllFiles();
    expect(await screen.findByRole("button", { name: "已入库" })).toBeDisabled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("never enqueues when confirmation inventory becomes unknown", async () => {
    const check = vi.fn().mockResolvedValueOnce(inventory).mockResolvedValueOnce(inventory)
      .mockResolvedValue({ ...inventory, state: "unknown", message: "测试连接中断" });
    const invoke = install({ [channels.nasDownloadInventory]: check });
    render(<NasSaveButton work={work} />);
    await saveAllFiles();
    expect(await screen.findByRole("alert")).toHaveTextContent("测试连接中断");
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  });

  it("keeps the user's selection if an occupied path appears after preview", async () => {
    const check = vi.fn().mockResolvedValueOnce(inventory).mockResolvedValueOnce(inventory)
      .mockResolvedValueOnce({ ...inventory, state: "unknown", inLibrary: null, mediaStatus: "link" })
      .mockResolvedValue(inventory);
    const invoke = install({ [channels.nasDownloadInventory]: check });
    render(<NasSaveButton work={work} />);
    await openSelection();
    fireEvent.click(screen.getByRole("button", { name: "全不选" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 无 SE/WAV" }));
    fireEvent.click(screen.getByRole("button", { name: "保存所选内容" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/链接/);
    expect(screen.getByRole("checkbox", { name: "选择 无 SE/WAV" })).toBeChecked();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "保存所选内容" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadEnqueue,
      expect.objectContaining({ selectedPaths: ["无 SE/WAV"] })));
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.nasDownloadPreview)).toHaveLength(1);
  });

  it("keeps selections across ranges without mounting the entire manifest", async () => {
    const entries = Array.from({ length: 10_001 }, (_, i) => ({ path: i + ".wav", type: "file", size: 1 }));
    const invoke = install({ [channels.nasDownloadPreview]: () => ({ ...preview, entries, totalFiles: entries.length }) });
    render(<NasSaveButton work={work} />);
    const dialog = await openSelection();
    expect(dialog.querySelectorAll('input[type="checkbox"]')).toHaveLength(100);
    fireEvent.click(screen.getByRole("button", { name: "全不选" }));
    fireEvent.click(screen.getByLabelText("选择 0.wav"));
    fireEvent.change(screen.getByLabelText("切换根目录的显示范围"), { target: { value: "100" } });
    expect(screen.queryByLabelText("选择 0.wav")).toBeNull();
    fireEvent.click(screen.getByLabelText("选择 10000.wav"));
    fireEvent.click(screen.getByRole("button", { name: "保存所选内容" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadEnqueue,
      expect.objectContaining({ selectedPaths: ["0.wav", "10000.wav"] })));
  });

  it("supports partial directory selection and disables confirmation with no files", async () => {
    const invoke = install(); render(<NasSaveButton work={work} />);
    await openSelection();
    fireEvent.click(screen.getByRole("button", { name: "展开 含 SE/MP3" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 含 SE/MP3/01.mp3" }));
    expect(screen.getByRole("checkbox", { name: "选择 含 SE" })).toBePartiallyChecked();
    expect(screen.getByRole("checkbox", { name: "选择 含 SE/MP3" })).toBePartiallyChecked();
    expect(screen.getByRole("checkbox", { name: "选择 含 SE/WAV" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "全不选" }));
    expect(screen.getByRole("button", { name: "保存所选内容" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "保存所选内容" }));
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 含 SE/MP3" }));
    expect(screen.getByRole("checkbox", { name: "选择 含 SE/MP3/01.mp3" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "保存所选内容" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadEnqueue, {
      workId: job.workId, sourceUrl: job.sourceUrl, manifestId: preview.manifestId, selectedPaths: ["含 SE/MP3"],
    }));
  });

  it("submits only the chosen leaf when a folder is partially selected", async () => {
    const invoke = install(); render(<NasSaveButton work={work} />);
    await openSelection();
    fireEvent.click(screen.getByRole("button", { name: "全不选" }));
    fireEvent.click(screen.getByRole("button", { name: "展开 含 SE/MP3" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 含 SE/MP3/01.mp3" }));
    expect(screen.getByRole("checkbox", { name: "选择 含 SE/MP3" })).toBePartiallyChecked();
    expect(screen.getByRole("checkbox", { name: "选择 含 SE/MP3/02.mp3" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "保存所选内容" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadEnqueue, {
      workId: job.workId, sourceUrl: job.sourceUrl, manifestId: preview.manifestId, selectedPaths: ["含 SE/MP3/01.mp3"],
    }));
  });

  it("keeps preview failures visible and retries reading files without silently downloading everything", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("请升级下载服务")).mockResolvedValueOnce(preview);
    const invoke = install({ [channels.nasDownloadPreview]: load });
    render(<NasSaveButton work={work} />);
    fireEvent.click(await screen.findByRole("button", { name: "保存到自建库" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("读取下载内容失败：请升级下载服务");
    expect(screen.queryByRole("button", { name: "保存所选内容" })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "重新读取文件列表" }));
    expect(await screen.findByRole("button", { name: "保存所选内容" })).toBeEnabled();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("discards the previous work's pending preview after switching works", async () => {
    const pending = deferred<NasDownloadPreview>();
    const invoke = install({ [channels.nasDownloadPreview]: () => pending.promise });
    const { rerender } = render(<NasSaveButton work={work} />);
    fireEvent.click(await screen.findByRole("button", { name: "保存到自建库" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadPreview, { workId: job.workId, sourceUrl: job.sourceUrl }));
    rerender(<NasSaveButton work={{ ...work, rjCode: "RJ01000002", externalId: "RJ01000002" }} />);
    await screen.findByRole("button", { name: "保存到自建库" });
    await act(async () => pending.resolve(preview));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "保存到自建库" })).toBeEnabled();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  });

  it("can reopen a cancelled slow preview and ignores the old request while the new one is pending", async () => {
    const first = deferred<NasDownloadPreview>();
    const second = deferred<NasDownloadPreview>();
    const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    install({ [channels.nasDownloadPreview]: load });
    render(<NasSaveButton work={work} />);
    fireEvent.click(await screen.findByRole("button", { name: "保存到自建库" }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "关闭下载内容选择" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存到自建库" }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await act(async () => first.resolve({ ...preview, title: "旧预览" }));
    expect(screen.getByText("正在检查库存并读取作品文件…")).toBeVisible();
    expect(screen.queryByText(/旧预览/)).toBeNull();
    expect(screen.queryByRole("button", { name: "保存所选内容" })).toBeNull();
    await act(async () => second.resolve({ ...preview, title: "新预览", manifestId: "manifest-2" }));
    expect(await screen.findByRole("button", { name: "保存所选内容" })).toBeEnabled();
    expect(screen.getByText(`${job.workId} · 新预览`)).toBeVisible();
  });
});

describe("NAS download settings and jobs", () => {
  it("原生下载内置，无需开关，独立下载服务可直接添加，问号说明如何保存", async () => {
    const invoke = install({ [channels.nasDownloadConfig]: () => ({ serviceUrl: "", hasToken: false }) });
    render(<NasDownloadSettings />);
    expect(await screen.findByRole("button", { name: "添加下载服务" })).toBeEnabled();
    expect(screen.getByRole("heading", { name: "独立下载服务" })).toBeVisible();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    const help = screen.getByRole("button", { name: "了解独立下载服务" });
    fireEvent.focus(help);
    expect(screen.getByRole("tooltip")).toHaveTextContent(/Kikoeru 原生下载.*ASMR.ONE.*下载 → 保存到资源库/);
    fireEvent.keyDown(help, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadJobs);
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadNativeTargets, expect.anything());
  });

  it("已配置的独立服务忽略旧版关闭标记，保留连接、任务和作品保存入口", async () => {
    localStorage.setItem("nasDownload.enabled", "false");
    const invoke = install({ [channels.nasDownloadJobs]: () => [job] });
    const view = render(<NasDownloadSettings />);
    expect(await screen.findByText(job.title)).toBeVisible();
    expect(screen.getByLabelText("已保存的下载服务")).toHaveValue(config.serviceUrl);
    expect(screen.queryByRole("switch")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadConfigure, expect.anything());
    view.rerender(<NasSaveButton work={{ ...work, rjCode: "RJ01000002", externalId: "RJ01000002" }} />);
    expect(await screen.findByRole("button", { name: "保存到自建库" })).toBeEnabled();
  });

  it("移动端的独立下载服务入口直接进入连接设置，不再显示原生下载配置", async () => {
    install({ [channels.nasDownloadConfig]: () => ({ serviceUrl: "", hasToken: false }) });
    window.dlsitePlayer.isMobile = true;
    const navigate = vi.fn();
    const view = render(<SettingsView onMobileSectionChange={navigate} />);
    fireEvent.click(screen.getByRole("button", { name: "独立下载服务" }));
    expect(navigate).toHaveBeenCalledWith("nas");
    view.rerender(<SettingsView mobileSection="nas" onMobileSectionChange={navigate} />);
    expect(await screen.findByRole("button", { name: "添加下载服务" })).toBeEnabled();
    expect(screen.queryByRole("switch", { name: "启用自建库下载" })).toBeNull();
    expect(screen.queryByRole("form", { name: "Kikoeru 原生下载设置" })).toBeNull();
  });

  it("gates settings by host support and never populates the saved token", async () => {
    const invoke = install();
    window.dlsitePlayer.supportsNasDownload = false;
    const { rerender, container } = render(<SettingsView />);
    expect(screen.queryByRole("form", { name: "下载服务连接设置" })).toBeNull();
    window.dlsitePlayer.supportsNasDownload = true;
    rerender(<SettingsView />);
    expect(await screen.findByLabelText("已保存的下载服务")).toHaveValue(config.serviceUrl);
    expect(screen.queryByLabelText("下载服务 API 令牌")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "编辑下载服务" }));
    expect(screen.getByLabelText("下载服务地址")).toHaveValue(config.serviceUrl);
    expect(screen.getByLabelText("下载服务 API 令牌")).toHaveValue("");
    expect(screen.getByLabelText("下载服务 API 令牌")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("下载服务 API 令牌")).toHaveAttribute("placeholder", "令牌已安全保存，留空可继续使用");
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfig);
    expect(container.querySelector("form form")).toBeNull();
  });

  it("saves a new address and token, clears the input, and shows service health", async () => {
    const next = { ...config, serviceUrl: "http://nas.example.test:8081" };
    const invoke = install({ [channels.nasDownloadConfigure]: () => next });
    render(<NasDownloadSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "添加下载服务" }));
    expect(screen.getByLabelText("下载服务地址")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("下载服务地址"), { target: { value: next.serviceUrl } });
    fireEvent.change(screen.getByLabelText("下载服务 API 令牌"), { target: { value: "secret-new-token" } });
    expect(screen.queryByRole("button", { name: "检测下载服务" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存下载设置" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfigure, { serviceUrl: next.serviceUrl, token: "secret-new-token" }));
    expect(await screen.findByRole("status")).toHaveTextContent("下载设置已保存。");
    expect(screen.queryByLabelText("下载服务 API 令牌")).toBeNull();
    expect(screen.getByLabelText("已保存的下载服务")).toHaveValue(next.serviceUrl);
    const health = await screen.findByLabelText("下载服务状态");
    expect(health).toHaveTextContent("独立代理正常");
    expect(health).toHaveTextContent("剩余空间10.0 GB");
  });

  it("omits an empty token for the same service and keeps saved config after a connection failure", async () => {
    const invoke = install({ [channels.nasDownloadConfigure]: () => { throw new Error("代理不可用"); } });
    render(<NasDownloadSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑下载服务" }));
    fireEvent.click(screen.getByRole("button", { name: "保存下载设置" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("保存设置或连接下载服务失败：代理不可用");
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfigure, { serviceUrl: config.serviceUrl });
    expect(screen.getByLabelText("下载服务地址")).toHaveValue(config.serviceUrl);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByLabelText("已保存的下载服务")).toHaveValue(config.serviceUrl);
  });

  it("switches by address alone and ignores the old server's late response", async () => {
    const next = "https://backup.example.test";
    const old = deferred<NasDownloadJob[]>();
    const list = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue([]);
    const invoke = install({
      [channels.nasDownloadConfig]: () => ({ ...config, otherServiceUrls: [next] }),
      [channels.nasDownloadConfigure]: () => ({ serviceUrl: next, hasToken: true, status, otherServiceUrls: [config.serviceUrl] }),
      [channels.nasDownloadJobs]: list,
    });
    render(<NasDownloadSettings />);
    const picker = await screen.findByLabelText("已保存的下载服务");
    fireEvent.change(picker, { target: { value: next } });
    await waitFor(() => expect(picker).toHaveValue(next));
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfigure, { serviceUrl: next });
    await act(async () => old.resolve([job]));
    expect(list).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(job.title)).toBeNull();
    expect(screen.getByText(/还没有下载任务/)).toBeVisible();
  });

  it.each(["已缓存", "正在读取", "先离开设置", "无自建库时先离开设置"])("切换下载服务后重查同一作品，不复用旧服务的仓检结果（%s）", async timing => {
    const client = new QueryClient();
    const root = { id: 1, type: "kikoeru", path: "http://127.0.0.1:8081", name: "自建库", workDirectoryDepth: 1,
      status: "available", lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 0 } as const;
    const next = "https://backup.example.test";
    const standalone = timing === "无自建库时先离开设置";
    const leaveEarly = standalone || timing === "先离开设置";
    const old = deferred<void>();
    const save = deferred<void>();
    let switched = false;
    const check = vi.fn(async () => {
      const exists = !switched;
      if (exists && timing === "正在读取") await old.promise;
      return { ...inventory, kikoeru: { state: "missing" }, ...(exists ? { state: "exists", inLibrary: true, mediaStatus: "present" } : {}) };
    });
    const active = () => switched ? { serviceUrl: next, hasToken: true } : { ...config, otherServiceUrls: [next] };
    install({
      [channels.nasDownloadConfig]: active,
      [channels.nasDownloadInventory]: check,
      [channels.nasDownloadJobs]: () => !switched && leaveEarly ? [job] : [],
      [channels.nasDownloadConfigure]: async () => {
        if (leaveEarly) await save.promise;
        switched = true;
        return { ...active(), status };
      },
    });
    function Page({ settings }: { settings: boolean }) {
      const lookup = useKikoeruSource(settings ? null : work, standalone ? null : root);
      return settings ? <NasDownloadSettings /> : <NasSaveButton key={lookup?.key} work={work} lookup={lookup} />;
    }
    const page = (settings: boolean) => <QueryClientProvider client={client}><Page settings={settings} /></QueryClientProvider>;
    const view = render(page(false));
    await screen.findByRole("button", { name: timing === "正在读取" ? "正在检查自建库…" : "已有文件" });
    view.rerender(page(true));
    fireEvent.change(await screen.findByLabelText("已保存的下载服务"), { target: { value: next } });
    if (!leaveEarly) await screen.findByText("下载设置已保存。");
    view.rerender(page(false));
    if (leaveEarly) await screen.findByRole("button", { name: "已有文件" });
    await act(async () => { save.resolve(); old.resolve(); });
    expect(await screen.findByRole("button", { name: "保存到自建库" })).toBeEnabled();
    expect(check).toHaveBeenCalledTimes(standalone ? 3 : 2);
    const dialog = await openSelection();
    expect(within(dialog).getByText(next)).toBeVisible();
    expect(dialog).not.toHaveTextContent(config.serviceUrl);
    expect(dialog).not.toHaveTextContent(root.path);
  });

  it("切换服务时离开再回到设置，成功后同步更新服务地址和任务", async () => {
    const next = "https://backup.example.test";
    const save = deferred<void>();
    let switched = false;
    const active = () => switched ? { serviceUrl: next, hasToken: true } : { ...config, otherServiceUrls: [next] };
    const list = vi.fn(() => switched ? [] : [job]);
    install({
      [channels.nasDownloadConfig]: active,
      [channels.nasDownloadJobs]: list,
      [channels.nasDownloadConfigure]: async () => {
        await save.promise;
        switched = true;
        return { ...active(), status };
      },
    });
    const view = render(<NasDownloadSettings />);
    fireEvent.change(await screen.findByLabelText("已保存的下载服务"), { target: { value: next } });
    view.unmount();
    render(<NasDownloadSettings />);
    await screen.findByText(job.title);
    await act(async () => { save.resolve(); });
    expect(screen.getByLabelText("已保存的下载服务")).toHaveValue(next);
    expect(screen.queryByRole("button", { name: "暂停 " + job.workId })).toBeNull();
    expect(screen.getByText(/还没有下载任务/)).toBeVisible();
  });

  it("换令牌后新列表加载失败时立即丢弃旧令牌下的可操作任务", async () => {
    const list = vi.fn().mockResolvedValueOnce([job]).mockRejectedValue(new Error("读取超时"));
    install({
      [channels.nasDownloadConfig]: () => config,
      [channels.nasDownloadJobs]: list,
      [channels.nasDownloadConfigure]: () => ({ ...config, status }),
    });
    render(<NasDownloadSettings />);
    await screen.findByText(job.title);
    fireEvent.click(screen.getByRole("button", { name: "编辑下载服务" }));
    fireEvent.change(screen.getByLabelText("下载服务 API 令牌"), { target: { value: "new-test-token" } });
    fireEvent.click(screen.getByRole("button", { name: "保存下载设置" }));
    await screen.findByText(/读取自建库下载任务失败/);
    expect(screen.queryByRole("button", { name: "暂停 " + job.workId })).toBeNull();
    expect(screen.queryByText(job.title)).toBeNull();
  });

  it("requires an explicit confirmation to remove a NAS connection", async () => {
    const invoke = install({ [channels.nasDownloadConfigure]: () => ({ serviceUrl: "", hasToken: false }) });
    render(<NasDownloadSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑下载服务" }));
    fireEvent.click(screen.getByRole("button", { name: "移除连接" }));
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadConfigure, expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    expect(await screen.findByRole("status")).toHaveTextContent("已移除下载服务连接");
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfigure, { serviceUrl: "" });
  });

  it("checks the next automatic retry and stops for manual-only failures and scans", async () => {
    vi.useFakeTimers();
    try {
      const later = { ...job, state: "failed", retryInSeconds: 300 };
      const waiting = { ...job, id: "scan", state: "scan_pending", retryInSeconds: 90 };
      const list = vi.fn().mockResolvedValueOnce([later, waiting])
        .mockResolvedValueOnce([{ ...later, retryInSeconds: 210 }, { ...waiting, retryInSeconds: null }])
        .mockResolvedValueOnce([{ ...job, state: "completed" }, { ...waiting, retryInSeconds: null },
          { ...later, id: "permanent", retryInSeconds: null }]);
      install({ [channels.nasDownloadJobs]: list });
      const { result } = renderHook(() => useNasDownloadJobs(true, config.serviceUrl));
      await act(async () => {});
      await act(async () => vi.advanceTimersByTimeAsync(89_999));
      expect(list).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(list).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(210_000));
      expect(result.current.jobs?.[0].state).toBe("completed");
      await act(async () => vi.advanceTimersByTimeAsync(600_000));
      expect(list).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });

  it("rechecks failures on older services without polling them every three seconds", async () => {
    vi.useFakeTimers();
    try {
      const list = vi.fn().mockResolvedValueOnce([{ ...job, state: "failed" }])
        .mockResolvedValueOnce([{ ...job, state: "completed" }]);
      install({ [channels.nasDownloadJobs]: list });
      const { result } = renderHook(() => useNasDownloadJobs(true, config.serviceUrl));
      await act(async () => {});
      await act(async () => vi.advanceTimersByTimeAsync(59_999));
      expect(list).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(result.current.jobs?.[0].state).toBe("completed");
    } finally { vi.useRealTimers(); }
  });

  it("polls active jobs only, stops on read failure and resumes on demand", async () => {
    vi.useFakeTimers();
    try {
      const list = vi.fn().mockResolvedValueOnce([job]).mockRejectedValueOnce(new Error("离线"))
        .mockResolvedValueOnce([job]).mockResolvedValue([{ ...job, state: "completed" }]);
      install({ [channels.nasDownloadJobs]: list });
      await act(async () => { render(<NasDownloadSettings />); });
      expect(list).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(screen.getByRole("alert")).toHaveTextContent("离线");
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(list).toHaveBeenCalledTimes(2);
      expect(screen.getByText(job.title)).toBeVisible();
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "刷新任务" })); });
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(screen.getByText("已入库")).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(list).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });

  it("pauses and continues a task, then retries only the scan for a saved work", async () => {
    const pendingScan = { ...job, id: "job-2", workId: "RJ01000002", state: "scan_pending" };
    const invoke = install({
      [channels.nasDownloadJobs]: () => [job, pendingScan],
      [channels.nasDownloadPause]: () => ({ ...job, state: "paused" }),
      [channels.nasDownloadRetry]: (payload) => (payload as { jobId: string }).jobId === "job-2"
        ? { ...pendingScan, state: "completed" } : { ...job, state: "queued" },
    });
    render(<NasDownloadSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "暂停 RJ01000001" }));
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadPause, { jobId: "job-1" });
    fireEvent.click(await screen.findByRole("button", { name: "继续下载 RJ01000001" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadRetry, { jobId: "job-1" }));
    fireEvent.click(screen.getByRole("button", { name: "重试入库 RJ01000002" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.nasDownloadRetry, { jobId: "job-2" }));
    expect(await screen.findByText("已入库")).toBeVisible();
  });

  it("preserves displayed jobs when refreshing fails and allows a later refresh", async () => {
    const list = vi.fn().mockResolvedValueOnce([job]).mockRejectedValueOnce(new Error("下载服务暂时离线")).mockResolvedValueOnce([{ ...job, state: "completed" }]);
    install({ [channels.nasDownloadJobs]: list });
    render(<NasDownloadSettings />);
    await screen.findByRole("button", { name: "暂停 RJ01000001" });
    fireEvent.click(screen.getByRole("button", { name: "刷新任务" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("读取自建库下载任务失败：下载服务暂时离线");
    expect(screen.getByRole("button", { name: "暂停 RJ01000001" })).toBeVisible();
    expect(screen.getByRole("progressbar", { name: "RJ01000001 下载进度" })).toHaveAttribute("aria-valuenow", "400");
    fireEvent.click(screen.getByRole("button", { name: "刷新任务" }));
    expect(await screen.findByText("已入库")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("removes only finished jobs locally and keeps them off the list after refreshing and reopening settings", async () => {
    const finished = { ...job, state: "completed", id: "job-2", workId: "RJ01000002" };
    const existing = { ...job, state: "exists", id: "job-3", workId: "RJ01000003" };
    const invoke = install({ [channels.nasDownloadJobs]: () => [job, finished, existing] });
    const { unmount } = render(<NasDownloadSettings />);
    const removeFinished = await screen.findByRole("button", { name: "移出列表 RJ01000002" });
    expect(screen.queryByRole("button", { name: "移出列表 RJ01000001" })).toBeNull();
    expect(screen.getByRole("button", { name: "移出列表 RJ01000003" })).toBeEnabled();
    invoke.mockClear();

    fireEvent.click(removeFinished);
    expect(screen.queryByText(finished.workId)).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(`已从本机列表移出 ${finished.workId}`);
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "刷新任务" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新任务" })).toBeEnabled());
    expect(screen.queryByText(finished.workId)).toBeNull();
    unmount();

    const reopened = render(<NasDownloadSettings />);
    expect(await screen.findByRole("button", { name: "暂停 RJ01000001" })).toBeEnabled();
    expect(screen.queryByText(finished.workId)).toBeNull();
    reopened.unmount();

    install({
      [channels.nasDownloadConfig]: () => ({ ...config, serviceUrl: "http://nas.example.test:8081" }),
      [channels.nasDownloadJobs]: () => [finished],
    });
    render(<NasDownloadSettings />);
    expect(await screen.findByRole("button", { name: "移出列表 RJ01000002" })).toBeEnabled();
  });

  it("shows a failed initial settings read with a retry action", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("暂不可读")).mockResolvedValueOnce(config);
    install({ [channels.nasDownloadConfig]: load });
    render(<NasDownloadSettings />);
    expect(await screen.findByRole("alert")).toHaveTextContent("读取下载服务配置失败：暂不可读");
    expect(screen.queryByRole("button", { name: "添加下载服务" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新读取下载设置" }));
    expect(await screen.findByLabelText("已保存的下载服务")).toHaveValue(config.serviceUrl);
  });
});
