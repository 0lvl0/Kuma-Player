import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { NasDownloadSettings } from "../../../src/renderer/components/NasDownloadSettings";
import type { NasDownloadConfig, NasDownloadNativeConfig, NasDownloadNativeStatus } from "../../../src/shared/nasDownload";

const connection = { kikoeru: "http://127.0.0.1:8888", kikoeruRootId: 1 };
const other = { kikoeru: "https://other.example.test", kikoeruRootId: 2 };
const independent = { serviceUrl: "http://127.0.0.1:8092", hasToken: true };
const native: NasDownloadNativeConfig = {
  mode: "native", serviceUrl: connection.kikoeru, hasToken: false, kikoeruRootId: connection.kikoeruRootId,
  rootFolderName: "音声", watcherEnabled: true, independentServiceUrl: independent.serviceUrl, independentHasToken: true,
};
const status: NasDownloadNativeStatus = { native: true, watcherEnabled: true, version: "Kikoeru", kikoeruOnline: true, message: null };
const empty = { serviceUrl: "", hasToken: false };
const targets = { serverUrl: connection.kikoeru, watcherEnabled: true, libraries: ["音声"] };

function install(current: NasDownloadConfig, overrides: Record<string, () => unknown> = {}) {
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
    if (overrides[channel]) return overrides[channel]();
    if (channel === channels.nasDownloadConfig) return current;
    if (channel === channels.nasDownloadJobs) return [];
    if (channel === channels.nasDownloadNativeTargets) return targets;
    throw new Error(channel);
  });
  window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn(() => vi.fn()), supportsNasDownload: true };
  return invoke;
}
async function click(name: string, role = "button") {
  const control = await screen.findByRole(role, { name });
  await act(async () => { fireEvent.click(control); });
}
const choose = (name: string) => click(name, "radio");
const nativeForm = () => screen.getByRole("form", { name: "Kikoeru 原生下载设置" });
afterEach(() => { localStorage.clear(); });

it("没有 Kikoeru 时快速设置仍可添加独立服务，查看原生说明不会启用或探测服务器", async () => {
  const invoke = install(empty);
  render(<NasDownloadSettings quickSetup />);
  expect(await screen.findByRole("radio", { name: "独立下载服务" })).toBeChecked();
  expect(screen.getByLabelText("下载服务地址")).toHaveValue("");
  await choose("Kikoeru 原生下载");
  expect(nativeForm()).toHaveTextContent("请先在设置中连接 Kikoeru");
  expect(screen.queryByLabelText("下载服务 API 令牌")).toBeNull();
  expect(screen.queryByRole("button", { name: "读取可用目录" })).toBeNull();
  await choose("独立下载服务");
  expect(screen.getByLabelText("下载服务 API 令牌")).toHaveValue("");
  expect(screen.getByRole("switch")).not.toBeChecked();
  expect(invoke.mock.calls).toEqual([[channels.nasDownloadConfig]]);
});

it("原有服务优先，读取无权限或空目录不影响旧服务，选好目标后才切换", async () => {
  const read = vi.fn().mockRejectedValueOnce(new Error("账号没有权限"))
    .mockResolvedValueOnce({ ...targets, libraries: [] }).mockResolvedValue(targets);
  const invoke = install(independent, {
    [channels.nasDownloadNativeTargets]: read,
    [channels.nasDownloadConfigure]: () => ({ ...native, status }),
  });
  render(<NasDownloadSettings {...connection} />);
  expect(await screen.findByRole("radio", { name: "独立下载服务" })).toBeChecked();
  await choose("Kikoeru 原生下载");
  expect(screen.getByText(/当前仍使用独立下载服务/)).toBeVisible();
  await click("读取可用目录");
  expect(await screen.findByRole("alert")).toHaveTextContent("账号没有权限");
  await click("重新读取目录");
  expect(await screen.findByRole("alert")).toHaveTextContent("没有可用的本地目录");
  expect(screen.queryByRole("button", { name: "保存下载设置" })).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadConfigure, expect.anything());
  await click("重新读取目录");
  expect(await screen.findByRole("combobox", { name: "作品根目录" })).toHaveValue(native.rootFolderName);
  await click("保存下载设置");
  expect(await screen.findByText("当前保存位置")).toBeVisible();
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfigure,
    { mode: "native", kikoeruRootId: 1, rootFolderName: "音声" });
  expect(screen.queryByText(/当前仍使用独立下载服务/)).toBeNull();
  expect(localStorage.getItem("nasDownload.enabled")).toBe("true");
  expect(invoke.mock.calls.filter(([name]) => name === channels.nasDownloadJobs)).toHaveLength(2);
});

