import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { AsmrPlaylistButton, AsmrPlaylistEditor } from "../../../src/renderer/components/AsmrPlaylistEditor";
import type { AsmrMembershipChange, AsmrPlaylistMembership } from "../../../src/shared/asmrPlaylists";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../../src/shared/types";

const root: LibraryRootSummary = { id: 3, type: "kikoeru", path: "https://api.asmr-200.com", name: "ASMR.ONE",
  workDirectoryDepth: 1, status: "available", lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 100 };
const work: LibraryWorkSummary = { id: "kikoeru:root-3:12", sourceType: "kikoeru", externalId: "12", rjCode: "RJ000012",
  workKind: "folder", language: "ja", creator: "作者", title: "林间小憩", coverPath: null, audioCount: 1, imageCount: 0,
  videoCount: 0, hasSubtitles: false, progress: 0, mediaFiles: [], subtitleFiles: [], metadataJson: null };

describe("AsmrPlaylistEditor", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function batch(mobile: boolean) {
    const client = new QueryClient();
    const onBackgroundError = vi.fn();
    const rows = ["通勤", "睡前", "周末"].map((name, index) => ({ id: index + 1, name, included: false, workCount: 0 }));
    const snapshot = () => rows.map(row => ({ ...row }));
    const read = vi.fn(async (): Promise<AsmrPlaylistMembership[]> => snapshot());
    const requests: AsmrMembershipChange[] = [];
    const complete: ((message?: string) => void)[] = [];
    const invoke = vi.fn(async (channel: string, input: AsmrMembershipChange) => {
      if (channel === channels.asmrPlaylistsMemberships) return read();
      if (channel !== channels.asmrPlaylistsSetMembership) throw new Error("意外请求");
      requests.push(input);
      return new Promise((resolve, reject) => complete.push(message => {
        if (message) return reject(new Error(message));
        const row = rows.find(row => String(row.id) === input.playlistId)!;
        row.included = input.included;
        row.workCount = Number(row.included);
        resolve(snapshot());
      }));
    });
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: mobile, invoke });
    const view = (username: string, workId = 12) => <QueryClientProvider client={client}>
      <AsmrPlaylistEditor root={root} username={username} onLogin={vi.fn()} onBackgroundError={onBackgroundError}>
        <AsmrPlaylistButton work={{ ...work, id: `kikoeru:root-3:${workId}` }} placement="card" />
      </AsmrPlaylistEditor>
    </QueryClientProvider>;
    const { rerender } = render(view("alice"));
    const open = () => fireEvent.click(screen.getByRole("button", { name: /将 林间小憩 加入/ }));
    const close = () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    const check = (name: string) => screen.getByRole("checkbox", { name });
    const finish = async (index: number, message?: string) => {
      await waitFor(() => expect(requests).toHaveLength(index + 1));
      await act(async () => complete[index](message));
    };
    open();
    return { client, rows, requests, read, snapshot, check, open, close, finish, onBackgroundError, view, rerender };
  }

  it.each([false, true])("多选立即反馈、关窗重开保持队列，撤销一项只保存最终意图，移动端 %s", async mobile => {
    const { requests, read, check, open, close, finish } = batch(mobile);
    fireEvent.click(await screen.findByRole("checkbox", { name: "通勤" }));
    expect(check("通勤")).toBeChecked();
    await waitFor(() => expect(requests).toHaveLength(1));
    fireEvent.click(check("睡前"));
    fireEvent.click(check("周末"));
    fireEvent.click(check("周末"));
    expect(check("睡前")).toBeChecked();
    expect(check("睡前")).toHaveAttribute("aria-busy", "true");
    expect(check("周末")).not.toBeChecked();
    close();
    open();
    expect(check("通勤")).toBeChecked();
    expect(check("睡前")).toBeChecked();
    fireEvent.click(check("通勤"));
    expect(check("通勤")).not.toBeChecked();
    await finish(0);
    expect(check("通勤")).not.toBeChecked();
    expect(check("睡前")).toBeChecked();
    await finish(1);
    await finish(2);
    expect(await screen.findByText("已移出「通勤」")).toBeVisible();
    expect(requests.map(({ playlistId, included }) => [playlistId, included])).toEqual([
      ["1", true], ["2", true], ["1", false],
    ]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("重开后失败的行单独回退并标明名称，后面的选择继续同步", async () => {
    const { check, open, close, finish, onBackgroundError } = batch(true);
    fireEvent.click(await screen.findByRole("checkbox", { name: "通勤" }));
    fireEvent.click(check("睡前"));
    close();
    open();
    await finish(0, "网络中断");
    expect(check("通勤")).not.toBeChecked();
    expect(check("睡前")).toBeChecked();
    await finish(1);
    expect(check("睡前")).toBeChecked();
    expect(screen.getByRole("alert")).toHaveTextContent("「通勤」网络中断");
    expect(onBackgroundError).not.toHaveBeenCalled();
    fireEvent.click(check("通勤"));
    await finish(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([false, true])("重开复用新鲜结果，过期后的后台读取不阻塞选择或覆盖已保存结果，移动端 %s", async mobile => {
    const { client, read, snapshot, check, open, close, finish } = batch(mobile);
    await screen.findByRole("checkbox", { name: "通勤" });
    close();
    open();
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    expect(read).toHaveBeenCalledTimes(1);
    close();
    await client.invalidateQueries({ queryKey: ["asmr-playlists"], refetchType: "none" });
    let resolve!: (rows: AsmrPlaylistMembership[]) => void;
    const stale = snapshot();
    read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    open();
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    expect(read).toHaveBeenCalledTimes(2);
    fireEvent.click(check("通勤"));
    await finish(0);
    await act(async () => resolve(stale));
    expect(check("通勤")).toBeChecked();
    expect(screen.getByText("已加入「通勤」")).toBeVisible();
    close();
    open();
    expect(check("通勤")).toBeChecked();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("超时核对期间继续保存其他行，旧确认不覆盖后续选择，重开优先读取不确定结果", async () => {
    const { read, snapshot, check, open, close, finish, requests } = batch(true);
    fireEvent.click(await screen.findByRole("checkbox", { name: "通勤" }));
    let resolve!: (rows: AsmrPlaylistMembership[]) => void;
    const stale = snapshot();
    read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await finish(0, "请求超时");
    expect(screen.getByText("正在核对同步结果…")).toBeVisible();
    fireEvent.click(check("睡前"));
    await finish(1);
    await act(async () => resolve(stale));
    expect(check("通勤")).not.toBeChecked();
    expect(check("睡前")).toBeChecked();
    expect(screen.getByRole("alert")).toHaveTextContent("尚未确认修改");
    close();
    open();
    expect(check("睡前")).toBeChecked();
    expect(read).toHaveBeenCalledTimes(3);
    expect(requests.map(row => row.playlistId)).toEqual(["1", "2"]);
  });

  it.each([[true, true], [true, false], [false, true], [false, false]])(
    "交错回执中，单独的数量变化不能覆盖已确认的勾选，核对先返回 %s，核对已勾选 %s", async (first, verified) => {
      const { rows, read, snapshot, check, finish, requests } = batch(true);
      fireEvent.click(await screen.findByRole("checkbox", { name: "通勤" }));
      fireEvent.click(check("睡前"));
      let resolve!: (rows: AsmrPlaylistMembership[]) => void;
      read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
      await finish(0, "请求超时");
      await waitFor(() => expect(requests).toHaveLength(2));
      const result = snapshot();
      result[0].included = verified;
      result[0].workCount = 1;
      // One snapshot confirms membership. The other only sees an updated count.
      rows[0].included = !verified;
      rows[0].workCount = 2;
      if (first) await act(async () => resolve(result));
      await finish(1);
      if (!first) await act(async () => resolve(result));
      expect(check("通勤")).toHaveAttribute("aria-busy", "false");
      expect(check("睡前")).toHaveAttribute("aria-busy", "false");
      expect(check("通勤")).toBeChecked();
      expect(check("睡前")).toBeChecked();
      expect(requests).toHaveLength(2);
    });

  it("超时核对尚未结束时允许撤回同一行，较晚返回的旧结果不能重新勾上", async () => {
    const { read, snapshot, check, finish, requests } = batch(false);
    fireEvent.click(await screen.findByRole("checkbox", { name: "通勤" }));
    let resolve!: (rows: AsmrPlaylistMembership[]) => void;
    const stale = snapshot();
    stale[0].included = true;
    read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await finish(0, "请求超时");
    fireEvent.click(check("通勤"));
    expect(check("通勤")).not.toBeChecked();
    await finish(1);
    await act(async () => resolve(stale));
    expect(check("通勤")).not.toBeChecked();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(requests.map(row => row.included)).toEqual([true, false]);
  });

  it.each([true, false])("超时行排队期间多次改选，仍保存最后的撤回，首次撤回在超时前 %s", async before => {
    const { rows, read, snapshot, check, finish, requests } = batch(true);
    fireEvent.click(await screen.findByRole("checkbox", { name: "通勤" }));
    fireEvent.click(check("睡前"));
    await waitFor(() => expect(requests).toHaveLength(1));
    if (before) fireEvent.click(check("通勤"));
    let resolve: ((rows: AsmrPlaylistMembership[]) => void) | undefined;
    read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await finish(0, "请求超时");
    await waitFor(() => expect(requests).toHaveLength(2));
    rows[0].included = true;
    rows[0].workCount = 1;
    const stale = snapshot();
    if (!before) fireEvent.click(check("通勤"));
    fireEvent.click(check("通勤"));
    fireEvent.click(check("通勤"));
    await finish(1);
    await act(async () => resolve?.(stale));
    await finish(2);
    expect(requests.map(row => [row.playlistId, row.included])).toEqual([
      ["1", true], ["2", true], ["1", false],
    ]);
    expect(check("通勤")).not.toBeChecked();
  });

  it("只保留最近的作品，打开其他作品不会先显示上一部的私人列表", async () => {
    const { client, open, close, view, rerender } = batch(false);
    for (let workId = 13; workId < 30; workId++) {
      await screen.findByRole("checkbox", { name: "通勤" });
      close();
      rerender(view("alice", workId));
      open();
      expect(screen.queryByRole("checkbox")).toBeNull();
    }
    await screen.findByRole("checkbox", { name: "通勤" });
    expect(client.getQueryCache().findAll({ queryKey: ["asmr-playlists"] })).toHaveLength(16);
  });

  it("更换账号后丢弃未发送的修改，切回原账号重新读取，不泄露旧缓存", async () => {
    const { requests, open, finish, rerender, view, onBackgroundError } = batch(true);
    fireEvent.click(await screen.findByRole("checkbox", { name: "通勤" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "睡前" }));
    await waitFor(() => expect(requests).toHaveLength(1));
    rerender(view("bob"));
    rerender(view("alice"));
    open();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(await screen.findByRole("checkbox", { name: "通勤" })).not.toBeChecked();
    await finish(0, "请求超时");
    expect(requests).toHaveLength(1);
    expect(onBackgroundError).not.toHaveBeenCalled();
  });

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
