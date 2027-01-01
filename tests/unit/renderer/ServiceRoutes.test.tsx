import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SettingsView } from "../../../src/renderer/components/SettingsView";
import { ServiceConnectionForm } from "../../../src/renderer/components/ServiceConnectionForm";
import type { RouteService, RouteStatus, ServiceRoutes } from "../../../src/shared/serviceRoutes";

vi.mock("../../../src/renderer/components/MediaCacheSettings", () => ({ MediaCacheSettings: () => null }));
const primary = "https://nas.example.net/mount";
const lan = "http://192.168.1.9:8888";
const initial: RouteStatus = { primary, mode: "auto", active: primary, local: false, alternate: "", choices: [] };

function bridge(info: RouteStatus, mobile = false) {
  let listener: Parameters<ServiceRoutes["onChange"]>[0] | undefined;
  const routes: ServiceRoutes = {
    get: vi.fn(async () => info),
    save: vi.fn(async change => info = { ...info, mode: change.mode, alternate: change.alternate, active: null }),
    check: vi.fn(async () => info = { ...info, active: info.mode === "primary" ? primary : lan, local: info.mode !== "primary" }),
    onChange: vi.fn(callback => { listener = callback; return () => { listener = undefined; }; }),
  };
  vi.stubGlobal("dlsitePlayer", { routes, isTauri: true, isMobile: mobile, invoke: vi.fn(async () => []), on: vi.fn() });
  const notify = async (service: RouteService | null, next: RouteStatus) => {
    info = next;
    await act(async () => listener?.(service));
  };
  return { routes, notify };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("同一个漫画反代地址省略协议时沿用原密钥，更改路径时清空已输入的密钥", async () => {
  bridge(initial, true);
  const onSetup = vi.fn().mockResolvedValue(undefined);
  render(<ServiceConnectionForm service="音声漫画" settings={{ serviceUrl: primary, hasToken: true }}
    heading="音声漫画" onSetup={onSetup} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑远程音声漫画连接" }));
  const address = screen.getByLabelText("远程音声漫画服务地址");
  const token = () => screen.getByLabelText("远程音声漫画访问密钥");
  fireEvent.change(address, { target: { value: "nas.example.net:443/mount/" } });
  expect(token()).not.toBeRequired();
  fireEvent.change(token(), { target: { value: "typed" } });
  fireEvent.blur(address);
  expect(token()).toHaveValue("typed");
  fireEvent.change(address, { target: { value: "nas.example.net/other" } });
  expect(token()).toHaveValue("");
  expect(token()).toBeRequired();
  fireEvent.change(address, { target: { value: "nas.example.net/mount" } });
  fireEvent.submit(screen.getByRole("form", { name: "远程音声漫画连接" }));
  await waitFor(() => expect(onSetup).toHaveBeenCalledWith({ serviceUrl: primary }));
});

it("备用线路不接受不完整的 IP 和端口组合", async () => {
  const { routes } = bridge(initial);
  render(<SettingsView kikoeruServerUrl={primary} onConnectKikoeru={vi.fn()} />);
  fireEvent.click(await screen.findByText("添加备用线路"));
  fireEvent.change(screen.getByLabelText("备用地址"), { target: { value: "10.1:8888" } });
  fireEvent.click(screen.getByText("保存线路"));
  expect(routes.save).not.toHaveBeenCalled();
  expect(await screen.findByRole("alert")).toHaveTextContent("地址");
});

it.each([
  ["backup.example.net:8443/remote", "https://backup.example.net:8443/remote", "new.example.net/download", "https://new.example.net/download"],
  ["[fd00::8]:41810/remote", "http://[fd00::8]:41810/remote", "[fc00::9]", "http://[fc00::9]:8092"],
])("补全 NAS 主地址和备用线路 %s 时保留同一地址的令牌", async (backup, resolvedBackup, input, resolved) => {
  const { routes } = bridge(initial);
  const onSetup = vi.fn();
  render(<ServiceConnectionForm service="NAS" settings={{serviceUrl:primary}} heading="NAS" onSetup={onSetup} />);
  fireEvent.click(await screen.findByText("添加备用线路"));
  const alternate = screen.getByLabelText("备用地址");
  fireEvent.change(alternate, { target: { value: backup } });
  fireEvent.blur(alternate);
  expect(alternate).toHaveValue(resolvedBackup);
  fireEvent.change(screen.getByLabelText("备用地址访问密钥"), { target: { value: "other" } });
  fireEvent.click(screen.getByText("保存线路"));
  await waitFor(() => expect(routes.save).toHaveBeenCalledWith(expect.objectContaining({
    service: "nas", alternate: resolvedBackup, token: "other",
  })));
  fireEvent.click(await screen.findByRole("button", {name:"编辑NAS 下载服务"}));
  const field = screen.getByLabelText("NAS 下载服务地址");
  fireEvent.change(field, {target:{value:input}});
  fireEvent.change(screen.getByLabelText("下载服务 API 令牌"), {target:{value:"entered"}});
  fireEvent.blur(field);
  expect(field).toHaveValue(resolved);
  fireEvent.click(screen.getByText("保存 NAS 设置"));
  await waitFor(() => expect(onSetup).toHaveBeenCalledWith({ serviceUrl:resolved, token:"entered" }));
});

it("为桌面 Kikoeru 添加独立验证的备用线路，实际选线更新不切换账号或来源", async () => {
  const { routes, notify } = bridge({ ...initial, username: "listener" });
  const onConnect = vi.fn();
  render(<SettingsView kikoeruServerUrl={primary} onConnectKikoeru={onConnect} />);
  fireEvent.click(await screen.findByText("添加备用线路"));
  fireEvent.change(screen.getByLabelText("备用地址"), { target: { value: "192.168.1.9:8888" } });
  const password = screen.getByLabelText(/备用地址密码/);
  fireEvent.change(password, { target: { value: "entered-for-new-address" } });
  fireEvent.click(screen.getByText("保存线路"));
  expect(await screen.findByText(/局域网 · http/)).toBeVisible();
  expect(routes.save).toHaveBeenCalledWith({ service:"kikoeru", primary, alternate:lan, mode:"auto",
    username:"listener", password:"entered-for-new-address" });
  expect(password).not.toBeInTheDocument();
  await notify("kikoeru", { ...initial, alternate: lan });
  expect(screen.getByText(/远程 · https/)).toBeVisible();
  expect(screen.getByLabelText("已保存的Kikoeru 服务器")).toHaveValue(primary);
  fireEvent.click(screen.getByText("线路设置"));
  fireEvent.change(screen.getByLabelText("选线方式"), {target:{value:"primary"}});
  fireEvent.click(screen.getByText("保存线路"));
  expect(await screen.findByText("手动线路")).toBeVisible();
  expect(routes.save).toHaveBeenLastCalledWith({service:"kikoeru",primary,alternate:lan,mode:"primary"});
  expect(onConnect).not.toHaveBeenCalled();
});

it("手机端漫画在网络变化时重测，失败后恢复，不清空编辑中的选择", async () => {
  const { routes, notify } = bridge({ ...initial, alternate:lan, choices:[lan] }, true);
  const onSetup = vi.fn();
  render(<ServiceConnectionForm service="音声漫画" settings={{serviceUrl:primary}}
    heading="音声漫画" onSetup={onSetup} />);
  expect(screen.getByRole("group", { name: "远程音声漫画线路" })).toBeVisible();
  expect(screen.getByRole("combobox", { name: "已保存的远程音声漫画连接" })).toHaveValue(primary);
  expect(await screen.findByText(/远程 · https/)).toBeVisible();
  vi.mocked(routes.check).mockRejectedValueOnce(new Error("当前离线"));
  await notify(null, { ...initial, alternate: lan, active:null });
  expect(await screen.findByRole("alert")).toHaveTextContent("当前离线");
  fireEvent.click(screen.getByText("线路设置"));
  fireEvent.change(screen.getByLabelText("选线方式"), {target:{value:"alternate"}});
  await notify("comic", { ...initial, alternate:lan, active:lan, local:true });
  expect(screen.getByLabelText("选线方式")).toHaveValue("alternate");
  fireEvent.click(screen.getByText("取消"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(/局域网 · http/)).toBeVisible();
  expect(onSetup).not.toHaveBeenCalled();
});

it("保存失败保留旧线路，选择已验证的地址无需再次提交令牌", async () => {
  const { routes } = bridge({ ...initial, choices:[lan] });
  vi.mocked(routes.save).mockRejectedValueOnce(new Error("服务不匹配"));
  render(<ServiceConnectionForm service="NAS" settings={{serviceUrl:primary}}
    heading="NAS 下载" onSetup={vi.fn()} />);
  fireEvent.click(await screen.findByText("添加备用线路"));
  fireEvent.change(screen.getByLabelText("备用线路"), {target:{value:lan}});
  fireEvent.click(screen.getByText("保存线路"));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("服务不匹配"));
  expect(screen.getByText(/远程 · https/)).toBeVisible();
  expect(routes.save).toHaveBeenCalledWith({service:"nas",primary,alternate:lan,mode:"auto"});
  expect(routes.check).not.toHaveBeenCalled();
});
