import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { AsmrPlaylistButton, AsmrPlaylistEditor } from "../../../src/renderer/components/AsmrPlaylistEditor";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../../src/shared/types";

const root: LibraryRootSummary = { id: 3, type: "kikoeru", path: "https://api.asmr-200.com", name: "ASMR.ONE",
  workDirectoryDepth: 1, status: "available", lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 100 };
const work: LibraryWorkSummary = { id: "kikoeru:root-3:12", sourceType: "kikoeru", externalId: "12", rjCode: "RJ000012",
  workKind: "folder", language: "ja", creator: "作者", title: "林间小憩", coverPath: null, audioCount: 1, imageCount: 0,
  videoCount: 0, hasSubtitles: false, progress: 0, mediaFiles: [], subtitleFiles: [], metadataJson: null };

describe("AsmrPlaylistEditor", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  async function startSave(mobile: boolean, confirmed = false) {
    const client = new QueryClient();
    const onBackgroundError = vi.fn();
    let rejectSave!: (error: Error) => void;
    let reads = 0;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.asmrPlaylistsMemberships) {
        reads++;
        return [{ id: 5, name: "通勤", workCount: 0, included: reads > 1 && confirmed }];
      }
      if (channel === channels.asmrPlaylistsSetMembership) return new Promise((_, reject) => { rejectSave = reject; });
      throw new Error("意外请求");
    });
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: mobile, invoke });
    const view = (username: string, source = root) => <QueryClientProvider client={client}>
      <AsmrPlaylistEditor root={source} username={username} onLogin={vi.fn()} onBackgroundError={onBackgroundError}>
        <AsmrPlaylistButton work={work} placement="card" />
      </AsmrPlaylistEditor>
    </QueryClientProvider>;
    const { rerender } = render(view("alice"));
    fireEvent.click(screen.getByRole("button", { name: "将 林间小憩 加入 ASMR.ONE 播放列表" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "通勤" }));
    await screen.findByRole("button", { name: "关闭" });
    const fail = async (message: string) => {
      await act(async () => rejectSave(new Error("KIKOERU_ERROR:offline:" + message)));
      await waitFor(() => expect(client.isMutating()).toBe(0));
      expect(invoke.mock.calls.filter(([channel]) => channel === channels.asmrPlaylistsSetMembership)).toHaveLength(1);
    };
    return { fail, onBackgroundError, reads: () => reads, rerender, view };
  }

  it.each([false, true])("关闭弹窗后才失败，仍告知作品和播放列表，移动端 %s", async mobile => {
    const { fail, onBackgroundError } = await startSave(mobile);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await fail("网络中断");
    expect(onBackgroundError).toHaveBeenCalledExactlyOnceWith("ASMR.ONE 同步失败，未能将「林间小憩」加入「通勤」。网络中断");
  });

  it.each([false, true])("关闭弹窗后超时只重新读取一次，根据实际状态决定是否提醒，已生效 %s", async confirmed => {
    const { fail, onBackgroundError, reads } = await startSave(false, confirmed);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await fail("请求超时");
    expect(reads()).toBe(2);
    if (confirmed) expect(onBackgroundError).not.toHaveBeenCalled();
    else expect(onBackgroundError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("请重新打开播放列表核对"));
  });

  it("弹窗还在时只展示本地反馈，写入超时但核对成功后显示勾选状态", async () => {
    const { fail, onBackgroundError, reads } = await startSave(true, true);
    await fail("请求超时");
    expect(await screen.findByText("已加入「通勤」")).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "通勤" })).toBeChecked();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(reads()).toBe(2);
    expect(onBackgroundError).not.toHaveBeenCalled();
  });

  it("网关超时核对未生效，弹窗内只提供重新读取，不重复发送写入或全局提醒", async () => {
    const { fail, onBackgroundError, reads } = await startSave(true);
    await fail("请求失败：HTTP 522");
    expect(await screen.findByRole("alert")).toHaveTextContent("尚未确认修改");
    expect(screen.getByRole("button", { name: "重新读取" })).toBeEnabled();
    expect(screen.getByRole("checkbox", { name: "通勤" })).not.toBeChecked();
    expect(reads()).toBe(2);
    expect(onBackgroundError).not.toHaveBeenCalled();
  });

  it.each(["账号", "来源"])("切换%s又切回后，旧请求不触发核对或提醒", async type => {
    const { fail, onBackgroundError, reads, rerender, view } = await startSave(false);
    rerender(type === "账号" ? view("bob") : view("alice", { ...root, path: "https://other.invalid" }));
    rerender(view("alice"));
    expect(screen.queryByRole("dialog")).toBeNull();
    await fail("请求超时");
    expect(reads()).toBe(1);
    expect(onBackgroundError).not.toHaveBeenCalled();
  });
});
