import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RecentStart } from "../../../src/renderer/components/RecentStart";
import { SettingsView } from "../../../src/renderer/components/SettingsView";
import { VoiceComicLibraryView, type LocalComicControls, type VoiceComicWork } from "../../../src/renderer/components/VoiceComicLibraryView";

beforeEach(() => {
  vi.stubGlobal("dlsitePlayer", { supportsVoiceComics: true, supportsLocalComics: true,
    invoke: vi.fn().mockResolvedValue(null), on: () => () => {} });
});
afterEach(() => vi.unstubAllGlobals());

const button = (name: string) => screen.getByRole("button", { name });
const root = { id: 14, name: "夜空", path: "/漫画/夜空", workCount: 1, imported: false };
const work: VoiceComicWork = {
  id: "local-comic", title: "海风", code: "RJ01234567", circle: "潮汐社", coverUrl: null,
  durationMs: null, tags: ["旅行"], addedAt: "2026-11-12",
  versions: [{ id: "ja", title: "海风.mp4", edition: "original", format: "MP4", durationMs: null }],
};
function controls(options: Partial<LocalComicControls> = {}): LocalComicControls {
  return {
    active: true, hasServer: false, roots: [root], pending: false,
    select: vi.fn(), add: vi.fn(), refresh: vi.fn(), remove: vi.fn(),
    setOnlineMetadata: vi.fn(), onRefreshMetadata: vi.fn(), ...options,
  };
}

it.each([false, true])("快速开始只保留一个音声漫画入口，移动端 %s", mobile => {
  const onOpenComics = vi.fn();
  const onService = vi.fn();
  const props = { pending: false, hasLocal: false, hasKikoeru: false, hasComics: false,
    mobile, connecting: false, onOnline: vi.fn(), onOpenComics, onService };
  const { rerender } = render(<RecentStart {...props} />);
  expect(screen.getAllByRole("button", { name: /漫画/ })).toHaveLength(1);
  fireEvent.click(button("打开音声漫画"));
  expect(onOpenComics).toHaveBeenCalledOnce();
  expect(onService).not.toHaveBeenCalled();
  rerender(<RecentStart {...props} hasComics localComicsBusy />);
  expect(button("打开音声漫画")).toBeDisabled();
});

it("设置保留总开关，未启用时可选择来源，已配置时标明两个来源，忙碌期间不可重复触发", () => {
  const onOpenComics = vi.fn();
  const onToggleVoiceComic = vi.fn();
  const props = { onToggleVoiceComic, onOpenComics };
  const { rerender } = render(<SettingsView {...props} />);
  const enabled = screen.getByRole("switch", { name: "启用音声漫画" });
  expect(enabled).toBeEnabled();
  expect(enabled).not.toBeChecked();
  fireEvent.click(button("选择来源"));
  expect(onOpenComics).toHaveBeenCalledOnce();
  expect(onToggleVoiceComic).not.toHaveBeenCalled();
  const connection = { configured: true, needsSetup: false, serviceUrl: "https://comic.example.test" };
  rerender(<SettingsView {...props} voiceComicEnabled voiceComicConnection={connection} localComicRootCount={2} localComicsBusy />);
  expect(button("打开音声漫画")).toHaveAccessibleDescription("本地音声漫画、远程音声漫画");
  expect(button("打开音声漫画")).toBeDisabled();
  expect(enabled).toBeChecked();
  expect(enabled).toBeDisabled();
});

