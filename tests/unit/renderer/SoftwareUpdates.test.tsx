import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "../../../src/renderer/components/AppShell";
import { SoftwareUpdates } from "../../../src/renderer/components/SoftwareUpdates";
import type { AppUpdates, UpdateProgress } from "../../../src/shared/rendererApi";

const prepare = vi.hoisted(() => vi.fn());
vi.mock("../../../src/renderer/hooks/updatePlayback", () => ({ prepareUpdatePlayback: prepare }));

const release = { version: "0.3.1", build: 1, notes: "修复正在播放页的字幕位置" };
const channel = () => screen.getByRole("combobox", { name: "更新渠道" });
const chooseChannel = (value: "stable" | "beta") => act(async () => { fireEvent.change(channel(), { target: { value } }); });
const automatic = () => screen.getByRole("switch", { name: "自动检查更新" });
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => act(async () => { fireEvent.click(button(name)); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function shell(settings = true, onNavigate = vi.fn()) {
  return <AppShell activeView={settings ? "settings" : "recent"} onNavigate={onNavigate} player={null}>
    {settings ? <SoftwareUpdates versionLabel="版本 0.3.0 · Build 8" /> : null}
  </AppShell>;
}

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function host(platform = "darwin", allowAutomaticCheck = true) {
  const resume = vi.fn();
  prepare.mockResolvedValue(resume);
  let progress!: (value: UpdateProgress) => void;
  const updates = {
    hasBetaCode: vi.fn().mockResolvedValue(true),
    currentVersion: vi.fn().mockResolvedValue({ version: "0.3.0", build: "8" }),
    cancelCheck: vi.fn().mockResolvedValue(null),
    check: vi.fn().mockResolvedValue(release),
    open: vi.fn().mockResolvedValue(null),
    download: vi.fn().mockResolvedValue(null),
    cancel: vi.fn().mockResolvedValue(null),
    install: vi.fn().mockResolvedValue(null),
    onProgress(listener: typeof progress) { progress = listener; return () => {}; },
  };
  const isMobile = platform === "ios" || platform === "android";
  const { check, open, hasBetaCode, currentVersion, cancelCheck, ...installer } = updates;
  const appUpdates: AppUpdates = { check, open, hasBetaCode, currentVersion, cancelCheck,
    allowAutomaticCheck, installer: platform === "ios" ? null : { ...installer, kind: platform === "android" ? "android" : "desktop" } };
  const openReleases = vi.fn().mockResolvedValue(null);
  vi.stubGlobal("dlsitePlayer", { isTauri: true, platform, isMobile, openReleases,
    appUpdates: platform === "linux" ? undefined : appUpdates });
  return { ...updates, openReleases, resume, progress: (value: UpdateProgress) => progress(value) };
}

afterEach(() => {
  localStorage.clear();
  prepare.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("软件更新", () => {
  it("Linux 直接打开发布页，不检查更新、读取访问码或显示旧红点", async () => {
    vi.useFakeTimers();
    localStorage.setItem("updates.channel", "beta");
    const api = host("linux");
    const view = render(shell(false));
    await advance(30_000);
    view.rerender(shell());
    expect(screen.getByText("版本 0.3.0 · Build 8")).toBeVisible();
    expect(screen.queryByText("检查更新")).toBeNull();
    expect(screen.queryByText("更新渠道")).toBeNull();
    expect(screen.queryByText("自动检查更新")).toBeNull();
    expect(screen.queryByTitle("设置，有可用更新")).toBeNull();
    expect(api.hasBetaCode).not.toHaveBeenCalled();
    expect(api.check).not.toHaveBeenCalled();
    const link = screen.getByRole("link", { name: "GitHub Releases" });
    expect(link).toHaveAttribute("href", "https://github.com/0lvl0/Kuma-Player/releases");
    expect(screen.queryByText(/Apple 账户/)).toBeNull();
    api.openReleases.mockRejectedValueOnce(new Error("failed"));
    await act(async () => { expect(fireEvent.click(link)).toBe(false); });
    expect(screen.getByRole("alert")).toHaveTextContent(link.getAttribute("href")!);
    await act(async () => { fireEvent.click(link); });
    expect(api.openReleases.mock.calls).toEqual([[], []]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("iOS 手动检查只在设置中显示结果和签名说明，保留发布页，确认后才打开对应版本下载页", async () => {
    vi.useFakeTimers();
    const api = host("ios");
    const view = render(shell());
    expect(automatic()).toBeChecked();
    expect(channel()).toHaveValue("stable");
    const link = screen.getByRole("link", { name: "GitHub Releases" });
    expect(link).toHaveAttribute("href", "https://github.com/0lvl0/Kuma-Player/releases");
    await act(async () => { expect(fireEvent.click(link)).toBe(false); });
    expect(api.openReleases).toHaveBeenCalledOnce();
    expect(api.check).not.toHaveBeenCalled();
    await click("检查更新");
    expect(api.check).toHaveBeenCalledExactlyOnceWith("stable");
    expect(screen.getByText("正式版 0.3.1 · Build 1")).toBeVisible();
    expect(screen.getByText(release.notes)).toBeVisible();
    expect(screen.getByText(/自签名/)).toHaveTextContent("IPA");
    expect(screen.queryByText(/保存播放位置|APK/)).toBeNull();
    expect(screen.queryByRole("button", { name: /查看更新|仅下载|安装|重启/ })).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(api.open).not.toHaveBeenCalled();
    await click("前往下载页");
    expect(api.open).toHaveBeenCalledExactlyOnceWith("stable", release);
    expect(prepare).not.toHaveBeenCalled();
    view.rerender(shell(false));
    await advance(3_600_000);
    expect(api.check).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "查看更新" })).toBeNull();
  });

  it("iOS 启动 15 秒后自动检查，每小时复查，同一版本只提醒一次，点查看更新进入设置", async () => {
    vi.useFakeTimers();
    const api = host("ios");
    const navigate = vi.fn();
    const view = render(shell(false, navigate));
    await advance(14_999);
    expect(api.check).not.toHaveBeenCalled();
    await advance(1);
    expect(api.check).toHaveBeenCalledExactlyOnceWith("stable");
    expect(button("设置")).toHaveAttribute("data-has-update", "true");
    expect(screen.getByRole("status")).toHaveTextContent("0.3.1 · Build 1");
    await click("查看更新");
    expect(navigate).toHaveBeenCalledExactlyOnceWith("settings");
    expect(api.open).not.toHaveBeenCalled();
    view.rerender(shell());
    expect(screen.getByText(release.notes)).toBeVisible();
    view.unmount();
    render(shell(false));
    await advance(3_599_999);
    expect(api.check).toHaveBeenCalledOnce();
    await advance(1);
    expect(api.check).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "查看更新" })).toBeNull();
    expect(button("设置")).toHaveAttribute("data-has-update", "true");
    api.check.mockResolvedValueOnce({ ...release, build: 2 });
    await advance(3_600_000);
    expect(button("查看更新")).toBeVisible();
    await advance(10_000);
    expect(screen.queryByRole("button", { name: "查看更新" })).toBeNull();
    expect(button("设置")).toHaveAttribute("data-has-update", "true");
    api.check.mockResolvedValueOnce(null);
    await advance(3_600_000);
    expect(button("设置")).not.toHaveAttribute("data-has-update");
    expect(screen.queryByRole("button", { name: "查看更新" })).toBeNull();
  });

  it("iOS 重启保留检查时间，后台或离线时到期，回到前台或恢复联网才补查", async () => {
    vi.useFakeTimers();
    const api = host("ios");
    api.check.mockResolvedValue(null);
    const first = render(shell(false));
    await advance(15_000);
    first.unmount();
    render(shell(false));
    await advance(15_000);
    expect(api.check).toHaveBeenCalledOnce();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const online = vi.spyOn(navigator, "onLine", "get");
    try {
      await advance(3_600_000);
      expect(api.check).toHaveBeenCalledOnce();
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      await advance(500);
      expect(api.check).toHaveBeenCalledTimes(2);
      online.mockReturnValue(false);
      await advance(3_600_000);
      expect(api.check).toHaveBeenCalledTimes(2);
      online.mockReturnValue(true);
      fireEvent(window, new Event("online"));
      await advance(500);
      expect(api.check).toHaveBeenCalledTimes(3);
      expect(button("设置")).not.toHaveAttribute("data-has-update");
    } finally {
      online.mockRestore();
      hidden.mockRestore();
    }
  });

  it("iOS 原生恢复事件补查到期更新，切到后台不会消耗提醒时间", async () => {
    vi.useFakeTimers();
    const api = host("ios");
    api.check.mockResolvedValueOnce(null);
    const unsubscribe = vi.fn();
    let resume!: () => void;
    window.dlsitePlayer.appUpdates!.onResume = listener => {
      resume = listener;
      return unsubscribe;
    };
    const view = render(shell(false));
    await advance(15_000);
    vi.setSystemTime(Date.now() + 3_600_000);
    resume();
    fireEvent(window, new Event("focus"));
    await advance(500);
    expect(api.check).toHaveBeenCalledTimes(2);
    expect(button("查看更新")).toBeVisible();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      fireEvent(document, new Event("visibilitychange"));
      await advance(15_000);
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      expect(button("查看更新")).toBeVisible();
      await advance(10_000);
      expect(screen.queryByRole("button", { name: "查看更新" })).toBeNull();
    } finally {
      hidden.mockRestore();
      view.unmount();
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("Android 下载校验后请求安装授权，返回后无需重新下载即可打开系统安装器", async () => {
    const api = host("android");
    const download = pending<null>();
    api.download.mockReturnValueOnce(download.promise);
    api.install.mockResolvedValueOnce("permission").mockResolvedValue("opened");
    render(shell());
    await click("检查更新");
    await click("下载并安装");
    act(() => api.progress({ downloaded: 1, total: 4 }));
    expect(screen.getByText("25%")).toBeVisible();
    expect(api.install).not.toHaveBeenCalled();
    await act(async () => download.resolve(null));
    expect(api.install.mock.calls).toEqual([["stable", release]]);
    expect(screen.getByRole("status")).toHaveTextContent("允许 Kuma Player 安装应用");
    await click("继续安装");
    expect(api.install).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status")).toHaveTextContent("系统安装器中确认更新");
    expect(button("继续安装")).toBeEnabled();
    expect(api.download).toHaveBeenCalledOnce();
    expect(api.open).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    api.check.mockResolvedValueOnce({ ...release, build: 2 });
    await click("检查更新");
    expect(screen.queryByText("继续安装")).toBeNull();
    expect(button("下载并安装")).toBeEnabled();
    expect(screen.getByText("正式版 0.3.1 · Build 2")).toBeVisible();
  });

  it("Android 取消下载和校验失败都不会触发安装，清除失效 APK 后可以重新下载", async () => {
    const api = host("android");
    const download = pending<null>();
    api.download.mockReturnValueOnce(download.promise).mockRejectedValueOnce(new Error("文件损坏"));
    render(shell());
    await click("检查更新");
    await click("下载并安装");
    await click("取消下载");
    await act(async () => download.resolve(null));
    expect(api.cancel).toHaveBeenCalledWith("stable");
    await click("下载并安装");
    expect(screen.getByRole("alert")).toHaveTextContent("文件损坏");
    expect(api.install).not.toHaveBeenCalled();
    api.install.mockRejectedValueOnce(new Error("更新包校验失败，已停止安装。请重新下载。"));
    await click("下载并安装");
    expect(button("下载并安装")).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent("请重新下载");
  });

  it("Android 可手动打开下载页，不走桌面重启流程", async () => {
    const updates = host("android");
    render(shell());
    await click("检查更新");
    expect(screen.getByText(release.notes)).toBeInTheDocument();
    expect(screen.getByTitle("设置，有可用更新")).toHaveTextContent("设置");
    expect(screen.queryByRole("button", { name: "仅下载" })).toBeNull();
    expect(screen.queryByRole("button", { name: "更新并重启" })).toBeNull();
    expect(updates.open).not.toHaveBeenCalled();
    await click("手动下载");
    expect(updates.open.mock.calls).toEqual([["stable", release]]);
    expect(updates.download).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(updates.install).not.toHaveBeenCalled();
  });

  it("桌面端手动下载只打开当前渠道的下载链接", async () => {
    const updates = host();
    render(shell());
    await click("检查更新");
    await click("手动下载");
    expect(updates.open.mock.calls).toEqual([["stable", release]]);
    expect(updates.download).not.toHaveBeenCalled();
    expect(updates.install).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it("在设置页以外也会延迟检查正式版，发现更新只标记入口，一天内重新启动不重复请求", async () => {
    vi.useFakeTimers();
    const updates = host();
    const first = render(shell(false));
    await advance(14999);
    expect(updates.check).not.toHaveBeenCalled();
    await advance(1);
    expect(updates.check.mock.calls).toEqual([["stable"]]);
    expect(screen.getByTitle("设置，有可用更新")).toBeVisible();
    expect(updates.download).not.toHaveBeenCalled();
    first.rerender(shell());
    expect(automatic()).toBeChecked();
    expect(channel()).toHaveValue("stable");
    expect(screen.getByText(release.notes)).toBeInTheDocument();
    first.unmount();
    const second = render(shell(false));
    await advance(15000);
    expect(updates.check).toHaveBeenCalledOnce();
    second.unmount();
    await advance(24 * 60 * 60 * 1000);
    render(shell(false));
    await advance(15000);
    expect(updates.check).toHaveBeenCalledTimes(2);
  });

  it.each(["darwin", "ios"])("%s 宿主关闭自动检查时，冷启动和切换渠道都不请求，仍可手动检查", async platform => {
    vi.useFakeTimers();
    const updates = host(platform, false);
    render(shell());
    await advance(15000);
    await act(async () => { fireEvent.change(channel(), { target: { value: "beta" } }); });
    await act(async () => { fireEvent.change(channel(), { target: { value: "stable" } }); });
    expect(updates.check).not.toHaveBeenCalled();
    await click("检查更新");
    expect(updates.check).toHaveBeenCalledExactlyOnceWith("stable");
  });

  it.each(["darwin", "ios"])("%s 自动检查失败不打扰用户，手动检查失败提供反馈并可再次检查", async platform => {
    vi.useFakeTimers();
    const updates = host(platform);
    const offline = new Error("无法连接更新服务器");
    updates.check.mockRejectedValueOnce(offline).mockRejectedValueOnce(offline).mockResolvedValueOnce(null);
    render(shell());
    await advance(15000);
    expect(screen.queryByRole("alert")).toBeNull();
    if (platform === "darwin") expect(screen.getByTitle("设置")).toBeVisible();
    else expect(button("设置")).not.toHaveAttribute("data-has-update");
    expect(screen.queryByRole("button", { name: "查看更新" })).toBeNull();
    await click("检查更新");
    expect(screen.getByRole("alert")).toBeVisible();
    await click("检查更新");
    expect(updates.check).toHaveBeenCalledTimes(3);
    expect(screen.getByText(/正式版暂无更新/)).toBeVisible();
    expect(updates.hasBetaCode).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "更新并重启" })).toBeNull();
  });

  it("切换测试版清除正式版提示，重启仍保留渠道和关闭自动检查的选择", async () => {
    vi.useFakeTimers();
    const updates = host("win32");
    const view = render(shell());
    fireEvent.click(automatic());
    await click("检查更新");
    expect(screen.getByText(release.notes)).toBeVisible();
    updates.check.mockResolvedValue({ version: "0.3.0", build: 9, notes: "测试版说明" });
    await act(async () => { fireEvent.change(channel(), { target: { value: "beta" } }); });
    expect(screen.queryByText(release.notes)).toBeNull();
    view.unmount();
    const calls = updates.check.mock.calls.length;
    render(shell());
    await advance(15000);
    expect(channel()).toHaveValue("beta");
    expect(automatic()).not.toBeChecked();
    expect(updates.check).toHaveBeenCalledTimes(calls);
    await click("检查更新");
    expect(updates.check).toHaveBeenLastCalledWith("beta");
    expect(screen.getByText("测试版说明")).toBeVisible();
    expect(screen.getByText(/Build 9/)).toBeVisible();
    await click("仅下载");
    expect(updates.download.mock.calls).toEqual([["beta", { version: "0.3.0", build: 9, notes: "测试版说明" }]]);
    expect(updates.install).not.toHaveBeenCalled();
    fireEvent.change(channel(), { target: { value: "stable" } });
    expect(screen.queryByText("测试版说明")).toBeNull();
    expect(screen.queryByRole("button", { name: "重启并安装" })).toBeNull();
    expect(screen.getByTitle("设置，有可用更新")).toBeVisible();
    expect(screen.getByText(release.notes)).toBeVisible();
    expect(screen.getByText(/上次检查的结果/)).toBeVisible();
    expect(updates.check).toHaveBeenCalledTimes(calls + 1);
  });

  it.each(["darwin", "ios"])("%s 首次输入后点空白处只提示尚未保存，验证通过后清空输入并显示本机保存状态", async platform => {
    const updates = host(platform);
    updates.hasBetaCode.mockResolvedValueOnce(false);
    render(shell());
    const field = () => screen.queryByLabelText("测试版访问码");
    expect(field()).toBeNull();
    await act(async () => { fireEvent.change(channel(), { target: { value: "beta" } }); });
    expect(updates.check).not.toHaveBeenCalled();
    expect(button("验证并保存")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
    const input = screen.getByLabelText("测试版访问码");
    expect(input).toBeVisible();
    expect(input).toHaveAttribute("type", "password");
    const code = "sample-beta-pass";
    fireEvent.change(input, { target: { value: code } });
    fireEvent.blur(input);
    expect(screen.getByText(/尚未保存/)).toBeVisible();
    expect(updates.check).not.toHaveBeenCalled();
    await click("验证并保存");
    expect(updates.check).toHaveBeenLastCalledWith("beta", code);
    expect(screen.getByText(release.notes)).toBeVisible();
    expect(field()).toBeNull();
    expect(screen.getByText("测试版访问码已保存到本机")).toBeVisible();
    expect(input).toHaveValue("");
    expect(JSON.stringify(localStorage)).not.toContain(code);
    expect(JSON.stringify(sessionStorage)).not.toContain(code);
    updates.check.mockRejectedValueOnce(new Error("请输入测试版访问码。"));
    await click("检查更新");
    expect(updates.check).toHaveBeenLastCalledWith("beta");
    expect(field()).toHaveValue("");
    expect(screen.getByRole("alert")).toHaveTextContent("访问码失效");
    expect(screen.queryByText("测试版访问码已保存到本机")).toBeNull();
  });

  it("重启时从本机读取保存状态，关闭自动检查也显示，错误的新码可以取消", async () => {
    localStorage.setItem("updates.channel", "beta");
    localStorage.setItem("updates.automatic", "false");
    const updates = host("android");
    render(shell());
    expect(await screen.findByText("测试版访问码已保存到本机")).toBeVisible();
    expect(updates.check).not.toHaveBeenCalled();
    await click("更换访问码");
    const field = screen.getByLabelText("测试版访问码");
    expect(field).toHaveValue("");
    fireEvent.change(field, { target: { value: "  invalid  " } });
    updates.check.mockRejectedValueOnce(new Error("请输入测试版访问码。"));
    await act(async () => { fireEvent.keyDown(field, { key: "Enter" }); });
    expect(updates.check).toHaveBeenCalledWith("beta", "invalid");
    expect(screen.getByRole("alert")).toHaveTextContent("已保留原访问码");
    await click("取消");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("测试版访问码已保存到本机")).toBeVisible();
    await chooseChannel("stable");
    await chooseChannel("beta");
    expect(screen.getByText("测试版访问码已保存到本机")).toBeVisible();
    await click("检查更新");
    expect(updates.check).toHaveBeenLastCalledWith("beta");
  });

  it("输入过程中延迟检查不会覆盖草稿，保存完成之前不会提示成功", async () => {
    vi.useFakeTimers();
    const updates = host("android");
    const response = pending<null>();
    updates.hasBetaCode.mockResolvedValue(false);
    updates.check.mockReturnValueOnce(response.promise);
    render(shell());
    await act(async () => { fireEvent.change(channel(), { target: { value: "beta" } }); });
    fireEvent.change(screen.getByLabelText("测试版访问码"), { target: { value: "trial" } });
    await advance(15_000);
    expect(updates.check).not.toHaveBeenCalled();
    await click("验证并保存");
    expect(button("正在验证…")).toBeDisabled();
    expect(screen.queryByText("测试版访问码已保存到本机")).toBeNull();
    await act(async () => response.resolve(null));
    expect(screen.getByText("测试版访问码已保存到本机")).toBeVisible();
    expect(screen.getByText("测试版暂无更新。")).toBeVisible();
  });

  it("切回正式版后忽略迟到的本机访问码状态", async () => {
    const updates = host();
    const response = pending<boolean>();
    updates.hasBetaCode.mockReturnValueOnce(response.promise);
    render(shell());
    fireEvent.change(channel(), { target: { value: "beta" } });
    expect(screen.getByText("正在读取访问码状态…")).toBeVisible();
    await act(async () => { fireEvent.change(channel(), { target: { value: "stable" } }); });
    await act(async () => response.resolve(true));
    expect(updates.check.mock.calls).toEqual([["stable"]]);
    expect(screen.queryByText("测试版访问码已保存到本机")).toBeNull();
  });

  it("切换渠道并离线检查时，迟到的本机版本仍能恢复当前渠道的上次说明", async () => {
    const api = host("android");
    localStorage.setItem("updates.automatic", "false");
    const view = render(shell());
    await click("检查更新");
    await act(async () => { fireEvent.change(channel(), { target: { value: "beta" } }); });
    api.check.mockResolvedValueOnce({ ...release, notes: "测试版上次说明" });
    await click("检查更新");
    await act(async () => { fireEvent.change(channel(), { target: { value: "stable" } }); });
    view.unmount();

    const version = pending<{ version: string; build: string }>();
    const offline = pending<void>();
    api.currentVersion.mockReturnValueOnce(version.promise);
    api.check.mockReturnValueOnce(offline.promise.then(() => { throw new Error("网络不可用"); }));
    render(shell());
    await act(async () => { fireEvent.change(channel(), { target: { value: "beta" } }); });
    await click("检查更新");
    await act(async () => version.resolve({ version: "0.3.0", build: "8" }));
    await act(async () => offline.resolve());
    expect(screen.getByRole("alert")).toHaveTextContent("网络不可用");
    expect(screen.queryByText(release.notes)).toBeNull();
    expect(screen.getByText("测试版上次说明")).toBeVisible();
    expect(screen.getByText(/上次检查的结果/)).toBeVisible();
  });

  it("本机版本返回前切换渠道，各自保留最新检查结果，包含暂无更新", async () => {
    const api = host("android");
    localStorage.setItem("updates.automatic", "false");
    const first = render(shell());
    await click("检查更新");
    expect(screen.getByText(release.notes)).toBeVisible();
    first.unmount();

    const version = pending<{ version: string; build: string }>();
    api.currentVersion.mockReturnValueOnce(version.promise);
    api.check.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...release, notes: "测试版新说明" });
    const second = render(shell());
    await click("检查更新");
    expect(screen.getByText(/正式版暂无更新/)).toBeVisible();
    await chooseChannel("beta");
    await click("检查更新");
    await chooseChannel("stable");
    await act(async () => version.resolve({ version: "0.3.0", build: "8" }));
    expect(screen.queryByTitle("设置，有可用更新")).toBeNull();
    expect(screen.queryByText(release.notes)).toBeNull();
    second.unmount();

    render(shell());
    await chooseChannel("beta");
    expect(screen.getByText("测试版新说明")).toBeVisible();
    await chooseChannel("stable");
    expect(screen.queryByTitle("设置，有可用更新")).toBeNull();
    expect(api.check).toHaveBeenCalledTimes(3);
  });

  it.each(["检查更新", "仅下载"])("点「%s」发现访问码失效，切换渠道和重启后仍需验证", async action => {
    const api = host();
    localStorage.setItem("updates.automatic", "false");
    const first = render(shell());
    await chooseChannel("beta");
    await click("检查更新");
    (action === "仅下载" ? api.download : api.check).mockRejectedValueOnce(new Error("请输入测试版访问码。"));
    await click(action);
    await chooseChannel("stable");
    await click("检查更新");
    await chooseChannel("beta");
    expect(screen.getByRole("alert")).toHaveTextContent("访问码失效");
    expect(screen.queryByTitle("设置，有可用更新")).toBeNull();
    first.unmount();

    const second = render(shell());
    const input = await screen.findByLabelText("测试版访问码");
    expect(screen.queryByText("测试版访问码已保存到本机")).toBeNull();
    expect(screen.queryByTitle("设置，有可用更新")).toBeNull();
    fireEvent.change(input, { target: { value: "verified-new-code" } });
    api.check.mockResolvedValueOnce(null);
    await click("验证并保存");
    expect(JSON.stringify(localStorage)).not.toContain("verified-new-code");
    second.unmount();
    render(shell());
    expect(await screen.findByText("测试版访问码已保存到本机")).toBeVisible();
    expect(screen.queryByTitle("设置，有可用更新")).toBeNull();
  });

  it("原生凭据已移除后，新保存的访问码不继承旧码的失效状态", async () => {
    const api = host("android");
    localStorage.setItem("updates.automatic", "false");
    api.check.mockRejectedValueOnce(new Error("请输入测试版访问码。"));
    render(shell());
    await chooseChannel("beta");
    await click("检查更新");
    expect(screen.getByRole("alert")).toHaveTextContent("访问码失效");
    await chooseChannel("stable");
    api.hasBetaCode.mockResolvedValueOnce(false);
    await chooseChannel("beta");
    expect(screen.queryByRole("alert")).toBeNull();
    await chooseChannel("stable");
    await chooseChannel("beta");
    expect(screen.getByText("测试版访问码已保存到本机")).toBeVisible();
  });

  it("测试版下载时访问码失效可直接重新验证，且不沿用失效前的重启选择", async () => {
    const api = host("win32");
    api.download.mockRejectedValueOnce(new Error("请输入测试版访问码。"));
    render(shell());
    await act(async () => { fireEvent.change(channel(), { target: { value: "beta" } }); });
    await click("更新并重启");
    expect(screen.getByRole("alert")).toHaveTextContent("访问码失效");
    expect(screen.queryByText("测试版访问码已保存到本机")).toBeNull();
    expect(screen.queryByRole("button", { name: "更新并重启" })).toBeNull();
    fireEvent.change(screen.getByLabelText("测试版访问码"), { target: { value: "renewed" } });
    await click("验证并保存");
    expect(api.check).toHaveBeenLastCalledWith("beta", "renewed");
    expect(api.download).toHaveBeenCalledOnce();
    await click("仅下载");
    expect(api.download).toHaveBeenCalledTimes(2);
    expect(api.install).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it("仅下载保留进度，离开设置后不会重启，回来明确确认并等待播放位置保存才安装", async () => {
    const updates = host("win32");
    const download = pending<null>();
    const save = pending<() => void>();
    prepare.mockReturnValueOnce(save.promise);
    updates.download.mockReturnValueOnce(download.promise);
    const view = render(shell());
    await click("检查更新");
    await click("仅下载");
    act(() => updates.progress({ downloaded: 1048576, total: null }));
    expect(screen.getByRole("progressbar")).not.toHaveAttribute("value");
    act(() => updates.progress({ downloaded: 2097152, total: 4194304 }));
    expect(screen.getByText("50%")).toBeVisible();
    view.rerender(shell(false));
    await act(async () => download.resolve(null));
    expect(prepare).not.toHaveBeenCalled();
    expect(updates.install).not.toHaveBeenCalled();
    view.rerender(shell());
    await click("重启并安装");
    await waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    expect(updates.install).not.toHaveBeenCalled();
    await act(async () => save.resolve(updates.resume));
    expect(updates.download.mock.calls).toEqual([["stable", release]]);
    expect(updates.install.mock.calls).toEqual([["stable", release]]);
    expect(updates.resume).not.toHaveBeenCalled();
  });

  it("重复点击仅下载一次，取消后即使下载完成通知迟到也不能触发安装", async () => {
    const updates = host();
    const download = pending<null>();
    updates.download.mockReturnValueOnce(download.promise);
    render(shell());
    await click("检查更新");
    const update = button("更新并重启");
    fireEvent.click(update);
    fireEvent.click(update);
    expect(channel()).toBeDisabled();
    expect(updates.download).toHaveBeenCalledOnce();
    await click("取消下载");
    expect(updates.cancel.mock.calls).toEqual([["stable"]]);
    await act(async () => download.resolve(null));
    expect(channel()).toBeEnabled();
    expect(screen.queryByRole("button", { name: "重启并安装" })).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
    expect(updates.install).not.toHaveBeenCalled();
  });

  it("日检到期时不打断下载，下载取消后仍能自动检查", async () => {
    vi.useFakeTimers();
    const api = host();
    const download = pending<null>();
    api.download.mockReturnValueOnce(download.promise);
    render(shell());
    await click("检查更新");
    await advance(86_400_000 - 1000);
    await click("仅下载");
    await advance(2000);
    expect(api.check).toHaveBeenCalledOnce();
    await click("取消下载");
    await act(async () => download.resolve(null));
    await advance(60_000);
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it("下载或签名校验失败时不暂停播放，也不执行安装", async () => {
    const updates = host();
    updates.download.mockRejectedValueOnce(new Error("更新包签名验证失败"));
    render(shell());
    await click("检查更新");
    await click("更新并重启");
    expect(screen.getByRole("alert")).toBeVisible();
    expect(prepare).not.toHaveBeenCalled();
    expect(updates.install).not.toHaveBeenCalled();
  });

  it("播放位置保存失败时中止一键更新", async () => {
    const updates = host();
    prepare.mockRejectedValueOnce(new Error("未能保存播放位置"));
    render(shell());
    await click("检查更新");
    await click("更新并重启");
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(updates.install).not.toHaveBeenCalled();
    expect(button("重启并安装")).toBeEnabled();
  });

  it.each([
    ["重启并安装", "请重新检查更新。"],
    ["手动下载", "请重新检查更新。"],
    ["重启并安装", "更新包校验失败，已停止安装。请重新下载。"],
  ])("%s 返回「%s」后允许重新检查并下载", async (action, reason) => {
    const api = host();
    api.check.mockResolvedValueOnce({ ...release, cached: true });
    (action === "手动下载" ? api.open : api.install).mockRejectedValueOnce(new Error(reason));
    render(shell());
    await click("检查更新");
    await click(action);
    expect(screen.getByRole("alert")).toHaveTextContent(reason);
    expect(button("检查更新")).toBeEnabled();
    await click("仅下载");
    expect(api.check).toHaveBeenCalledTimes(2);
    expect(api.download).toHaveBeenCalledExactlyOnceWith("stable", release);
    expect(button("重启并安装")).toBeEnabled();
  });

  it("一键更新在安装失败时恢复先前的播放", async () => {
    const updates = host();
    updates.install.mockRejectedValueOnce(new Error("安装目录不可写"));
    render(shell());
    await click("检查更新");
    await click("更新并重启");
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(updates.download.mock.calls).toEqual([["stable", release]]);
    expect(updates.install.mock.calls).toEqual([["stable", release]]);
    expect(updates.resume).toHaveBeenCalledOnce();
  });
});

describe("更新检查让位给用户操作", () => {
  it.each(["win32", "darwin", "android", "ios"])("%s 可用同一请求手动接管慢检查，也能立即切换渠道", async platform => {
    vi.useFakeTimers();
    const api = host(platform);
    const slow = pending<typeof release>();
    api.check.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ ...release, notes: "来自新渠道" });
    render(shell());
    await advance(15000);
    expect(channel()).toBeEnabled();
    expect(button("检查更新")).toBeEnabled();
    await click("检查更新");
    expect(api.check).toHaveBeenCalledOnce();
    expect(channel()).toBeEnabled();
    await act(async () => { fireEvent.change(channel(), { target: { value: "beta" } }); });
    expect(api.cancelCheck).toHaveBeenCalledExactlyOnceWith("stable");
    expect(api.check.mock.calls).toEqual([["stable"], ["beta"]]);
    await act(async () => slow.resolve(release));
    expect(screen.getByText("来自新渠道")).toBeVisible();
    expect(screen.queryByText(release.notes)).toBeNull();
  });

  it.each(["darwin", "ios"])("%s 关闭自动检查立即作废未完成的后台工作", async platform => {
    vi.useFakeTimers();
    const api = host(platform);
    const slow = pending<typeof release>();
    api.check.mockReturnValueOnce(slow.promise);
    render(shell());
    await advance(15000);
    fireEvent.click(automatic());
    expect(api.cancelCheck).toHaveBeenCalledExactlyOnceWith("stable");
    await act(async () => slow.resolve(release));
    await advance(2 * 86400000);
    expect(api.check).toHaveBeenCalledOnce();
    expect(screen.queryByText(release.notes)).toBeNull();
  });

  it("后台失败恢复联网可再查，刷新失败保留上次说明，第二天保持应用打开也能检查", async () => {
    vi.useFakeTimers();
    const api = host("android");
    api.check.mockRejectedValueOnce(new Error("网络不可用"));
    const view = render(shell());
    await advance(15000);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent(window, new Event("online"));
    await advance(1000);
    expect(api.check).toHaveBeenCalledTimes(2);
    api.check.mockRejectedValueOnce(new Error("网络不可用"));
    await click("检查更新");
    expect(screen.getByText(release.notes)).toBeVisible();
    expect(screen.getByText(/上次检查的结果/)).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("网络不可用");
    view.unmount();
    render(shell());
    await advance(15000);
    expect(screen.getByText(release.notes)).toBeVisible();
    expect(api.check).toHaveBeenCalledTimes(3);
    await advance(86400000);
    expect(api.check).toHaveBeenCalledTimes(4);
    expect(screen.queryByText(/上次检查的结果/)).toBeNull();
  });

  it.each([["android", "手动下载"], ["ios", "前往下载页"]])("%s 历史提示不能跨已安装版本或直接授权打开另一个版本", async (platform, open) => {
    vi.useFakeTimers();
    const api = host(platform);
    const view = render(shell());
    await click("检查更新");
    view.unmount();
    const second = render(shell());
    await advance(15000);
    expect(screen.getByText(release.notes)).toBeVisible();
    api.check.mockResolvedValueOnce({ ...release, build: 2, notes: "已替换版本" });
    await click(open);
    expect(api.check).toHaveBeenCalledTimes(2);
    expect(api.open).not.toHaveBeenCalled();
    expect(screen.getByText("已替换版本")).toBeVisible();
    await click(open);
    expect(api.open).toHaveBeenCalledExactlyOnceWith("stable", { ...release, build: 2, notes: "已替换版本" });
    second.unmount();
    api.currentVersion.mockResolvedValueOnce({ version: "0.3.1", build: "2" });
    render(shell());
    await advance(10);
    expect(screen.queryByText("已替换版本")).toBeNull();
  });

  it.each(["darwin", "win32"])("%s 退出后核实缓存并复用已下载包，未复核前不会重启", async platform => {
    vi.useFakeTimers();
    const api = host(platform);
    api.download.mockResolvedValueOnce({ retained: true });
    const view = render(shell());
    await click("检查更新");
    await click("仅下载");
    expect(screen.getByText(/已验证并缓存在本机/)).toBeVisible();
    view.unmount();
    render(shell());
    await advance(15000);
    expect(api.install).not.toHaveBeenCalled();
    expect(api.check).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/上次已下载/)).toBeVisible();
    api.check.mockResolvedValueOnce({ ...release, cached: true });
    await click("核对并重启安装");
    expect(api.check).toHaveBeenCalledTimes(2);
    expect(api.download).toHaveBeenCalledOnce();
    expect(api.install).toHaveBeenCalledExactlyOnceWith("stable", { ...release, cached: true });
  });

  it("缓存过期先提示，不能直接重新下载或安装", async () => {
    vi.useFakeTimers();
    const api = host();
    api.download.mockResolvedValueOnce({ retained: true });
    const view = render(shell());
    await click("检查更新");
    await click("仅下载");
    view.unmount();
    render(shell());
    await advance(15000);
    await click("核对并重启安装");
    expect(api.download).toHaveBeenCalledOnce();
    expect(api.install).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("过期或不可用");
    expect(button("仅下载")).toBeEnabled();
  });
});