it("重开后无需独立令牌即可检测原生目标，监控状态按最新检测结果展示", async () => {
  const invoke = install({ ...native, independentServiceUrl: "", independentHasToken: false }, {
    [channels.nasDownloadStatus]: () => ({ ...status, watcherEnabled: false }),
  });
  render(<NasDownloadSettings {...other} />);
  expect(await screen.findByRole("radio", { name: "Kikoeru 原生下载" })).toBeChecked();
  expect(screen.getByRole("switch")).toBeChecked();
  expect(within(nativeForm()).getByText(native.serviceUrl)).toBeVisible();
  expect(within(nativeForm()).getByText(other.kikoeru)).toBeVisible();
  expect(screen.queryByLabelText("下载服务 API 令牌")).toBeNull();
  await click("检测下载服务");
  expect(await screen.findByLabelText("下载服务状态")).toHaveTextContent("目录监控未开启");
  expect(nativeForm()).toHaveTextContent("未开启目录监控");
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadJobs);
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadConfigure, expect.anything());
  await choose("独立下载服务");
  expect(screen.getByLabelText("下载服务地址")).toHaveValue("");
  expect(screen.getByLabelText("下载服务 API 令牌")).toHaveValue("");
  expect(screen.queryByRole("button", { name: "切换到独立服务" })).toBeNull();
});

it("恢复独立服务只发送原地址，失败保留原生目标与任务，再试成功后切回", async () => {
  const configure = vi.fn().mockRejectedValueOnce(new Error("旧服务离线"))
    .mockResolvedValue({ ...independent, status: { sourceOnline: true, libraryWritable: true, freeBytes: 512, kikoeruOnline: true } });
  const invoke = install(native, { [channels.nasDownloadConfigure]: configure });
  render(<NasDownloadSettings {...connection} />);
  await choose("独立下载服务");
  expect(screen.getByLabelText("已保存的下载服务")).toHaveValue(independent.serviceUrl);
  await click("切换到独立服务");
  expect(await screen.findByRole("alert")).toHaveTextContent("旧服务离线");
  expect(screen.getByRole("region", { name: "自建库下载任务" })).toHaveTextContent(native.rootFolderName);
  await click("切换到独立服务");
  expect(await screen.findByLabelText("下载服务状态")).toHaveTextContent("剩余空间");
  expect(screen.getByRole("region", { name: "自建库下载任务" })).not.toHaveTextContent(native.rootFolderName);
  expect(invoke.mock.calls.filter(([name]) => name === channels.nasDownloadConfigure))
    .toEqual(Array(2).fill([channels.nasDownloadConfigure, { serviceUrl: independent.serviceUrl }]));
});

it("切换浏览库会丢弃延迟返回的目录列表，失败的改动不会覆盖原目标", async () => {
  let finish!: (value: typeof targets) => void;
  const read = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue({ ...targets, libraries: ["另一个目录"], serverUrl: other.kikoeru });
  const invoke = install(native, {
    [channels.nasDownloadNativeTargets]: read,
    [channels.nasDownloadConfigure]: () => { throw new Error("目录已被移除"); },
  });
  const view = render(<NasDownloadSettings {...connection} />);
  await click("更换目录");
  view.rerender(<NasDownloadSettings {...other} />);
  await act(async () => finish(targets));
  expect(screen.queryByRole("combobox")).toBeNull();
  await click("更换目录");
  await waitFor(() => expect(screen.getByRole("combobox")).toHaveValue("另一个目录"));
  await click("保存下载设置");
  expect(await screen.findByRole("alert")).toHaveTextContent("目录已被移除");
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfigure,
    { mode: "native", kikoeruRootId: other.kikoeruRootId, rootFolderName: "另一个目录" });
  expect(within(nativeForm()).getByText(native.serviceUrl)).toBeVisible();
  expect(within(nativeForm()).getByText(native.rootFolderName)).toBeVisible();
});
