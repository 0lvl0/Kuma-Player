import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { clearCoverPool, coverGeneration } from "../../../src/renderer/hooks/coverPool";
import { clearRemoteSubtitles, readSubtitle } from "../../../src/renderer/hooks/remoteSubtitles";
import { nativeTransport, request } from "../../../src/renderer/tauri/transport";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock(import("../../../src/renderer/tauri/mediaRecovery"), async importOriginal => ({
  ...await importOriginal(),
  markTransientFailure: vi.fn(),
  watchGateway: () => ({ resume: vi.fn(), deviceEvent: vi.fn(), dispose: vi.fn() }),
}));
beforeEach(() => vi.resetAllMocks());

it("字幕开关在发出时就标记用户操作顺序，关闭不等待窗口创建", async () => {
  vi.resetModules();
  vi.mocked(listen).mockResolvedValue(vi.fn());
  vi.stubGlobal("navigator", { platform: "Win32" });
  vi.stubGlobal("document", document.implementation.createHTMLDocument());
  vi.stubGlobal("dlsitePlayer", undefined);
  try {
    await import("../../../src/renderer/tauri/main");
    let finish!: () => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; })).mockResolvedValue(null);
    const frame = { text: "暂停时", style: { fontScale: "large" } };
    const update = window.dlsitePlayer.invoke("subtitleWindow:update", frame);
    await window.dlsitePlayer.invoke("subtitleWindow:show");
    await window.dlsitePlayer.invoke("subtitleWindow:update", { text: "跳转后" });
    await window.dlsitePlayer.invoke("subtitleWindow:hide");
    const [first, start, seek, stop] = vi.mocked(invoke).mock.calls.slice(-4).map(([, args]) => args as { payload: { intent: number } });
    expect(start.payload).toMatchObject({ frame });
    expect(start.payload.intent).toBeGreaterThan(first.payload.intent);
    expect(seek.payload.intent).toBeGreaterThan(start.payload.intent);
    expect(stop.payload.intent).toBeGreaterThan(seek.payload.intent);
    finish();
    await update;
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  ["MacIntel", undefined, "darwin", false],
  ["MacIntel", "darwin", "darwin", false],
  ["Win32", undefined, "win32", false],
  ["Linux x86_64", undefined, "linux", false],
  ["MacIntel", "ios", "ios", true],
  ["Linux armv8l", "android", "android", true],
] as const)("%s 宿主标记 %s，%s 仅在移动端接入系统音频", async (platform, host, expected, mobile) => {
  vi.resetModules();
  vi.mocked(listen).mockResolvedValue(vi.fn());
  vi.stubGlobal("navigator", { platform });
  vi.stubGlobal("document", document.implementation.createHTMLDocument());
  vi.stubGlobal("__KUMA_PLATFORM__", host);
  vi.stubGlobal("dlsitePlayer", undefined);
  try {
    await import("../../../src/renderer/tauri/main");
    expect(window.dlsitePlayer).toMatchObject({ platform: expected, isMobile: mobile });
    expect(Boolean(window.dlsitePlayer.nativeAudio)).toBe(mobile);
    expect(Boolean(window.dlsitePlayer.setVideoStatusBarHidden)).toBe(mobile);
    if (mobile) {
      const status = () => vi.mocked(invoke).mock.calls.flatMap(([, args]) =>
        args && "channel" in args && args.channel === "window:videoStatusBarHidden" ? [args.payload] : []);
      expect(status()).toEqual([false]);
      let finish!: () => void;
      vi.mocked(invoke).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
      window.dlsitePlayer.setVideoStatusBarHidden!(true);
      window.dlsitePlayer.setVideoStatusBarHidden!(false);
      await Promise.resolve();
      expect(status()).toEqual([false, true]);
      finish();
      await vi.waitFor(() => expect(status()).toEqual([false, true, false]));
    }
    document.dispatchEvent(new Event("visibilitychange"));
    const commands = vi.mocked(invoke).mock.calls.filter(([, args]) =>
      args && "channel" in args && args.channel === "audio:command");
    const visibility = ["player", { channel: "audio:command", payload: { op: "visible", value: !document.hidden } }];
    expect(commands).toEqual(mobile ? [visibility, visibility] : []);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("iOS 更新桥接只检查、取消和打开下载页，不暴露下载或安装接口", async () => {
  vi.resetModules();
  vi.mocked(listen).mockResolvedValue(vi.fn());
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  vi.stubGlobal("document", document.implementation.createHTMLDocument());
  vi.stubGlobal("__KUMA_PLATFORM__", "ios");
  vi.stubGlobal("dlsitePlayer", undefined);
  try {
    await import("../../../src/renderer/tauri/main");
    const api = window.dlsitePlayer.appUpdates!;
    expect(api).toMatchObject({ allowAutomaticCheck: import.meta.env.PROD, installer: null });
    expect(api).not.toHaveProperty("download");
    expect(api).not.toHaveProperty("install");
    await api.hasBetaCode();
    await api.check("beta", "sample-code");
    await api.cancelCheck("beta");
    await api.check("stable", "ignored");
    await api.open("stable", { version: "0.3.1", build: 2 });
    await window.dlsitePlayer.openReleases!();
    const updates = vi.mocked(invoke).mock.calls.flatMap(([, args]) =>
      args && "channel" in args && args.channel === "app:update" ? [args.payload] : []);
    expect(updates).toEqual([
      { op: "hasCode", channel: "beta" },
      { op: "check", channel: "beta", id: expect.any(Number), code: "sample-code" },
      { op: "cancelCheck", channel: "beta", id: expect.any(Number) },
      { op: "check", channel: "stable", id: expect.any(Number) },
      { op: "open", channel: "stable", version: "0.3.1", build: 2 },
      { op: "releases" },
    ]);
    const [, beta, cancel, stable] = updates as { id: number }[];
    expect(cancel.id).toBe(beta.id);
    expect(stable.id).toBeGreaterThan(beta.id);
  } finally { vi.unstubAllGlobals(); }
});

it("取消选择、本地编辑和零变更不打断正在读取的在线字幕或清空图片池", async () => {
  clearCoverPool();
  clearRemoteSubtitles();
  const generation = coverGeneration();
  const file = { id: "s", path: "/a.srt", relativePath: "a.srt", url: "https://media.invalid/s" };
  let finish!: (data: unknown) => void;
  const invokeSubtitle = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal("dlsitePlayer", { invoke: invokeSubtitle });
  try {
    const pending = readSubtitle("kikoeru:root-34:1", file);
    vi.mocked(invoke).mockResolvedValueOnce({cancelled:true});
    await request("library:scan");
    vi.mocked(invoke).mockResolvedValueOnce({updated:true});
    await request("library:refreshMetadata", {stableId:"local:1"});
    await request("library:offline", {op:"remove",id:"local:offline:b"});
    expect(coverGeneration()).toBe(generation);
    const cues = [{ startMs: 0, endMs: 1000, sourceText: "海边" }];
    finish(cues);
    await expect(pending.request).resolves.toEqual(cues);
    expect(pending.invalidated).toBeFalsy();
    expect(readSubtitle("kikoeru:root-34:1",file)).toBe(pending);
    expect(invokeSubtitle).toHaveBeenCalledOnce();
    await request("mediaCache:clear");
    expect(coverGeneration()).toBeGreaterThan(generation);
    expect(pending.invalidated).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});

it("命令只请求一次回复，多处订阅共享原生通道，快照不广播", async () => {
  const off = vi.fn();
  vi.mocked(listen).mockResolvedValue(off);
  const bridge = nativeTransport();
  const a = vi.fn(), b = vi.fn();
  const endA = bridge.onState(a), endB = bridge.onState(b);
  expect(listen).toHaveBeenCalledTimes(1);
  const emit = vi.mocked(listen).mock.calls[0][1];
  const state = { sequence: 4, phase: "paused" };
  vi.mocked(invoke).mockResolvedValueOnce(state);
  expect(await bridge.command({ op: "pause", revision: 5 })).toBe(state);
  expect(invoke).toHaveBeenCalledWith("player", { channel: "audio:command",
    payload: { op: "pause", revision: 5, replyOnly: true } });
  expect(a).toHaveBeenCalledWith(state);
  expect(b).toHaveBeenCalledWith(state);
  vi.mocked(invoke).mockResolvedValueOnce({ sequence: 5, catalog: [] });
  await bridge.command({ op: "snapshot", catalog: true });
  emit({ event: "audio:state", id: 42, payload: state });
  expect(a).toHaveBeenCalledTimes(1);
  endA();
  emit({ event: "audio:state", id: 42, payload: { sequence: 6 } });
  expect(a).toHaveBeenCalledTimes(1);
  expect(b).toHaveBeenCalledTimes(2);
  endB();
  await Promise.resolve();
  expect(off).toHaveBeenCalledOnce();
});

it("被拒绝的命令不阻塞后续选曲，晚到的旧状态不覆盖解码器事件", async () => {
  vi.mocked(listen).mockResolvedValue(vi.fn());
  const bridge = nativeTransport();
  const receive = vi.fn();
  const off = bridge.onState(receive);
  const emit = vi.mocked(listen).mock.calls[0][1];
  vi.mocked(invoke).mockRejectedValueOnce("expired").mockResolvedValueOnce({ sequence: 2 });
  const pause = bridge.command({ op: "pause", revision: 1 });
  const play = bridge.command({ op: "select", index: 1, revision: 2 });
  emit({ event: "audio:state", id: 1, payload: { sequence: 3 } });
  await expect(pause).rejects.toThrow("expired");
  await expect(play).resolves.toEqual({ sequence: 2 });
  expect(receive).toHaveBeenCalledTimes(1);
  expect(receive).toHaveBeenCalledWith({ sequence: 3 });
  off();
});

it("skips cache IPC only for already resolved local files", async () => {
  const workId = "local:root-1:folder:album";
  const url = `http://127.0.0.1:7123/kuma/${"a".repeat(32)}/${"f".repeat(81)}/file.wav`;
  const remote = "http://127.0.0.1:8888/api/media/track";
  await expect(request("mediaCache:resolve", { workId, url })).resolves.toBe(url);
  await expect(request("mediaCache:audioStatus", { workId, tracks: [{ url }] })).resolves.toEqual([]);
  expect(invoke).not.toHaveBeenCalled();

  await request("mediaCache:resolve", { workId: "kikoeru:root-2:42", url });
  await request("mediaCache:resolve", { workId, url: remote });
  await request("mediaCache:audioStatus", { workId, tracks: [{ url }, { url: remote }] });
  expect(invoke).toHaveBeenCalledTimes(3);
});
