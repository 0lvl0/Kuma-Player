import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsView } from "../../../src/renderer/components/SettingsView";
import { WindowsTitleBar } from "../../../src/renderer/components/WindowsTitleBar";
import { asmrServers } from "../../../src/shared/asmrServers";

vi.mock("../../../src/renderer/components/MediaCacheSettings", () => ({ MediaCacheSettings: () => null }));

describe("SettingsView", () => {
  beforeEach(() => {
    window.dlsitePlayer = {
      invoke: vi.fn().mockResolvedValue([]),
      on: vi.fn(() => vi.fn()),
    };
  });

  afterEach(() => {
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ["17", "版本 1.2.3 · Build 17"],
    [null, "版本 1.2.3 · 开发版"],
  ])("在偏好设置下方显示当前应用版本（Build %s）", async (build, label) => {
    window.dlsitePlayer.invoke = vi.fn().mockResolvedValue({ version: "1.2.3", build });
    render(<SettingsView />);
    const footer = await screen.findByText(label);
    expect(window.dlsitePlayer.invoke).toHaveBeenCalledWith("app:version");
    expect(footer.previousElementSibling).toBe(screen.getByRole("region", { name: "播放与界面偏好" }));
    expect(screen.queryByRole("button", { name: "保存设置" })).toBeNull();
  });

  it("仅在展开后显示 ASMR.ONE 登录表单，不重复显示播放列表入口", () => {
    render(<SettingsView asmrServerUrl="https://api.asmr-200.com" onConnectKikoeru={vi.fn()}
      kikoeruAccounts={[{ serverUrl: "https://api.asmr-200.com", username: "asmr-user", hasSavedPassword: true }]} />);
    expect(screen.queryByLabelText("ASMR.ONE 密码")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "账号与节点" }));
    expect(screen.getByRole("heading", { name: "登录 ASMR.ONE" })).toBeTruthy();
    expect(screen.getByLabelText("ASMR.ONE 用户名")).toHaveValue("asmr-user");
    expect(screen.getByLabelText("ASMR.ONE 密码")).toHaveValue("");
    expect(screen.getByRole("button", { name: "登录并连接 ASMR.ONE" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /查看.*播放列表/ })).toBeNull();
  });

  it("按地址和账号切换 Kikoeru，排除 ASMR 节点，切换失败不改当前选择", async () => {
    const connect = vi.fn().mockRejectedValueOnce(new Error("offline"));
    const first = "https://nas.example";
    const second = "https://audio.example/workshelf";
    render(<SettingsView kikoeruServerUrl={first} onConnectKikoeru={connect}
      kikoeruAccounts={[
        { serverUrl: first, username: "listener", hasSavedPassword: true },
        { serverUrl: second, username: "reader", hasSavedPassword: true },
        { serverUrl: asmrServers[0].serverUrl, username: "other", hasSavedPassword: true },
      ]} />);
    const picker = screen.getByLabelText("已保存的Kikoeru 服务器");
    expect(within(picker).getAllByRole("option")).toHaveLength(2);
    expect(within(picker).getByRole("option", { name: /reader/ })).toHaveValue(second);
    expect(screen.queryByLabelText("Kikoeru 密码")).toBeNull();
    fireEvent.change(picker, { target: { value: second } });
    expect(connect).toHaveBeenCalledWith(second);
    expect(await screen.findByRole("alert")).toHaveTextContent("原地址未更改");
    expect(picker).toHaveValue(first);
    fireEvent.click(screen.getByRole("button", { name: "编辑未连上的配置" }));
    expect(screen.getByLabelText("Kikoeru 用户名")).toHaveValue("reader");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "添加Kikoeru 服务器" }));
    expect(screen.getByLabelText("Kikoeru 用户名")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("服务器地址"), { target: { value: first + "/" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    expect(screen.getByRole("alert")).toHaveTextContent("该地址已保存");
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("先核对移除目标和影响，取消不改当前连接，选择其他 Kikoeru 地址不发起切换", async () => {
    const current = "https://nas.example";
    const other = "https://audio.example/books";
    const connect = vi.fn();
    const remove = vi.fn().mockResolvedValue(undefined);
    const props = { kikoeruServerUrl: current, onConnectKikoeru: connect, onRemoveKikoeru: remove };
    const { rerender } = render(<SettingsView {...props} kikoeruAccounts={[
      { serverUrl: other, username: "reader", hasSavedPassword: true },
      { serverUrl: asmrServers[0].serverUrl, username: "other", hasSavedPassword: true },
    ]} />);
    const open = () => fireEvent.click(screen.getByRole("button", { name: "移除Kikoeru 服务器" }));
    open();
    expect(screen.getByText(current, { selector: "strong" })).toBeVisible();
    expect(screen.getByText(/仅移除本机保存的连接和凭据/)).toHaveTextContent("保留离线文件和播放记录");
    expect(screen.getByText(/停止该服务的播放/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByLabelText("已保存的Kikoeru 服务器")).toHaveValue(current);
    expect(remove).not.toHaveBeenCalled();
    open();
    const picker = screen.getByLabelText("要移除的 Kikoeru 连接");
    expect(within(picker).getAllByRole("option")).toHaveLength(2);
    fireEvent.change(picker, { target: { value: other } });
    expect(screen.getByText(other, { selector: "strong" })).toBeVisible();
    expect(screen.queryByText(/停止该服务的播放/)).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    expect(remove).toHaveBeenCalledWith(other);
    expect(connect).not.toHaveBeenCalled();
    await screen.findByText("已应用修改");
    rerender(<SettingsView {...props} />);
    expect(screen.getByLabelText("已保存的Kikoeru 服务器")).toHaveValue(current);
    expect(within(screen.getByRole("form", { name: "ASMR.ONE" })).queryByRole("button", { name: /移除/ })).toBeNull();
  });

  it("切换失败后默认移除未连上的地址，移除失败可重试且不会重复提交", async () => {
    const current = "https://nas.example";
    const other = "http://192.168.1.21:8080";
    const connect = vi.fn().mockRejectedValue(new Error("offline"));
    let finish!: () => void;
    const remove = vi.fn().mockRejectedValueOnce(new Error("private details"))
      .mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    render(<SettingsView kikoeruServerUrl={current} onConnectKikoeru={connect} onRemoveKikoeru={remove}
      kikoeruAccounts={[{ serverUrl: other, username: "reader", hasSavedPassword: true }]} />);
    fireEvent.change(screen.getByLabelText("已保存的Kikoeru 服务器"), { target: { value: other } });
    await screen.findByText("编辑未连上的配置");
    fireEvent.click(screen.getByRole("button", { name: "移除Kikoeru 服务器" }));
    const picker = screen.getByLabelText("要移除的 Kikoeru 连接");
    expect(picker).toHaveValue(other);
    const confirm = screen.getByRole("button", { name: "确认移除" });
    fireEvent.click(confirm);
    expect(await screen.findByRole("alert")).toHaveTextContent("移除失败，请重试");
    expect(picker).toHaveValue(other);
    fireEvent.click(confirm);
    expect(confirm).toBeDisabled();
    expect(picker).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    fireEvent.click(confirm);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenLastCalledWith(other);
    await act(async () => finish());
    expect(screen.getByLabelText("已保存的Kikoeru 服务器")).toHaveValue(current);
    expect(screen.queryByText("编辑未连上的配置")).toBeNull();
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("没有当前连接也能管理已保存的地址，目标失效后不会误删其他连接", async () => {
    const account = { serverUrl: "https://offline.example", username: "reader", hasSavedPassword: true };
    const other = { ...account, serverUrl: "https://other.example" };
    const props = { focusServer: "kikoeru" as const, onConnectKikoeru: vi.fn(), onRemoveKikoeru: vi.fn().mockResolvedValue(undefined) };
    const { rerender } = render(<SettingsView {...props} kikoeruAccounts={[account, other]} isConnectingKikoeru />);
    const open = () => screen.getByRole("button", { name: "移除Kikoeru 服务器" });
    expect(open()).toBeDisabled();
    rerender(<SettingsView {...props} kikoeruAccounts={[account, other]} />);
    fireEvent.click(open());
    expect(screen.getByLabelText("要移除的 Kikoeru 连接")).toHaveValue(account.serverUrl);
    rerender(<SettingsView {...props} kikoeruAccounts={[other]} />);
    expect(screen.queryByRole("button", { name: "确认移除" })).toBeNull();
    expect(props.onRemoveKikoeru).not.toHaveBeenCalled();
    fireEvent.click(open());
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    await screen.findByText("已应用修改");
    expect(props.onRemoveKikoeru).toHaveBeenCalledWith(other.serverUrl);
    expect(props.onConnectKikoeru).not.toHaveBeenCalled();
  });

  it("桌面端隐藏 Kikoeru 时说明在线库中的入口已隐藏，仍可重新开启", () => {
    const change = vi.fn();
    render(<SettingsView showKikoeru={false} onKikoeruVisibilityChange={change}
      onConnectKikoeru={vi.fn()} kikoeruServerUrl="https://nas.example" />);
    expect(screen.getByText("在线库中的 Kikoeru 入口已隐藏，连接设置已保留")).toBeVisible();
    const toggle = screen.getByRole("switch", { name: "显示 Kikoeru 入口" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(change).toHaveBeenCalledWith(true);
  });

  it("移动端隐藏入口时可以直接移除最后一条访客连接，无需重新开启或连接", async () => {
    window.dlsitePlayer.isMobile = true;
    const current = "http://localhost:8080";
    const props = { mobileSection: "kikoeru" as const, showKikoeru: false, onKikoeruVisibilityChange: vi.fn(),
      onConnectKikoeru: vi.fn(), onRemoveKikoeru: vi.fn().mockResolvedValue(undefined) };
    const { rerender } = render(<SettingsView {...props} kikoeruServerUrl={current} />);
    fireEvent.click(screen.getByRole("button", { name: "移除Kikoeru 服务器" }));
    expect(screen.getByText(current)).toBeVisible();
    expect(screen.getByRole("switch", { name: "显示 Kikoeru 入口" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    expect(props.onRemoveKikoeru).toHaveBeenCalledWith(current);
    await screen.findByText("已应用修改");
    rerender(<SettingsView {...props} />);
    expect(screen.queryByRole("button", { name: /移除/ })).toBeNull();
    expect(props.onConnectKikoeru).not.toHaveBeenCalled();
    expect(props.onKikoeruVisibilityChange).not.toHaveBeenCalled();
  });

  it("已保存的 HTTP 域名可直接移除，确认时不提示先编辑地址", async () => {
    const current = "http://offline.local:8080";
    const connect = vi.fn();
    const remove = vi.fn().mockResolvedValue(undefined);
    render(<SettingsView kikoeruServerUrl={current} onConnectKikoeru={connect} onRemoveKikoeru={remove} />);
    expect(screen.getByText(/请编辑已保存的连接/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "移除Kikoeru 服务器" }));
    expect(screen.queryByText(/请编辑已保存的连接/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    await screen.findByText("已应用修改");
    expect(remove).toHaveBeenCalledWith(current);
    expect(connect).not.toHaveBeenCalled();
  });

  it("submits Kikoeru credentials once and clears the password after success without storing it in the renderer", async () => {
    const onConnectKikoeru = vi.fn().mockResolvedValue(undefined);
    render(<SettingsView kikoeruServerUrl="https://kikoeru.example.test" onConnectKikoeru={onConnectKikoeru} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑Kikoeru 服务器" }));
    fireEvent.change(screen.getByLabelText("Kikoeru 用户名"), { target: { value: " listener " } });
    fireEvent.change(screen.getByLabelText("Kikoeru 密码"), { target: { value: "test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    expect(onConnectKikoeru).toHaveBeenCalledWith("https://kikoeru.example.test", {
      username: "listener", password: "test-password",
    });
    await waitFor(() => expect(screen.queryByLabelText("Kikoeru 密码")).toBeNull());
    expect(Object.values(localStorage).join(" ")).not.toContain("test-password");
  });

  it("accepts the ASMR.ONE website address with optional credentials", async () => {
    const onConnectKikoeru = vi.fn().mockResolvedValue(undefined);
    render(<SettingsView onConnectKikoeru={onConnectKikoeru} />);
    fireEvent.click(screen.getByRole("button", { name: "账号与节点" }));

    const serverAddress = screen.getByLabelText("ASMR.ONE 服务器地址");
    expect(serverAddress).toHaveAccessibleDescription(/ASMR.ONE 可直接填写 https:\/\/asmr.one/);
    expect(serverAddress).toHaveValue("https://asmr.one");
    fireEvent.click(screen.getByRole("button", { name: "连接 ASMR.ONE" }));

    expect(onConnectKikoeru).toHaveBeenCalledWith("https://asmr.one", undefined);
    await waitFor(() => expect(screen.getByRole("button", { name: "连接 ASMR.ONE" })).toBeEnabled());
  });

  it("restores the account for each server while keeping saved passwords out of the form", async () => {
    const onConnectKikoeru = vi.fn().mockResolvedValue(undefined);
    render(<SettingsView kikoeruServerUrl="https://nas.example/" asmrServerUrl="https://api.asmr-200.com"
      onConnectKikoeru={onConnectKikoeru}
      kikoeruAccounts={[
        { serverUrl: "https://nas.example", username: "nas-listener", hasSavedPassword: true },
        { serverUrl: "https://api.asmr-200.com", username: "online-listener", hasSavedPassword: true },
      ]} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑Kikoeru 服务器" }));
    fireEvent.click(screen.getByRole("button", { name: "账号与节点" }));
    expect(screen.getByLabelText("Kikoeru 用户名")).toHaveValue("nas-listener");
    expect(screen.getByLabelText("Kikoeru 密码")).toHaveValue("");
    expect(screen.getByLabelText("Kikoeru 密码")).toHaveAttribute("placeholder", "密码已安全保存，无需重复输入");
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    expect(onConnectKikoeru).toHaveBeenCalledWith("https://nas.example", undefined);
    fireEvent.click(await screen.findByRole("button", { name: "编辑Kikoeru 服务器" }));
    fireEvent.change(screen.getByLabelText("Kikoeru 密码"), { target: { value: "unsaved-password" } });
    expect(screen.getByLabelText("ASMR.ONE 用户名")).toHaveValue("online-listener");
    expect(screen.getByLabelText("ASMR.ONE 密码")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "登录并连接 ASMR.ONE" }));
    expect(onConnectKikoeru).toHaveBeenLastCalledWith("https://api.asmr-200.com", undefined);
    await waitFor(() => expect(screen.getByRole("button", { name: "登录并连接 ASMR.ONE" })).toBeEnabled());
    expect(screen.getByLabelText("Kikoeru 密码")).toHaveValue("unsaved-password");
    expect(Object.values(localStorage).join(" ")).not.toContain("unsaved-password");
  });

  it("focuses the requested server section and keeps addresses in their respective forms", () => {
    const onConnectKikoeru = vi.fn();
    const { rerender } = render(<SettingsView onConnectKikoeru={onConnectKikoeru} focusServer="asmr" />);
    expect(screen.getByLabelText("ASMR.ONE 用户名")).toHaveFocus();
    const asmrForm = screen.getByRole("form", { name: "ASMR.ONE" });
    fireEvent.change(within(asmrForm).getByLabelText("ASMR.ONE 服务器地址"), { target: { value: "https://nas.example" } });
    fireEvent.click(within(asmrForm).getByRole("button", { name: "连接 ASMR.ONE" }));
    expect(within(asmrForm).getByRole("alert")).toHaveTextContent("请输入有效的 ASMR.ONE 网站或节点地址");

    rerender(<SettingsView onConnectKikoeru={onConnectKikoeru} focusServer="kikoeru" />);
    expect(screen.getByLabelText("服务器地址")).toHaveFocus();
    const kikoeruForm = screen.getByRole("form", { name: "Kikoeru 服务器" });
    fireEvent.change(within(kikoeruForm).getByLabelText("服务器地址"), { target: { value: "https://asmr.one" } });
    fireEvent.click(within(kikoeruForm).getByRole("button", { name: "保存并连接" }));
    expect(within(kikoeruForm).getByRole("alert")).toHaveTextContent("请输入有效的 Kikoeru 服务器地址");
    expect(onConnectKikoeru).not.toHaveBeenCalled();
  });

  it.each([
    ["nas.example.test:8443/k", "https://nas.example.test:8443/k"],
    ["192.168.1.40:8888", "http://192.168.1.40:8888"],
    ["[fd00::20]:41695/k", "http://[fd00::20]:41695/k"],
  ])("previews and completes %s without changing the credential target", async (input, expected) => {
    const onConnectKikoeru = vi.fn();
    render(<SettingsView onConnectKikoeru={onConnectKikoeru} focusServer="kikoeru" />);
    const field = screen.getByLabelText("服务器地址");
    fireEvent.change(field, { target: { value: input } });
    expect(field).toHaveValue(input);
    expect(screen.getByText("将连接 " + expected)).toBeVisible();
    fireEvent.change(screen.getByLabelText("Kikoeru 用户名"), { target: { value: "reader" } });
    fireEvent.change(screen.getByLabelText("Kikoeru 密码"), { target: { value: "fresh" } });
    fireEvent.blur(field);
    expect(field).toHaveValue(expected);
    expect(onConnectKikoeru).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    await waitFor(() => expect(onConnectKikoeru).toHaveBeenCalledWith(expected, { username: "reader", password: "fresh" }));
  });

  it("keeps a custom Kikoeru host port editable after completing the scheme", async () => {
    const onConnectKikoeru = vi.fn();
    render(<SettingsView onConnectKikoeru={onConnectKikoeru} focusServer="kikoeru" />);
    const field = screen.getByLabelText("服务器地址");
    fireEvent.change(field, { target: { value: "192.168.1.20" } });
    fireEvent.blur(field);
    expect(field).toHaveValue("http://192.168.1.20");
    fireEvent.change(field, { target: { value: "192.168.1.20:41695" } });
    fireEvent.blur(field);
    expect(field).toHaveValue("http://192.168.1.20:41695");
    fireEvent.change(field, { target: { value: "http://192.168.1.20:12345" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    await waitFor(() => expect(onConnectKikoeru).toHaveBeenCalledWith("http://192.168.1.20:12345", undefined));
  });

  it("completes an ASMR address even when the form is submitted before blur", async () => {
    const onConnectKikoeru = vi.fn();
    render(<SettingsView onConnectKikoeru={onConnectKikoeru} focusServer="asmr" />);
    fireEvent.change(screen.getByLabelText("ASMR.ONE 服务器地址"), { target: { value: "asmr.one" } });
    fireEvent.click(screen.getByRole("button", { name: "连接 ASMR.ONE" }));
    await waitFor(() => expect(onConnectKikoeru).toHaveBeenCalledWith("https://asmr.one", undefined));
  });

  it("does not let the legacy host:port parser turn an incomplete address into a different IP", () => {
    const onConnectKikoeru = vi.fn();
    render(<SettingsView focusServer="kikoeru" onConnectKikoeru={onConnectKikoeru} />);
    const field = screen.getByLabelText("服务器地址");
    fireEvent.change(field, { target: { value: "10.1:8888" } });
    fireEvent.blur(field);
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    expect(onConnectKikoeru).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("服务器地址");
  });

  it.each([true, false])("lets old HTTP entries move to HTTPS with fresh credentials (current %s)", async current => {
    const onConnectKikoeru = vi.fn();
    const serverUrl = "http://library.example.test:8888";
    render(<SettingsView kikoeruServerUrl={current ? serverUrl : "https://other.example.test"} onConnectKikoeru={onConnectKikoeru}
      kikoeruAccounts={[{ serverUrl, username: "reader", hasSavedPassword: true }]} />);
    if (current) fireEvent.click(screen.getByRole("button", { name: "编辑Kikoeru 服务器" }));
    else fireEvent.change(screen.getByLabelText("已保存的Kikoeru 服务器"), { target: { value: serverUrl } });
    expect(screen.getByLabelText("服务器地址")).toHaveValue(serverUrl);
    expect(screen.getByRole("alert")).toHaveTextContent("HTTPS");
    fireEvent.change(screen.getByLabelText("Kikoeru 密码"), { target: { value: "fixture" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    expect(screen.getByRole("alert")).toHaveTextContent("HTTPS");
    expect(onConnectKikoeru).not.toHaveBeenCalled();
    const next = "https://library.example.test/kikoeru";
    fireEvent.change(screen.getByLabelText("服务器地址"), { target: { value: current ? next : "library.example.test/kikoeru" } });
    expect(screen.getByLabelText("Kikoeru 密码")).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(screen.getByLabelText("Kikoeru 用户名"), { target: { value: "reader" } });
    fireEvent.change(screen.getByLabelText("Kikoeru 密码"), { target: { value: "new-password" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    await waitFor(() => expect(onConnectKikoeru).toHaveBeenCalledTimes(1));
    expect(onConnectKikoeru).toHaveBeenCalledWith(next, { username: "reader", password: "new-password" });
  });

  it("requires a password when changing the saved username and preserves inputs after a failed login", async () => {
    const onConnectKikoeru = vi.fn().mockRejectedValue(new Error("login failed"));
    render(<SettingsView kikoeruServerUrl="https://nas.example" onConnectKikoeru={onConnectKikoeru}
      kikoeruAccounts={[{ serverUrl: "https://nas.example", username: "saved-user", hasSavedPassword: true }]} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑Kikoeru 服务器" }));
    fireEvent.change(screen.getByLabelText("Kikoeru 用户名"), { target: { value: "new-user" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    expect(onConnectKikoeru).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("请输入完整的用户名和密码");
    fireEvent.change(screen.getByLabelText("Kikoeru 密码"), { target: { value: "new-password" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("连接失败"));
    expect(screen.getByLabelText("Kikoeru 用户名")).toHaveValue("new-user");
    expect(screen.getByLabelText("Kikoeru 密码")).toHaveValue("new-password");
  });

  it("explains the one-time password step for an existing token-only account", () => {
    render(<SettingsView kikoeruServerUrl="https://nas.example" onConnectKikoeru={vi.fn()}
      kikoeruAccounts={[{ serverUrl: "https://nas.example", username: "legacy-user", hasSavedPassword: false }]} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑Kikoeru 服务器" }));
    expect(screen.getByLabelText("Kikoeru 用户名")).toHaveValue("legacy-user");
    expect(screen.getByRole("status")).toHaveTextContent("再输入一次密码并连接");
    expect(screen.getByLabelText("Kikoeru 密码")).toHaveAttribute("placeholder", "输入密码");
  });

  it("previews node latency, marks the fastest node, and measures again on request", () => {
    const onMeasureAsmr = vi.fn();
    render(<SettingsView onConnectKikoeru={vi.fn()} onMeasureAsmr={onMeasureAsmr}
      asmrLatencies={[
        { serverUrl: asmrServers[0].serverUrl, latencyMs: 240, status: "online", checkedAt: "2026-11-05T00:00:00Z" },
        { serverUrl: asmrServers[1].serverUrl, latencyMs: 85, status: "online", checkedAt: "2026-11-05T00:00:00Z" },
        { serverUrl: asmrServers[2].serverUrl, latencyMs: null, status: "offline", checkedAt: "2026-11-05T00:00:00Z" },
      ]} />);
    fireEvent.click(screen.getByRole("button", { name: "账号与节点" }));
    expect(onMeasureAsmr).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("option", { name: `${asmrServers[0].name} · 240 ms` })).toHaveValue(asmrServers[0].serverUrl);
    expect(screen.getByRole("option", { name: `${asmrServers[2].name} · 不可达` })).toBeTruthy();
    expect(screen.getByRole("option", { name: `${asmrServers[3].name} · 未检测` })).toBeTruthy();
    expect(screen.getByText("最低").closest("li")).toHaveTextContent("85 ms");
    fireEvent.click(screen.getByRole("button", { name: "重新测速" }));
    expect(onMeasureAsmr).toHaveBeenCalledTimes(2);
  });

  it("connects a selected node directly and keeps the saved address on failure", async () => {
    const onSelectAsmrServer = vi.fn().mockRejectedValue(new Error("offline"));
    const original = asmrServers[0].serverUrl;
    const target = asmrServers[1].serverUrl;
    render(<SettingsView asmrServerUrl={original} onConnectKikoeru={vi.fn()}
      onSelectAsmrServer={onSelectAsmrServer} />);
    fireEvent.click(screen.getByRole("button", { name: "账号与节点" }));
    fireEvent.change(screen.getByRole("combobox", { name: "ASMR.ONE 节点" }), { target: { value: target } });
    expect(onSelectAsmrServer).toHaveBeenCalledWith(target);
    expect(screen.getByRole("combobox", { name: "ASMR.ONE 节点" })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("节点切换失败"));
    expect(screen.getByText(`当前已保存：${original}`)).toBeTruthy();
    expect(screen.getByLabelText("ASMR.ONE 服务器地址")).toHaveValue(target);
    fireEvent.change(screen.getByLabelText("ASMR.ONE 节点"), { target: { value: original } });
    expect(screen.getByLabelText("ASMR.ONE 服务器地址")).toHaveValue(original);
    expect(screen.queryByText(/节点切换失败/)).toBeNull();
    expect(onSelectAsmrServer).toHaveBeenCalledTimes(1);
  });

  it("keeps showing the active ASMR account when changing the address to a mirror", async () => {
    const onConnectKikoeru = vi.fn().mockResolvedValue(undefined);
    const current = asmrServers[0].serverUrl;
    const mirror = asmrServers[1].serverUrl;
    render(<SettingsView asmrServerUrl={current} onConnectKikoeru={onConnectKikoeru}
      kikoeruAccounts={[
        { serverUrl: current, username: "active-listener", hasSavedPassword: true },
        { serverUrl: mirror, username: "previous-listener", hasSavedPassword: true },
      ]} />);
    fireEvent.click(screen.getByRole("button", { name: "账号与节点" }));
    fireEvent.change(screen.getByLabelText("ASMR.ONE 服务器地址"), { target: { value: mirror } });
    expect(screen.getByLabelText("ASMR.ONE 用户名")).toHaveValue("active-listener");
    fireEvent.click(screen.getByRole("button", { name: "登录并连接 ASMR.ONE" }));
    expect(onConnectKikoeru).toHaveBeenCalledWith(mirror, undefined);
    await waitFor(() => expect(screen.getByRole("button", { name: "登录并连接 ASMR.ONE" })).toBeEnabled());
  });

  it("preserves unsaved ASMR credentials for an explicit save after choosing another node", async () => {
    const onSelectAsmrServer = vi.fn();
    const onConnectKikoeru = vi.fn().mockResolvedValue(undefined);
    const onAsmrAutoSelectChange = vi.fn().mockResolvedValue(undefined);
    render(<SettingsView asmrServerUrl={asmrServers[0].serverUrl} onConnectKikoeru={onConnectKikoeru}
      onSelectAsmrServer={onSelectAsmrServer} asmrAutoSelect onAsmrAutoSelectChange={onAsmrAutoSelectChange} />);
    fireEvent.click(screen.getByRole("button", { name: "账号与节点" }));
    fireEvent.change(screen.getByLabelText("ASMR.ONE 用户名"), { target: { value: "asmr-listener" } });
    fireEvent.change(screen.getByLabelText("ASMR.ONE 密码"), { target: { value: "unsaved-password" } });
    fireEvent.change(screen.getByRole("combobox", { name: "ASMR.ONE 节点" }), { target: { value: asmrServers[1].serverUrl } });
    await waitFor(() => expect(screen.getByLabelText("ASMR.ONE 服务器地址")).toHaveValue(asmrServers[1].serverUrl));
    expect(onSelectAsmrServer).not.toHaveBeenCalled();
    expect(onAsmrAutoSelectChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText("ASMR.ONE 用户名")).toHaveValue("asmr-listener");
    expect(screen.getByLabelText("ASMR.ONE 密码")).toHaveValue("unsaved-password");
    expect(screen.getByRole("status")).toHaveTextContent("已保留输入的账号信息");
    fireEvent.click(screen.getByRole("button", { name: "登录并连接 ASMR.ONE" }));
    expect(onSelectAsmrServer).toHaveBeenCalledWith(asmrServers[1].serverUrl, { username: "asmr-listener", password: "unsaved-password" });
    expect(onConnectKikoeru).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByLabelText("ASMR.ONE 密码")).toHaveValue(""));
  });

  it("预选节点后取消、校验失败或选回原节点都不改变自动选择", async () => {
    const onConnect = vi.fn().mockResolvedValue(undefined);
    const onSelect = vi.fn();
    const onChange = vi.fn();
    const [current, other] = asmrServers;
    render(<SettingsView asmrServerUrl={current.serverUrl} onConnectKikoeru={onConnect}
      asmrAutoSelect onAsmrAutoSelectChange={onChange} onSelectAsmrServer={onSelect} />);
    const open = () => fireEvent.click(screen.getByRole("button", { name: "账号与节点" }));
    const select = (value: string) => fireEvent.change(screen.getByLabelText("ASMR.ONE 节点"), {target: {value}});
    const enterName = () => fireEvent.change(screen.getByLabelText("ASMR.ONE 用户名"), {target:{value:"listener"}});
    const login = () => fireEvent.click(screen.getByRole("button", { name: "登录并连接 ASMR.ONE" }));
    open();
    enterName();
    select(other.serverUrl);
    login();
    expect(await screen.findByText(/请输入完整的用户名和密码/)).toBeVisible();
    expect(onChange).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name:"取消"}));
    open();
    expect(screen.getByLabelText("ASMR.ONE 节点")).toHaveValue(current.serverUrl);
    enterName();
    fireEvent.change(screen.getByLabelText("ASMR.ONE 密码"), {target:{value:"test-password"}});
    select(other.serverUrl);
    select(current.serverUrl);
    login();
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith(current.serverUrl, {username:"listener",password:"test-password"}));
    expect(onSelect).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("lets the ASMR node picker operate independently of unsaved NAS credentials", async () => {
    const onSelectAsmrServer = vi.fn().mockResolvedValue(undefined);
    render(<SettingsView kikoeruServerUrl="https://my-nas.example" onConnectKikoeru={vi.fn()}
      onSelectAsmrServer={onSelectAsmrServer} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑Kikoeru 服务器" }));
    fireEvent.click(screen.getByRole("button", { name: "账号与节点" }));
    fireEvent.change(screen.getByLabelText("Kikoeru 用户名"), { target: { value: "nas-listener" } });
    fireEvent.change(screen.getByLabelText("Kikoeru 密码"), { target: { value: "nas-password" } });
    fireEvent.change(screen.getByRole("combobox", { name: "ASMR.ONE 节点" }), { target: { value: asmrServers[0].serverUrl } });
    expect(onSelectAsmrServer).toHaveBeenCalledWith(asmrServers[0].serverUrl);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "ASMR.ONE 节点" })).toBeEnabled());
    expect(screen.getByLabelText("服务器地址")).toHaveValue("https://my-nas.example");
    expect(screen.getByLabelText("Kikoeru 用户名")).toHaveValue("nas-listener");
    expect(screen.getByLabelText("Kikoeru 密码")).toHaveValue("nas-password");
    expect(screen.getByLabelText("ASMR.ONE 用户名")).toHaveValue("");
    expect(screen.getByLabelText("ASMR.ONE 密码")).toHaveValue("");
  });

  it("shows measurement state and keeps automatic selection off when saving fails", async () => {
    const onAsmrAutoSelectChange = vi.fn().mockRejectedValue(new Error("storage unavailable"));
    render(<SettingsView onConnectKikoeru={vi.fn()} isMeasuringAsmr onMeasureAsmr={vi.fn()}
      onAsmrAutoSelectChange={onAsmrAutoSelectChange} />);
    fireEvent.click(screen.getByRole("button", { name: "账号与节点" }));
    expect(screen.getByRole("list", { name: "ASMR.ONE 节点延迟" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "正在测速…" })).toBeDisabled();
    const autoSelect = screen.getByRole("checkbox", { name: "自动选择延迟最低的 ASMR.ONE 节点" });
    expect(autoSelect).not.toBeChecked();
    fireEvent.click(autoSelect);
    expect(onAsmrAutoSelectChange).toHaveBeenCalledWith(true);
    expect(autoSelect).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("自动选择偏好保存失败"));
    expect(autoSelect).not.toBeChecked();
    expect(autoSelect).toBeEnabled();
  });

  it("shows the default playback controls and their keyboard hints", () => {
    render(<SettingsView />);

    expect(screen.getByText("播放控制")).toBeTruthy();
    const backwardSeconds = screen.getByRole("spinbutton", { name: "后退秒数" });
    const forwardSeconds = screen.getByRole("spinbutton", { name: "前进秒数" });
    expect(backwardSeconds).toHaveValue(15);
    expect(forwardSeconds).toHaveValue(15);
    expect(backwardSeconds).toHaveAttribute("min", "1");
    expect(backwardSeconds).toHaveAttribute("max", "300");
    expect(forwardSeconds).toHaveAttribute("step", "1");
    expect(backwardSeconds).toHaveAccessibleDescription(/范围 1–300 秒/);
    expect(forwardSeconds).toHaveAccessibleDescription(/按 ← 后退、按 → 前进，按 Esc 返回/);
    expect(screen.queryByText("资料库来源")).toBeNull();
  });

  it("直接展示设置项，不显示分区跳转和旧版资料库入口", () => {
    render(<SettingsView onConnectKikoeru={vi.fn()} onToggleVoiceComic={vi.fn()} />);
    const settings = within(screen.getByRole("region", { name: "设置" }));
    expect(settings.queryByRole("navigation")).toBeNull();
    expect(settings.queryByRole("heading", { name: "旧版资料库" })).toBeNull();
    expect(settings.queryByRole("button", { name: "选择资料库" })).toBeNull();
    expect(settings.getByRole("form", { name: "Kikoeru 服务器" })).toBeVisible();
    expect(settings.getByRole("switch", { name: "启用音声漫画" })).toBeEnabled();
    expect(settings.getByRole("combobox", { name: "每页作品数" })).toBeVisible();
  });

  it("keeps the saved server and allows retrying a new endpoint and token", async () => {
    const onSetup = vi.fn().mockRejectedValueOnce(new Error("连接失败")).mockResolvedValueOnce(undefined);
    render(<SettingsView voiceComicEnabled voiceComicConnection={{ configured: true, needsSetup: false, serviceUrl: "https://comics.example.test/old" }}
      onSetupVoiceComic={onSetup} />);
    const form = within(screen.getByRole("form", { name: "远程音声漫画连接" }));
    fireEvent.click(form.getByRole("button", { name: "编辑远程音声漫画连接" }));
    const address = form.getByRole("textbox", { name: "远程音声漫画服务地址" });
    const token = form.getByLabelText("远程音声漫画访问密钥");
    const save = form.getByRole("button", { name: "保存并连接远程音声漫画" });
    expect(address).toHaveValue("https://comics.example.test/old");
    expect(token).toHaveValue("");
    fireEvent.change(address, { target: { value: "https://media.example.test/comics" } });
    fireEvent.change(form.getByLabelText("远程音声漫画访问密钥"), { target: { value: "fixture-token" } });
    fireEvent.click(save);
    expect(await form.findByRole("alert")).toHaveTextContent("连接失败");
    expect(address).toHaveValue("https://media.example.test/comics");
    expect(form.getByLabelText("远程音声漫画访问密钥")).toHaveValue("fixture-token");
    fireEvent.click(save);
    expect(onSetup).toHaveBeenLastCalledWith({ serviceUrl: "https://media.example.test/comics", token: "fixture-token" });
    expect(await form.findByRole("status")).toHaveTextContent("连接设置已保存。");
    expect(form.queryByLabelText("远程音声漫画访问密钥")).toBeNull();
  });

  it("persists the selected library page size immediately", () => {
    render(<SettingsView />);

    const pageSize = screen.getByRole("combobox", { name: "每页作品数" });
    expect(pageSize).toHaveAccessibleDescription(/本地文件夹、最近播放和自建列表/);
    fireEvent.change(pageSize, {
      target: { value: "40" },
    });

    expect(localStorage.getItem("library.pageSize")).toBe("40");
    fireEvent.click(screen.getByText("已应用修改"));
    expect(screen.queryByText("已应用修改")).toBeNull();
  });

  it("保存成功后显示一条提示，连续修改重新计时，无效或未变化的输入不提示", () => {
    vi.useFakeTimers();
    render(<SettingsView />);
    const input = screen.getByLabelText("后退秒数");
    const notice = () => screen.queryByText("已应用修改");
    expect(notice()).toBeNull();
    fireEvent.change(input, { target: { value: "10" } });
    act(() => vi.advanceTimersByTime(449));
    expect(notice()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("status")).toHaveTextContent("已应用修改");
    act(() => vi.advanceTimersByTime(1500));
    fireEvent.change(screen.getByLabelText("每页作品数"), { target: { value: "40" } });
    act(() => vi.advanceTimersByTime(600));
    expect(notice()).toBeVisible();
    act(() => vi.advanceTimersByTime(1500));
    expect(notice()).toBeNull();
    fireEvent.change(input, { target: { value: "0" } });
    fireEvent.blur(input);
    expect(notice()).toBeNull();
    fireEvent.change(input, { target: { value: "10" } });
    fireEvent.blur(input);
    expect(notice()).toBeNull();
  });

  it("persists independent seek intervals and applies them immediately", () => {
    const onPlaybackSeekIntervalsChange = vi.fn();
    render(
      <SettingsView
        onPlaybackSeekIntervalsChange={onPlaybackSeekIntervalsChange}
        playbackSeekIntervals={{ backwardSeconds: 8, forwardSeconds: 17 }}
      />,
    );

    fireEvent.change(screen.getByRole("spinbutton", { name: "后退秒数" }), {
      target: { value: "9" },
    });
    fireEvent.change(screen.getByRole("spinbutton", { name: "前进秒数" }), {
      target: { value: "21" },
    });
    fireEvent.blur(screen.getByLabelText("后退秒数"));
    fireEvent.keyDown(screen.getByLabelText("前进秒数"), { key: "Enter", keyCode: 229 });
    expect(onPlaybackSeekIntervalsChange).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByLabelText("前进秒数"), { key: "Enter" });

    expect(localStorage.getItem("playback.seekBackwardSeconds")).toBe("9");
    expect(localStorage.getItem("playback.seekForwardSeconds")).toBe("21");
    expect(onPlaybackSeekIntervalsChange).toHaveBeenCalledWith({
      backwardSeconds: 9,
      forwardSeconds: 21,
    });
  });

  it("连续编辑只保存最终值，失焦和离页不重复提交", () => {
    vi.useFakeTimers();
    const change = vi.fn();
    const { unmount } = render(<SettingsView onPlaybackSeekIntervalsChange={change} />);
    const backward = screen.getByLabelText("后退秒数");
    fireEvent.change(backward, { target: { value: "1" } });
    act(() => vi.advanceTimersByTime(300));
    fireEvent.change(backward, { target: { value: "12" } });
    expect(change).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(500));
    expect(change).toHaveBeenCalledWith({ backwardSeconds: 12, forwardSeconds: 15 });
    fireEvent.blur(backward);
    fireEvent.change(screen.getByLabelText("前进秒数"), { target: { value: "16" } });
    unmount();
    act(() => vi.runOnlyPendingTimers());
    expect(change).toHaveBeenCalledTimes(2);
    expect(change).toHaveBeenLastCalledWith({ backwardSeconds: 12, forwardSeconds: 16 });
    render(<SettingsView />);
    expect(screen.getByLabelText("后退秒数")).toHaveValue(12);
    expect(screen.getByLabelText("前进秒数")).toHaveValue(16);
  });

  it.each(["", "0", "301", "1.5"])("无效后退秒数 %s 不覆盖原值，前进秒数仍在离页时保存", value => {
    localStorage.setItem("playback.seekBackwardSeconds", "8");
    const change = vi.fn();
    render(<SettingsView onPlaybackSeekIntervalsChange={change} />);
    const backward = screen.getByLabelText("后退秒数");
    fireEvent.change(backward, { target: { value: "2" } });
    fireEvent.change(backward, { target: { value } });
    fireEvent.blur(backward);
    expect(backward).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("前进和后退秒数必须是 1–300 的整数。");
    fireEvent.change(screen.getByLabelText("前进秒数"), { target: { value: "17" } });
    fireEvent(window, new Event("pagehide"));
    expect(localStorage.getItem("playback.seekBackwardSeconds")).toBe("8");
    expect(localStorage.getItem("playback.seekForwardSeconds")).toBe("17");
    expect(change).toHaveBeenCalledTimes(1);
    expect(change).toHaveBeenCalledWith({ backwardSeconds: 8, forwardSeconds: 17 });
  });

  it("本地存储写入失败时保留原偏好，并在相应字段提示", () => {
    const change = vi.fn();
    render(<SettingsView onPlaybackSeekIntervalsChange={change} />);
    const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    const pageSize = screen.getByLabelText("每页作品数");
    fireEvent.change(pageSize, { target: { value: "40" } });
    expect(pageSize).toHaveValue("20");
    expect(screen.getByText("每页作品数保存失败，请重试。")).toBeVisible();
    const forward = screen.getByLabelText("前进秒数");
    fireEvent.change(forward, { target: { value: "32" } });
    fireEvent.blur(forward);
    expect(screen.getByText("前进秒数保存失败，请重新输入。")).toBeVisible();
    expect(screen.queryByText("已应用修改")).toBeNull();
    expect(change).not.toHaveBeenCalled();
    storage.mockRestore();
    fireEvent.change(forward, { target: { value: "30" } });
    fireEvent.blur(forward);
    expect(change).toHaveBeenCalledWith({ backwardSeconds: 15, forwardSeconds: 30 });
    expect(screen.queryByText(/前进秒数保存失败/)).toBeNull();
  });

  it("编辑服务器与账号不会触发连接或保存凭据", () => {
    const connect = vi.fn();
    render(<SettingsView onConnectKikoeru={connect} />);
    fireEvent.click(screen.getByRole("button", { name: "添加Kikoeru 服务器" }));
    fireEvent.click(screen.getByRole("button", { name: "账号与节点" }));
    for (const name of ["服务器地址", "Kikoeru 用户名", "Kikoeru 密码", "ASMR.ONE 用户名", "ASMR.ONE 密码"]) {
      const field = screen.getByLabelText(name);
      fireEvent.change(field, { target: { value: "draft" } });
      fireEvent.blur(field);
    }
    fireEvent.change(screen.getByLabelText("每页作品数"), { target: { value: "40" } });
    expect(connect).not.toHaveBeenCalled();
    expect(Object.values(localStorage)).not.toContain("draft");
  });

  it("在 Windows 上展示托盘开关并从主进程读取当前值", async () => {
    const invoke = vi.fn().mockImplementation((channel: string) => {
      if (channel === "settings:get") return Promise.resolve(true);
      return Promise.resolve({ ok: true });
    });
    window.dlsitePlayer = { invoke, on: vi.fn(() => vi.fn()), platform: "win32" };

    render(<SettingsView />);

    expect(screen.getByText("窗口行为")).toBeTruthy();
    const traySwitch = screen.getByRole("switch", { name: "关闭窗口时隐藏到系统托盘" });
    await waitFor(() => expect(traySwitch).toBeChecked());
    expect(screen.getByText("开启", { exact: true })).toBeVisible();
    expect(invoke).toHaveBeenCalledWith("settings:get", "app.closeToTray");
  });

  it.each([false, true])("点击托盘开关立即写回主进程设置（原值 %s）", async (storedValue) => {
    const invoke = vi.fn().mockImplementation((channel: string) =>
      Promise.resolve(channel === "settings:get" ? storedValue : null));
    window.dlsitePlayer = { invoke, on: vi.fn(() => vi.fn()), platform: "win32" };

    render(<SettingsView />);
    const traySwitch = screen.getByRole("switch", { name: "关闭窗口时隐藏到系统托盘" });
    // The placeholder already says "关闭" while the native value is pending.
    await waitFor(() => expect(traySwitch).toBeEnabled());
    expect(screen.getByText(storedValue ? "开启" : "关闭", { exact: true })).toBeVisible();
    fireEvent.click(screen.getByText("关闭窗口时隐藏到系统托盘"));
    expect(screen.getByText(storedValue ? "关闭" : "开启", { exact: true })).toBeVisible();
    expect((traySwitch as HTMLInputElement).checked).toBe(!storedValue);

    await waitFor(() => expect(invoke).toHaveBeenCalledWith("settings:update", {
      key: "app.closeToTray",
      value: !storedValue,
    }));
    expect(localStorage.getItem("playback.seekBackwardSeconds")).toBeNull();
  });

  it("非 Windows 平台不展示托盘开关", () => {
    window.dlsitePlayer = { invoke: vi.fn().mockResolvedValue(null), on: vi.fn(() => vi.fn()), platform: "darwin" };

    render(<SettingsView />);

    expect(screen.queryByText("窗口行为")).toBeNull();
    expect(screen.queryByRole("switch", { name: "关闭窗口时隐藏到系统托盘" })).toBeNull();
  });

  it("托盘保存失败时还原开关并允许重新点击", async () => {
    const update = vi.fn().mockRejectedValueOnce(new Error("write failed")).mockResolvedValueOnce(null);
    const invoke = vi.fn(async (channel: string) => channel === "settings:update" ? update() : false);
    window.dlsitePlayer = { invoke, on: vi.fn(() => vi.fn()), platform: "win32" };
    render(<SettingsView />);
    const tray = screen.getByRole("switch");
    await waitFor(() => expect(tray).toBeEnabled());
    fireEvent.click(tray);
    expect(await screen.findByText("托盘设置保存失败，请重试。")).toBeVisible();
    expect(screen.queryByText("已应用修改")).toBeNull();
    expect(tray).not.toBeChecked();
    fireEvent.click(tray);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("已应用修改")).toBeVisible();
    expect(tray).toBeChecked();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("连续点击托盘开关，早先的保存失败不覆盖新状态", async () => {
    let reject!: (error: Error) => void;
    const update = vi.fn().mockReturnValueOnce(new Promise((_, fail) => { reject = fail; })).mockResolvedValue(null);
    const invoke = vi.fn(async (channel: string) => channel === "settings:update" ? update() : false);
    window.dlsitePlayer = { invoke, on: vi.fn(), platform: "win32" };
    render(<SettingsView />);
    const tray = screen.getByRole("switch");
    await waitFor(() => expect(tray).toBeEnabled());
    fireEvent.click(tray);
    fireEvent.click(tray);
    await act(async () => reject(new Error("write failed")));
    expect(tray).not.toBeChecked();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(update).toHaveBeenCalledTimes(2);
  });

  function delayedTray() {
    let stored = false;
    const writes: { value: boolean; commit: () => void; fail: () => void }[] = [];
    const invoke = vi.fn(async (channel: string, data?: { value: boolean }) => {
      if (channel === "settings:get") return stored;
      if (channel !== "settings:update") return null;
      const value = data!.value;
      return new Promise<void>((resolve, reject) => writes.push({
        value,
        commit() { stored = value; resolve(); },
        fail() { reject(new Error("tray unavailable")); },
      }));
    });
    let nativeClose!: () => void;
    window.dlsitePlayer = {
      platform: "win32",
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on(channel, listener) {
        if (channel === "window:closeWhileSaving") nativeClose = () => listener(null);
        return vi.fn();
      },
    };
    const view = render(<><WindowsTitleBar desktop={window.dlsitePlayer} /><SettingsView /></>);
    return { writes, invoke, view, stored: () => stored, nativeClose };
  }

  it("托盘串行保存最后一次选择，离开再回来不会读到中间状态", async () => {
    const { writes, view, stored } = delayedTray();
    const tray = screen.getByRole("switch");
    await waitFor(() => expect(tray).toBeEnabled());
    for (let i = 0; i < 4; i++) fireEvent.click(tray);
    expect(writes.map(w => w.value)).toEqual([true]);
    expect(tray).not.toBeChecked();
    expect(tray).toHaveAttribute("aria-busy", "true");
    view.unmount();
    render(<SettingsView />);
    const reopened = screen.getByRole("switch");
    await act(async () => writes[0].commit());
    expect(reopened).toBeDisabled();
    expect(writes.map(w => w.value)).toEqual([true, false]);
    await act(async () => writes[1].commit());
    expect(reopened).toBeEnabled();
    expect(reopened).not.toBeChecked();
    expect(stored()).toBe(false);
  });

  it("托盘最后一次保存失败退回已生效值，并取消等待中的关闭", async () => {
    const { writes, invoke, stored } = delayedTray();
    const tray = screen.getByRole("switch");
    await waitFor(() => expect(tray).toBeEnabled());
    fireEvent.click(tray);
    fireEvent.click(tray);
    fireEvent.click(screen.getByTitle("关闭"));
    await act(async () => writes[0].commit());
    expect(invoke).not.toHaveBeenCalledWith("window:close");
    await act(async () => writes[1].fail());
    expect(invoke).not.toHaveBeenCalledWith("window:close");
    expect(screen.getByRole("alert")).toHaveTextContent("托盘设置保存失败");
    expect(tray).toBeChecked();
    expect(stored()).toBe(true);
  });

  it.each(["unchanged", "changed", "minimize", "escape", "continue"])("点关闭后等待托盘偏好，以新操作为准 %s", async action => {
    const { writes, invoke } = delayedTray();
    const tray = screen.getByRole("switch");
    await waitFor(() => expect(tray).toBeEnabled());
    fireEvent.click(tray);
    fireEvent.click(screen.getByTitle("关闭"));
    expect(invoke).not.toHaveBeenCalledWith("window:close");
    if (action === "changed") fireEvent.click(tray);
    if (action === "minimize") fireEvent.click(screen.getByTitle("最小化"));
    if (action === "escape") fireEvent.keyDown(document, { key: "Escape" });
    if (action === "continue") fireEvent.pointerDown(document.body);
    await act(async () => writes[0].commit());
    if (action === "changed") await act(async () => writes[1].commit());
    expect(invoke.mock.calls.filter(([name]) => name === "window:close")).toHaveLength(action === "unchanged" ? 1 : 0);
  });

  it.each(["success", "failure", "escape", "late"])("系统关闭也等待托盘保存，失败或被取消时不退出 %s", async action => {
    const { writes, invoke, nativeClose } = delayedTray();
    const tray = screen.getByRole("switch");
    await waitFor(() => expect(tray).toBeEnabled());
    fireEvent.click(tray);
    if (action !== "late") nativeClose();
    expect(invoke).not.toHaveBeenCalledWith("window:close");
    if (action === "escape") fireEvent.keyDown(document, { key: "Escape" });
    await act(async () => action === "failure" ? writes[0].fail() : writes[0].commit());
    if (action === "late") nativeClose();
    expect(invoke.mock.calls.filter(([name]) => name === "window:close")).toHaveLength(action === "success" ? 1 : 0);
  });
});
