import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PlaybackDiagnostics } from "../../../src/renderer/components/PlaybackDiagnostics";
import type { PlaybackIncident } from "../../../src/shared/playbackRuntime";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("资源快照只在打开或手动刷新时读取，统计失败不影响普通记录", async () => {
  const resources = vi.fn().mockResolvedValueOnce({
    nativeRoutes: 2, remoteRoutes: 4, remoteRouteBytes: 1536, remoteRouteByteLimit: 131072,
    thumbnailCount: 25, thumbnailBytes: 2097152, thumbnailByteLimit: 8388608,
    activeDownloads: 1, prefetchActive: 0, fullQueues: 1, queueEdits: 13, backgroundTicks: 60,
  }).mockRejectedValueOnce(new Error("private"));
  const list = vi.fn(async () => [{ id: 5, at: Date.now(), kind: "upstream", code: 503, count: 1 }]);
  vi.stubGlobal("dlsitePlayer", { isMobile: true, diagnostics: { resources, list } });
  render(<PlaybackDiagnostics />);
  fireEvent.click(await screen.findByText("资源使用"));
  expect(screen.getByText("2 MiB / 8 MiB")).toBeVisible();
  expect(screen.getByText("完整 1 次 · 局部 13 次")).toBeVisible();
  expect(resources).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => expect(screen.queryByText("资源使用")).toBeNull());
  expect(resources).toHaveBeenCalledTimes(2);
  expect(screen.getByText("HTTP 503")).toBeVisible();
  expect(screen.queryByText("private")).toBeNull();
});

it("手机可看远端失败与重试次数，单独检查本机，二次确认才清空", async () => {
  const rows: PlaybackIncident[] = [{ id: 1, at: Date.now(), kind: "upstream", code: 503, count: 2 }];
  const diagnostics = { list: vi.fn(async () => rows), clear: vi.fn(async () => { rows.length = 0; }) };
  const recoverGateway = vi.fn(async () => ({ restarted: false }));
  vi.stubGlobal("dlsitePlayer", { isMobile: true, diagnostics, recoverGateway });
  render(<PlaybackDiagnostics />);
  expect(await screen.findByText("HTTP 503")).toBeVisible();
  expect(screen.getByText("2 次")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "检查本机服务" }));
  expect(await screen.findByText(/本机媒体服务正常/)).toBeVisible();
  expect(recoverGateway).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "清空记录" }));
  expect(diagnostics.clear).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "确认清空记录" }));
  expect(await screen.findByText("暂无播放诊断记录")).toBeVisible();
  expect(diagnostics.clear).toHaveBeenCalledOnce();
});

it("桌面按需打开，读取失败仍可刷新", async () => {
  const list = vi.fn().mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce([]);
  vi.stubGlobal("dlsitePlayer", { diagnostics: { list } });
  render(<PlaybackDiagnostics />);
  expect(list).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "播放诊断" }));
  expect(await screen.findByText("读取记录失败，请刷新。")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => expect(screen.getByText("暂无播放诊断记录")).toBeVisible());
});