it.each([false, true])("首次只展示两种来源，首扫前可管理在线补全，扫描失败后可重试，移动端 %s", mobile => {
  const local = controls({ mobile, roots: [] });
  const onOpenSettings = vi.fn();
  const { rerender } = render(<VoiceComicLibraryView local={local} onOpenSettings={onOpenSettings} />);
  const choices = screen.getByRole("group", { name: "已部署音声漫画服务吗？" });
  expect(within(choices).getAllByRole("button")).toHaveLength(2);
  expect(button("本地音声漫画")).toHaveAccessibleDescription(/没有.*选择文件夹/);
  expect(button("远程音声漫画")).toHaveAccessibleDescription(/有.*服务地址.*密钥/);
  expect(screen.queryByText(/复制到本机|占用|存储空间|在线补全资料/)).toBeNull();
  expect(screen.queryByLabelText("搜索音声漫画")).toBeNull();
  fireEvent.click(button(mobile ? "来源设置" : "管理来源"));
  const toggle = screen.getByRole("switch", { name: "在线补全资料" });
  expect(toggle).toHaveAccessibleDescription(/DLsite/);
  fireEvent.click(toggle);
  expect(local.setOnlineMetadata).toHaveBeenCalledWith(false);
  expect(local.add).not.toHaveBeenCalled();
  fireEvent.click(button("完成"));
  fireEvent.click(button("本地音声漫画"));
  expect(local.add).toHaveBeenCalledOnce();
  expect(onOpenSettings).not.toHaveBeenCalled();
  fireEvent.click(button("远程音声漫画"));
  expect(onOpenSettings).toHaveBeenCalledOnce();
  expect(local.select).not.toHaveBeenCalled();
  rerender(<VoiceComicLibraryView local={{ ...local, pending: true, message: "正在扫描…" }} onOpenSettings={onOpenSettings} />);
  expect(button("本地音声漫画")).toBeDisabled();
  expect(button("远程音声漫画")).toBeDisabled();
  expect(screen.getByRole("status")).toHaveTextContent("正在扫描…");
  rerender(<VoiceComicLibraryView local={{ ...local, error: "空间不足" }} />);
  expect(screen.getByRole("alert")).toHaveTextContent("空间不足");
  expect(button("本地音声漫画")).toBeEnabled();
});

it("切到未配置的来源时先选择文件夹或连接服务，完成前保留现有来源", () => {
  const local = controls();
  const onOpenSettings = vi.fn();
  const { rerender } = render(<VoiceComicLibraryView local={local} works={[work]} onOpenSettings={onOpenSettings} />);
  fireEvent.click(button("远程音声漫画"));
  expect(onOpenSettings).toHaveBeenCalledOnce();
  expect(button("本地音声漫画")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(button("更换文件夹"));
  fireEvent.click(button("连接服务"));
  expect(onOpenSettings).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("dialog")).toBeNull();
  const remote = { ...local, active: false, hasServer: true, roots: [], serverName: "comic.example.test" };
  rerender(<VoiceComicLibraryView local={remote} works={[work]} onOpenSettings={onOpenSettings} />);
  expect(screen.getByText("comic.example.test")).toBeVisible();
  fireEvent.click(button("更换服务"));
  expect(onOpenSettings).toHaveBeenCalledTimes(3);
  fireEvent.click(button("本地音声漫画"));
  expect(local.add).toHaveBeenCalledOnce();
  expect(local.select).not.toHaveBeenCalled();
  expect(button("远程音声漫画")).toHaveAttribute("aria-pressed", "true");
  rerender(<VoiceComicLibraryView local={{ ...remote, error: "文件夹不可用" }} works={[work]} onOpenSettings={onOpenSettings} />);
  expect(screen.getByRole("alert")).toHaveTextContent("文件夹不可用");
  expect(button("远程音声漫画")).toHaveAttribute("aria-pressed", "true");
});

