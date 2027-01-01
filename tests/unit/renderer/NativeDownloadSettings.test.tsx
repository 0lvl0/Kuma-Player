import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { NasDownloadSettings } from "../../../src/renderer/components/NasDownloadSettings";
import type { NasDownloadConfig, NasDownloadNativeConfig } from "../../../src/shared/nasDownload";

const connection = { kikoeru: "http://127.0.0.1:8888", kikoeruRootId: 1 };
const other = { kikoeru: "https://other.example.test", kikoeruRootId: 2 };
const independent = { serviceUrl: "http://127.0.0.1:8092", hasToken: true };
const native: NasDownloadNativeConfig = {
  mode: "native", serviceUrl: connection.kikoeru, hasToken: false, kikoeruRootId: connection.kikoeruRootId,
  rootFolderName: "音声", watcherEnabled: true, independentServiceUrl: independent.serviceUrl, independentHasToken: true,
};
const empty = { serviceUrl: "", hasToken: false };
const status = { sourceOnline: true, libraryWritable: true, freeBytes: 512, kikoeruOnline: true };

function install(current: NasDownloadConfig, overrides: Record<string, () => unknown> = {}) {
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
    if (overrides[channel]) return overrides[channel]();
    if (channel === channels.nasDownloadConfig) return current;
    if (channel === channels.nasDownloadJobs) return [];
    throw new Error(channel);
  });
  window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn(() => vi.fn()), supportsNasDownload: true };
  return invoke;
}
async function click(name: string) {
  const control = await screen.findByRole("button", { name });
  await act(async () => { fireEvent.click(control); });
}
const jobs = () => screen.queryByRole("region", { name: "自建库下载任务" });
afterEach(() => { localStorage.clear(); });

it("没有 Kikoeru 时仍可直接添加独立服务，打开表单不探测原生目录", async () => {
  const invoke = install(empty);
  render(<NasDownloadSettings />);
  await click("添加下载服务");
  expect(screen.getByLabelText("下载服务地址")).toHaveValue("");
  expect(screen.getByLabelText("下载服务 API 令牌")).toHaveValue("");
  expect(screen.queryByRole("button", { name: "恢复原生下载" })).toBeNull();
  expect(invoke.mock.calls).toEqual([[channels.nasDownloadConfig]]);
});

it("已启用且连接对应 Kikoeru 才读取原生任务，切换或关闭后隐藏目标", async () => {
  localStorage.setItem("nasDownload.enabled", "false");
  const invoke = install({ ...native, independentServiceUrl: "", independentHasToken: false });
  const view = render(<NasDownloadSettings />);
  await screen.findByRole("button", { name: "添加下载服务" });
  expect(jobs()).toBeNull();
  view.rerender(<NasDownloadSettings {...other} />);
  expect(jobs()).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadJobs);
  view.rerender(<NasDownloadSettings {...connection} />);
  expect(await screen.findByText(/还没有下载任务/)).toBeVisible();
  expect(jobs()).toHaveTextContent(native.rootFolderName);
  expect(jobs()).toHaveTextContent(native.serviceUrl);
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.queryByRole("combobox", { name: "作品根目录" })).toBeNull();
  expect(screen.queryByLabelText("下载服务 API 令牌")).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadNativeTargets, expect.anything());
  view.rerender(<NasDownloadSettings />);
  expect(jobs()).toBeNull();
  expect(invoke.mock.calls.filter(([name]) => name === channels.nasDownloadJobs)).toHaveLength(1);
});

it("恢复独立服务只发送原地址，失败保留原生目标与任务，再试成功后切回", async () => {
  const configure = vi.fn().mockRejectedValueOnce(new Error("旧服务离线"))
    .mockResolvedValue({ ...independent, status });
  const invoke = install(native, { [channels.nasDownloadConfigure]: configure });
  render(<NasDownloadSettings {...connection} />);
  expect(await screen.findByLabelText("已保存的下载服务")).toHaveValue(independent.serviceUrl);
  await click("切换到独立服务");
  expect(await screen.findByRole("alert")).toHaveTextContent("旧服务离线");
  expect(jobs()).toHaveTextContent(native.rootFolderName);
  await click("切换到独立服务");
  expect(await screen.findByLabelText("下载服务状态")).toHaveTextContent("剩余空间");
  expect(jobs()).not.toHaveTextContent(native.rootFolderName);
  expect(invoke.mock.calls.filter(([name]) => name === channels.nasDownloadConfigure))
    .toEqual(Array(2).fill([channels.nasDownloadConfigure, { serviceUrl: independent.serviceUrl }]));
});

it("恢复原生下载失败保留原连接，成功后暂停独立任务查询，可从已保存地址重新切回", async () => {
  const configure = vi.fn().mockRejectedValueOnce(new Error("暂不可写"))
    .mockResolvedValueOnce({ ...empty, otherServiceUrls: [independent.serviceUrl] })
    .mockResolvedValueOnce({ ...independent, status });
  const invoke = install(independent, { [channels.nasDownloadConfigure]: configure });
  render(<NasDownloadSettings {...connection} />);
  await click("恢复原生下载");
  expect(await screen.findByRole("alert")).toHaveTextContent("恢复原生下载失败：暂不可写");
  expect(screen.getByLabelText("已保存的下载服务")).toHaveValue(independent.serviceUrl);
  expect(jobs()).toBeVisible();
  await click("恢复原生下载");
  expect(await screen.findByRole("status")).toHaveTextContent("已恢复原生下载");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(jobs()).toBeNull();
  expect(invoke.mock.calls.filter(([name]) => name === channels.nasDownloadJobs)).toHaveLength(1);
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadNativeTargets, expect.anything());
  const picker = screen.getByLabelText("已保存的下载服务");
  expect(picker).toHaveValue("");
  fireEvent.change(picker, { target: { value: independent.serviceUrl } });
  await waitFor(() => expect(picker).toHaveValue(independent.serviceUrl));
  expect(screen.getByRole("status")).toHaveTextContent("下载设置已保存");
  expect(invoke.mock.calls.filter(([name]) => name === channels.nasDownloadConfigure)).toEqual([
    [channels.nasDownloadConfigure, { mode: "default" }],
    [channels.nasDownloadConfigure, { mode: "default" }],
    [channels.nasDownloadConfigure, { serviceUrl: independent.serviceUrl }],
  ]);
});
