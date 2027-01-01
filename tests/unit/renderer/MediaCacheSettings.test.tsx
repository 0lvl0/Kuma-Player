import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { MEDIA_CACHE_GIB, type MediaCacheStats } from "../../../src/shared/mediaCache";
import { MediaCacheSettings } from "../../../src/renderer/components/MediaCacheSettings";
import { SettingsView } from "../../../src/renderer/components/SettingsView";

const initialStats: MediaCacheStats = { usedBytes: 1.5 * MEDIA_CACHE_GIB, maxBytes: 5 * MEDIA_CACHE_GIB, entryCount: 2 };

function installBridge(invoke = vi.fn().mockResolvedValue(initialStats)) {
  window.dlsitePlayer = { invoke, on: vi.fn(() => vi.fn()), supportsMediaCache: true };
  return invoke;
}

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("MediaCacheSettings", () => {
  it("隔离的旧缓存默认保留，勾选后才随普通缓存清理", async () => {
    const isolated = {...initialStats,recoveryBytes:2*MEDIA_CACHE_GIB};
    const invoke=installBridge(vi.fn().mockResolvedValueOnce(isolated)
      .mockResolvedValueOnce(isolated).mockResolvedValueOnce({...initialStats,usedBytes:0}));
    render(<MediaCacheSettings />);
    const choice = await screen.findByRole("checkbox",{name:/已隔离.*2 GB/});
    expect(choice).not.toBeChecked();
    const clear=screen.getByRole("button",{name:"清空临时缓存"});
    fireEvent.click(clear);
    await waitFor(() => expect(clear).toBeEnabled());
    expect(invoke.mock.calls[1]).toEqual([channels.mediaCacheClear]);
    fireEvent.click(choice);
    fireEvent.click(clear);
    await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
    expect(invoke.mock.calls[2]).toEqual([channels.mediaCacheClear,{includeRecovery:true}]);
  });
  it("shows actual usage and the default limit only when the desktop supports caching", async () => {
    const invoke = installBridge();
    window.dlsitePlayer.supportsMediaCache = false;
    const { rerender, container } = render(<SettingsView />);
    expect(screen.queryByRole("form", { name: "媒体缓存" })).toBeNull();
    expect(invoke.mock.calls).toEqual([[channels.appVersion]]);

    window.dlsitePlayer.supportsMediaCache = true;
    rerender(<SettingsView />);
    expect(await screen.findByText("已用 1.5 GB / 上限 5 GB")).toBeVisible();
    expect(screen.getByRole("spinbutton", { name: "缓存上限（GB）" })).toHaveValue(5);
    expect(screen.getByRole("form", { name: "媒体缓存" })).toBeVisible();
    expect(screen.getByRole("progressbar", { name: "媒体缓存用量" })).toHaveAttribute("aria-valuetext", "已用 1.5 GB / 上限 5 GB");
    expect(invoke).toHaveBeenCalledWith(channels.mediaCacheStats);
    expect(container.querySelector("form form")).toBeNull();
  });

  it("rejects a fractional limit and updates displayed capacity only after saving succeeds", async () => {
    let finishSave!: (stats: MediaCacheStats) => void;
    const pendingSave = new Promise<MediaCacheStats>((resolve) => { finishSave = resolve; });
    const invoke = installBridge(vi.fn()
      .mockResolvedValueOnce(initialStats)
      .mockReturnValueOnce(pendingSave));
    render(<MediaCacheSettings />);
    await screen.findByText("已用 1.5 GB / 上限 5 GB");
    const limit = screen.getByRole("spinbutton", { name: "缓存上限（GB）" });
    expect(limit).toHaveAttribute("min", "1");
    expect(limit).toHaveAttribute("max", "100");
    fireEvent.change(limit, { target: { value: "1.5" } });
    fireEvent.blur(limit);
    expect(screen.getByRole("alert")).toHaveTextContent("缓存上限必须是 1–100 GB 的整数。");
    expect(invoke).toHaveBeenCalledTimes(1);

    fireEvent.change(limit, { target: { value: "8" } });
    fireEvent.keyDown(limit, { key: "Enter" });
    fireEvent.blur(limit);
    expect(invoke).toHaveBeenLastCalledWith(channels.mediaCacheSetLimit, { maxBytes: 8 * MEDIA_CACHE_GIB });
    expect(screen.queryByRole("button", { name: "保存缓存上限" })).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "清空临时缓存" })).toBeDisabled();
    expect(screen.getByText("已用 1.5 GB / 上限 5 GB")).toBeVisible();

    await act(async () => finishSave({ ...initialStats, maxBytes: 8 * MEDIA_CACHE_GIB }));
    expect(screen.getByText("已用 1.5 GB / 上限 8 GB")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("缓存上限已保存。");
    expect(limit).toBeEnabled();
  });

  it("媒体缓存说明可点按、聚焦或鼠标悬停查看，触摸滑过不弹出，滚动设置页后收起", async () => {
    installBridge();
    render(<SettingsView />);
    await screen.findByText("已用 1.5 GB / 上限 5 GB");
    const help = screen.getByRole("button", { name: "了解媒体缓存" });
    const pointer = (type: string, pointerType: "mouse" | "touch") =>
      fireEvent(help, Object.assign(new MouseEvent(type, { bubbles: true }), { pointerType }));
    expect(screen.getByRole("heading", { name: "媒体缓存" })).not.toHaveAttribute("title");
    pointer("pointerover", "touch");
    pointer("pointermove", "touch");
    fireEvent.mouseEnter(help);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(help);
    expect(screen.getByRole("tooltip")).toHaveTextContent("空间不足时优先清理较久未播放的内容");
    const settings = screen.getByRole("region", { name: "设置" });
    fireEvent.scroll(settings, { target: { scrollTop: 63 } });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(help);
    expect(screen.getByRole("tooltip")).toBeVisible();
    fireEvent.keyDown(help, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.focus(help);
    fireEvent.scroll(settings);
    expect(screen.getByRole("tooltip")).toHaveTextContent("按回车或移开焦点后自动保存");
    fireEvent.blur(help);
    expect(screen.queryByRole("tooltip")).toBeNull();
    pointer("pointermove", "mouse");
    expect(screen.getByRole("tooltip")).toBeVisible();
    pointer("pointerout", "mouse");
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("设置页等待缓存上限写入成功后才显示统一提示", async () => {
    let finish!: (stats: MediaCacheStats) => void;
    const pending = new Promise<MediaCacheStats>(resolve => { finish = resolve; });
    installBridge(vi.fn(async (channel: string) => channel === channels.mediaCacheSetLimit ? pending : initialStats));
    render(<SettingsView />);
    const limit = screen.getByLabelText("缓存上限（GB）");
    await waitFor(() => expect(limit).toBeEnabled());
    fireEvent.change(limit, { target: { value: "8" } });
    fireEvent.blur(limit);
    expect(screen.queryByText("已应用修改")).toBeNull();
    await act(async () => finish({ ...initialStats, maxBytes: 8 * MEDIA_CACHE_GIB }));
    expect(screen.getByRole("status")).toHaveTextContent("已应用修改");
  });

  it("输入 100 时不提前降低缓存上限，未失焦离页也只提交最终值", async () => {
    const invoke = installBridge();
    const { unmount } = render(<MediaCacheSettings />);
    const limit = screen.getByLabelText("缓存上限（GB）");
    await waitFor(() => expect(limit).toHaveValue(5));
    for (const value of ["1", "10", "100"]) fireEvent.change(limit, { target: { value } });
    expect(invoke).toHaveBeenCalledTimes(1);
    unmount();
    expect(invoke.mock.calls.slice(1)).toEqual([[channels.mediaCacheSetLimit, { maxBytes: 100 * MEDIA_CACHE_GIB }]]);
  });

  it("异步更新保留新草稿，旧结果无法覆盖新的缓存用量与上限", async () => {
    let resolveFirst!: (value: MediaCacheStats) => void;
    let resolveSecond!: (value: MediaCacheStats) => void;
    const invoke = installBridge(vi.fn().mockResolvedValueOnce(initialStats)
      .mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { resolveSecond = resolve; })));
    render(<MediaCacheSettings />);
    const limit = screen.getByLabelText("缓存上限（GB）");
    await waitFor(() => expect(limit).toHaveValue(5));
    fireEvent.change(limit, { target: { value: "8" } });
    fireEvent.blur(limit);
    fireEvent.change(limit, { target: { value: "5" } });
    fireEvent.blur(limit);
    expect(invoke).toHaveBeenLastCalledWith(channels.mediaCacheSetLimit, { maxBytes: 5 * MEDIA_CACHE_GIB });
    fireEvent.change(limit, { target: { value: "101" } });
    await act(async () => resolveSecond(initialStats));
    await act(async () => resolveFirst({ ...initialStats, maxBytes: 8 * MEDIA_CACHE_GIB }));
    expect(limit).toHaveValue(101);
    expect(screen.getByRole("alert")).toHaveTextContent("缓存上限必须是 1–100 GB 的整数");
    expect(screen.getByText("已用 1.5 GB / 上限 5 GB")).toBeVisible();
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.blur(limit);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("离开设置后保存失败仍报告给主界面", async () => {
    const onBackgroundSaveError = vi.fn();
    installBridge(vi.fn(async (channel: string) => {
      if (channel === channels.mediaCacheSetLimit) throw new Error("磁盘只读");
      return initialStats;
    }));
    const { unmount } = render(<SettingsView onBackgroundSaveError={onBackgroundSaveError} />);
    const limit = screen.getByLabelText("缓存上限（GB）");
    await waitFor(() => expect(limit).toHaveValue(5));
    fireEvent.change(limit, { target: { value: "10" } });
    unmount();
    await waitFor(() => expect(onBackgroundSaveError).toHaveBeenCalledWith("保存缓存上限失败：磁盘只读"));
  });

  it("preserves usage and an edited limit after clear fails, then supports retry", async () => {
    const invoke = installBridge(vi.fn()
      .mockResolvedValueOnce(initialStats)
      .mockRejectedValueOnce(new Error("Error invoking remote method 'mediaCache:clear': Error: 文件暂时不可访问"))
      .mockResolvedValueOnce({ ...initialStats, usedBytes: 0, entryCount: 0 }));
    render(<MediaCacheSettings />);
    await screen.findByText("已用 1.5 GB / 上限 5 GB");
    const limit = screen.getByRole("spinbutton", { name: "缓存上限（GB）" });
    fireEvent.change(limit, { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "清空临时缓存" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("清空临时缓存失败：文件暂时不可访问");
    expect(screen.getByText("已用 1.5 GB / 上限 5 GB")).toBeVisible();
    expect(limit).toHaveValue(9);

    fireEvent.click(screen.getByRole("button", { name: "清空临时缓存" }));
    expect(await screen.findByText("已用 0 B / 上限 5 GB")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("已清理临时缓存。");
    expect(limit).toHaveValue(9);
    expect(invoke.mock.calls.slice(1)).toEqual([[channels.mediaCacheClear], [channels.mediaCacheClear]]);
  });

  it("keeps the saved capacity after a failed update and retries the edited limit", async () => {
    const invoke = installBridge(vi.fn()
      .mockResolvedValueOnce(initialStats)
      .mockRejectedValueOnce(new Error("缓存设置暂时不可写"))
      .mockResolvedValueOnce({ ...initialStats, maxBytes: 10 * MEDIA_CACHE_GIB }));
    render(<MediaCacheSettings />);
    await screen.findByText("已用 1.5 GB / 上限 5 GB");
    const limit = screen.getByRole("spinbutton", { name: "缓存上限（GB）" });
    fireEvent.change(limit, { target: { value: "10" } });
    fireEvent.blur(limit);
    expect(await screen.findByRole("alert")).toHaveTextContent("保存缓存上限失败：缓存设置暂时不可写");
    expect(screen.getByText("已用 1.5 GB / 上限 5 GB")).toBeVisible();
    expect(limit).toHaveValue(10);

    fireEvent.click(screen.getByRole("button", { name: "重试保存上限" }));
    expect(await screen.findByText("已用 1.5 GB / 上限 10 GB")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(invoke.mock.calls.slice(1)).toEqual([
      [channels.mediaCacheSetLimit, { maxBytes: 10 * MEDIA_CACHE_GIB }],
      [channels.mediaCacheSetLimit, { maxBytes: 10 * MEDIA_CACHE_GIB }],
    ]);
  });

  it("allows retry after a failed initial read without displaying fabricated usage", async () => {
    const invoke = installBridge(vi.fn()
      .mockRejectedValueOnce(new Error("缓存暂不可读"))
      .mockResolvedValueOnce(initialStats));
    render(<MediaCacheSettings />);
    expect(await screen.findByRole("alert")).toHaveTextContent("读取缓存用量失败：缓存暂不可读");
    expect(screen.getByRole("spinbutton", { name: "缓存上限（GB）" })).toBeDisabled();
    expect(screen.queryByRole("progressbar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(await screen.findByText("已用 1.5 GB / 上限 5 GB")).toBeVisible();
    await waitFor(() => expect(screen.getByRole("spinbutton", { name: "缓存上限（GB）" })).toBeEnabled());
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});