describe("后台任务的优先级", () => {
  it("反复回到前台不会缩短失败重试间隔，手动操作可以立即检查", async () => {
    vi.useFakeTimers();
    const api = host("darwin");
    api.check.mockRejectedValueOnce(new Error("暂不可用"));
    render(shell());
    await advance(15001);
    for (let turn = 0; turn < 3; turn++) {
      fireEvent(window, new Event("focus"));
      await advance(1000);
    }
    expect(api.check).toHaveBeenCalledOnce();
    await click("检查更新");
    expect(api.check).toHaveBeenCalledTimes(2);
    expect(screen.getByText(release.notes)).toBeVisible();
  });

  it("撤销中的后台检查不能把下一次操作转向没有确认过的新版", async () => {
    vi.useFakeTimers();
    const api = host("win32");
    const delayed = pending<typeof release>();
    api.check.mockResolvedValueOnce(release).mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce({ ...release, build: 6, notes: "后来上架的版本" });
    render(shell());
    await click("检查更新");
    await advance(86400001);
    expect(api.check).toHaveBeenCalledTimes(2);
    fireEvent.click(automatic());
    await act(async () => delayed.resolve({ ...release, build: 5, notes: "旧请求" }));
    expect(screen.getByText(release.notes)).toBeVisible();
    await click("更新并重启");
    expect(api.check).toHaveBeenCalledTimes(3);
    expect(screen.getByText("后来上架的版本")).toBeVisible();
    expect(api.install).not.toHaveBeenCalled();
    expect(api.download).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });
});