it("已配置两种来源时只展示当前库的操作和错误，切换无需重新配置", () => {
  const local = controls({ hasServer: true });
  const scan = { start: vi.fn(), disabled: false, scanUnavailable: false, error: null, message: null };
  const props = { scan, connectionError: "无法连接服务", works: [work] };
  const { rerender } = render(<VoiceComicLibraryView {...props} local={local} />);
  expect(screen.queryByText("无法连接服务")).toBeNull();
  expect(screen.queryByText("扫描远程目录")).toBeNull();
  fireEvent.click(button("管理来源"));
  fireEvent.click(button("重新扫描"));
  expect(local.refresh).toHaveBeenCalledOnce();
  fireEvent.click(button("远程音声漫画"));
  expect(local.select).toHaveBeenCalledWith(false);
  rerender(<VoiceComicLibraryView {...props} local={{ ...local, active: false }} />);
  expect(screen.queryByText("重新扫描")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("无法连接服务");
  fireEvent.click(button("扫描远程目录"));
  expect(scan.start).toHaveBeenCalledOnce();
  fireEvent.click(button("本地音声漫画"));
  expect(local.select).toHaveBeenLastCalledWith(true);
  expect(local.add).not.toHaveBeenCalled();
});

it("移动端来源切换与在线库共用页头，远程状态、扫描、换服和管理入口各自可用", () => {
  const local = controls({ mobile: true, active: false, hasServer: true, serverName: "comics.example.test" });
  const scan = { start: vi.fn(), disabled: false, scanUnavailable: false, error: null, message: null };
  const props = { local, scan, works: [work], onOpenSettings: vi.fn(), onReconnect: vi.fn() };
  const { container, rerender } = render(<VoiceComicLibraryView {...props} />);
  const heading = container.querySelector(".library-header-heading")!;
  const sources = screen.getByRole("group", { name: "音声漫画来源" });
  expect(heading.firstElementChild).toBe(sources);
  expect(sources).toHaveClass("library-switcher");
  expect(sources.querySelector("svg")).toBeNull();
  expect(screen.getByRole("heading", { name: "音声漫画" })).toHaveClass("visually-hidden");
  expect(heading).toHaveTextContent("已连接");
  expect(heading).toHaveTextContent("1 部作品");
  expect(screen.queryByText(local.serverName!)).toBeNull();
  expect(container.querySelector(".comic-source-bar")).toBeNull();
  expect(within(heading as HTMLElement).getAllByRole("button")).toHaveLength(3);
  expect(screen.queryByRole("button", { name: "扫描远程目录" })).toBeNull();
  expect(screen.queryByRole("button", { name: "更换服务" })).toBeNull();
  expect(button("来源设置")).toHaveTextContent("来源设置");
  fireEvent.click(button("来源设置"));
  expect(screen.getByRole("dialog", { name: "来源设置" })).toHaveTextContent(local.serverName!);
  expect(button("扫描远程目录")).toHaveAccessibleDescription(/服务器.*所有设备共用/);
  expect(button("更换服务")).toHaveAccessibleDescription(/切换已保存的服务/);
  fireEvent.click(screen.getByText(/所有设备共用的漫画目录/));
  fireEvent.click(screen.getByText(/切换已保存的服务/));
  fireEvent.click(button("完成"));
  expect(scan.start).not.toHaveBeenCalled();
  expect(props.onOpenSettings).not.toHaveBeenCalled();
  fireEvent.click(button("来源设置"));
  fireEvent.click(button("扫描远程目录"));
  expect(scan.start).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(button("来源设置"));
  fireEvent.click(button("更换服务"));
  expect(props.onOpenSettings).toHaveBeenCalledOnce();
  rerender(<VoiceComicLibraryView {...props} connectionError="服务无响应" />);
  expect(screen.queryByText("已连接")).toBeNull();
  expect(heading).toHaveTextContent("连接失败");
  fireEvent.click(button("来源设置"));
  fireEvent.click(button("重新连接"));
  expect(props.onReconnect).toHaveBeenCalledOnce();
});

it("移动端设置解释远程服务不支持扫描的原因，禁用时不能开始扫描", () => {
  const local = controls({ mobile: true, active: false, hasServer: true });
  const scan = { start: vi.fn(), disabled: true, scanUnavailable: true, error: null, message: null };
  render(<VoiceComicLibraryView local={local} works={[work]} scan={scan} />);
  fireEvent.click(button("来源设置"));
  expect(button("扫描远程目录")).toBeDisabled();
  expect(button("扫描远程目录")).toHaveAccessibleDescription(/未开放扫描/);
  fireEvent.click(button("扫描远程目录"));
  expect(scan.start).not.toHaveBeenCalled();
});

it("移动端本地操作只放在设置内，并说明复制、重扫和补全的范围", () => {
  const local = controls({ mobile: true, hasServer: true });
  const { rerender } = render(<VoiceComicLibraryView local={local} works={[work]} />);
  expect(screen.getByText("1 个文件夹")).toBeVisible();
  expect(button("本地音声漫画")).toHaveAttribute("aria-pressed", "true");
  for (const name of ["添加文件夹", "重新扫描", "更新作品信息"]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
  fireEvent.click(button("来源设置"));
  expect(button("添加文件夹")).toHaveAccessibleDescription(/复制到本机/);
  expect(button("重新扫描")).toHaveAccessibleDescription(/已导入的本机副本/);
  expect(button("更新作品信息")).toHaveAccessibleDescription(/DLsite/);
  fireEvent.click(button("重新扫描"));
  fireEvent.click(button("来源设置"));
  fireEvent.click(button("添加文件夹"));
  expect(local.refresh).toHaveBeenCalledOnce();
  expect(local.add).toHaveBeenCalledOnce();
  rerender(<VoiceComicLibraryView local={{ ...local, pending: true }} works={[work]} />);
  expect(button("远程音声漫画")).toBeDisabled();
  fireEvent.click(button("来源设置"));
  for (const name of ["添加文件夹", "重新扫描", "更新作品信息"]) expect(button(name)).toBeDisabled();
});

it("桌面端保留原来的漫画标题、带图标的来源栏和文件夹名称", () => {
  const { container } = render(<VoiceComicLibraryView local={controls()} works={[work]} />);
  expect(screen.getByRole("heading", { name: "音声漫画" })).not.toHaveClass("visually-hidden");
  expect(container.querySelector(".library-header-heading .library-switcher")).toBeNull();
  expect(container.querySelector(".library-header-toolbar .comic-source-bar")).toHaveTextContent(root.name);
  expect(button("本地音声漫画").querySelector("svg")).not.toBeNull();
  expect(button("更换文件夹")).toBeVisible();
});

it.each([false, true])("移除时单独确认对原件或副本的影响，取消后保留来源，移动端 %s", mobile => {
  const local = controls({ mobile, roots: [{ ...root, imported: mobile, path: mobile ? "" : root.path }] });
  render(<VoiceComicLibraryView local={local} works={[work]} />);
  const name = mobile ? "来源设置" : "管理来源";
  fireEvent.click(button(name));
  const dialog = screen.getByRole("dialog", { name });
  expect(dialog).not.toHaveTextContent(/占用本机空间|占用存储空间/);
  if (!mobile) expect(dialog).toHaveTextContent(root.path);
  fireEvent.click(button("移除 夜空"));
  const confirm = screen.getByRole("alertdialog");
  if (!mobile) expect(confirm).toHaveTextContent(root.path);
  expect(confirm).toHaveAccessibleDescription(mobile ? /导入的本机副本/ : /仅从漫画库移除.*索引/);
  expect(confirm).toHaveAccessibleDescription(/原文件夹和文件会保留/);
  fireEvent.click(button("取消"));
  expect(local.remove).not.toHaveBeenCalled();
  fireEvent.click(button("移除 夜空"));
  fireEvent.click(button("确认移除"));
  expect(local.remove).toHaveBeenCalledExactlyOnceWith(root.id);
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

it("在线补全默认开启，关闭后隐藏刷新入口，本地详情始终读取已有标签", () => {
  const local = controls();
  const onLoadDlsiteTags = vi.fn().mockResolvedValue([]);
  const props = { works: [work], onLoadDlsiteTags };
  const { rerender } = render(<VoiceComicLibraryView local={local} {...props} />);
  fireEvent.click(button("管理来源"));
  const toggle = screen.getByRole("switch", { name: "在线补全资料" });
  expect(toggle).toBeChecked();
  expect(button("更新作品信息")).toBeEnabled();
  fireEvent.click(toggle);
  expect(local.setOnlineMetadata).toHaveBeenCalledWith(false);
  rerender(<VoiceComicLibraryView local={{ ...local, onlineMetadata: false, error: "无法保存设置" }} {...props} />);
  expect(within(screen.getByRole("dialog")).getByRole("alert")).toHaveTextContent("无法保存设置");
  expect(screen.queryByText("更新作品信息")).toBeNull();
  fireEvent.click(button("完成"));
  fireEvent.click(button("查看作品 海风"));
  expect(within(screen.getByRole("dialog")).getByText("旅行")).toBeVisible();
  expect(onLoadDlsiteTags).not.toHaveBeenCalled();
});

it("同名文件夹各自管理，确认移除时显示实际路径，只移除所选目录", () => {
  const other = { ...root, id: 27, path: "/收藏/夜空" };
  const local = controls({ roots: [root, other] });
  render(<VoiceComicLibraryView local={local} works={[work]} />);
  fireEvent.click(button("管理文件夹"));
  const item = screen.getByText(other.path).closest("li")!;
  fireEvent.click(within(item).getByRole("button", { name: "移除 夜空" }));
  expect(screen.getByRole("alertdialog")).toHaveTextContent(other.path);
  fireEvent.click(button("确认移除"));
  expect(local.remove).toHaveBeenCalledExactlyOnceWith(other.id);
});
