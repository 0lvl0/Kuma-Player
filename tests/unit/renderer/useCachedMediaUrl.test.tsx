import { act, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import type { LibraryMediaItem } from "../../../src/shared/types";
import { useCachedMediaUrl, type CachedMediaUrl } from "../../../src/renderer/hooks/useCachedMediaUrl";
import { PlayerBar } from "../../../src/renderer/components/PlayerBar";

const media: LibraryMediaItem = {
  id: "track-1",
  type: "audio",
  path: "https://nas.test/tracks/1",
  relativePath: "track.mp3",
  url: "https://nas.test/download/1",
  streamUrl: "  https://nas.test/stream/1  ",
  sizeBytes: 1024,
  durationMs: 60000,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function installBridge(invoke = vi.fn().mockResolvedValue("kuma-media-cache://track-1")) {
  window.dlsitePlayer = { invoke, on: vi.fn(() => vi.fn()), supportsMediaCache: true };
  return invoke;
}

afterEach(() => { vi.restoreAllMocks(); });

describe("useCachedMediaUrl", () => {
  const workId = "kikoeru:root-1:42";
  const local = { url: "http://127.0.0.1:1234/kuma/offline/file.mp3", offline: true };
  const stream = "http://127.0.0.1:1234/kuma/stream/file.mp3";

  it.each(["audio", "video"] as const)("用当前作品和音轨信息解析 %s，切换同地址文件或来源时立即清除本地标记", async type => {
    const invoke = installBridge(vi.fn().mockResolvedValueOnce(local).mockResolvedValue(stream));
    window.dlsitePlayer.isTauri = true;
    const { result, rerender } = renderHook(({ owner, track }) => useCachedMediaUrl(track, owner), {
      initialProps: { owner: workId, track: { ...media, type } },
    });
    await waitFor(() => expect(result.current).toMatchObject(local));
    expect(result.current.switchToOffline).toBeUndefined();
    expect(invoke).toHaveBeenCalledWith(channels.mediaCacheResolve, {
      workId, type, url: media.streamUrl!.trim(), relativePath: media.relativePath, sizeBytes: media.sizeBytes,
      mediaId: media.id, preferOffline: true,
    });
    rerender({ owner: workId, track: { ...media, type, relativePath: "CD2/track.mp3" } });
    expect(result.current).toMatchObject({ url: null, offline: false });
    await waitFor(() => expect(result.current.url).toBe(stream));
    rerender({ owner: "kikoeru:root-2:42", track: { ...media, type } });
    expect(result.current).toMatchObject({ url: null, offline: false });
    await waitFor(() => expect(result.current).toMatchObject({ url: stream, offline: false }));
  });

  it("重选同轨时保持原来源，忽略未命中、用户取消和切歌后迟到的本地地址", async () => {
    const pending = deferred<typeof local>();
    const invoke = installBridge(vi.fn().mockResolvedValue(stream));
    window.dlsitePlayer.isTauri = true;
    const { result, rerender } = renderHook((track) => useCachedMediaUrl(track, workId), { initialProps: media });
    await waitFor(() => expect(result.current.url).toBe(stream));
    const lookup = result.current.switchToOffline!;
    expect(await lookup(() => true)).toBe(false);
    invoke.mockResolvedValueOnce(local);
    let valid = true;
    const cancelled = lookup(() => valid);
    valid = false;
    expect(await cancelled).toBe(false);
    invoke.mockReturnValueOnce(pending.promise);
    const late = lookup(() => true);
    expect(result.current).toMatchObject({ url: stream, offline: false });
    rerender({ ...media, id: "track-2", relativePath: "track-2.mp3" });
    await waitFor(() => expect(result.current.url).toBe(stream));
    pending.resolve(local);
    expect(await late).toBe(false);
    expect(result.current).toMatchObject({ url: stream, offline: false });
  });

  it("同曲从远程切换到本地时保留播放器进度，不重读历史", async () => {
    const invoke = installBridge(vi.fn().mockImplementation(async channel =>
      channel === channels.mediaCacheResolve ? stream : null));
    window.dlsitePlayer.isTauri = true;
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function(this: HTMLMediaElement) { this.currentTime = 0; });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const audioRef = createRef<HTMLAudioElement>(), videoRef = createRef<HTMLVideoElement>();
    let source!: CachedMediaUrl;
    function Player() {
      source = useCachedMediaUrl(media, workId);
      return <PlayerBar audioRef={audioRef} videoRef={videoRef} workId={workId} entryKey="1"
        currentMediaUrl={source.url} currentFilePath={media.path} currentMediaType="audio"
        trackName={media.relativePath} workTitle="测试" creator={null} coverPath={null}
        subtitleVisible={false} onToggleSubtitle={() => {}} />;
    }
    await act(async () => { render(<Player />); });
    const audio = audioRef.current!;
    expect(audio.src).toBe(stream);
    Object.defineProperty(audio, "duration", { value: 60, configurable: true });
    fireEvent.loadedMetadata(audio);
    audio.currentTime = 18.5;
    fireEvent.timeUpdate(audio);
    invoke.mockClear().mockResolvedValueOnce(local);
    await act(async () => { expect(await source.switchToOffline!(() => true)).toBe(true); });
    expect(audio.src).toBe(local.url);
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(18.5);
    expect(invoke.mock.calls.some(([channel]) => channel === channels.playbackGetState)).toBe(false);
  });

  it("waits for the cache URL and resolves the preferred stream with stable media metadata", async () => {
    const pending = deferred<string>();
    const invoke = installBridge(vi.fn().mockReturnValue(pending.promise));
    const { result } = renderHook(() => useCachedMediaUrl(media, "work-1"));
    expect(result.current.url).toBeNull();
    expect(invoke).toHaveBeenCalledWith(channels.mediaCacheResolve, {
      url: "https://nas.test/stream/1", workId: "work-1", type: "audio",
      sizeBytes: 1024, relativePath: "track.mp3",
    });

    await act(async () => { pending.resolve("kuma-media-cache://resolved-1"); });
    expect(result.current.url).toBe("kuma-media-cache://resolved-1");
  });

  it("keeps local media and older desktop playback direct without asking the cache", () => {
    const invoke = installBridge();
    const { result, rerender } = renderHook<CachedMediaUrl, { track: LibraryMediaItem | null; workId?: string }>(
      ({ track, workId }) => useCachedMediaUrl(track, workId),
      { initialProps: { track: { ...media, streamUrl: null, url: "media://local/track.mp3" }, workId: "work-1" } },
    );
    expect(result.current.url).toBe("media://local/track.mp3");
    window.dlsitePlayer.supportsMediaCache = false;
    rerender({ track: media, workId: "work-1" });
    expect(result.current.url).toBe("https://nas.test/stream/1");
    window.dlsitePlayer.supportsMediaCache = true;
    rerender({ track: media });
    expect(result.current.url).toBe("https://nas.test/stream/1");
    rerender({ track: { ...media, type: "image" }, workId: "work-1" });
    expect(result.current.url).toBeNull();
    rerender({ track: null, workId: "work-1" });
    expect(result.current.url).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("falls back with a dismissible warning that does not expose the cache error or reload playback", async () => {
    const pending = deferred<string>();
    const invoke = installBridge(vi.fn().mockReturnValue(pending.promise));
    const { result } = renderHook(() => useCachedMediaUrl({ ...media, type: "video", streamUrl: null }, "work-1"));
    expect(result.current.url).toBeNull();
    await act(async () => { pending.reject(new Error("https://nas.test/private?token=secret 缓存暂不可用")); });
    expect(result.current.url).toBe(media.url);
    expect(result.current.warning).toBe("临时缓存不可用，已继续直接播放远程文件。");
    act(() => { result.current.dismissWarning(); });
    expect(result.current.warning).toBeNull();
    expect(result.current.url).toBe(media.url);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("discards a late track response after a newer track has resolved", async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const invoke = installBridge(vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise));
    const { result, rerender } = renderHook(({ track }) => useCachedMediaUrl(track, "work-1"), {
      initialProps: { track: media },
    });
    rerender({ track: { ...media, id: "track-2", streamUrl: "https://nas.test/stream/2" } });
    expect(result.current.url).toBeNull();
    await act(async () => { second.resolve("kuma-media-cache://resolved-2"); });
    expect(result.current.url).toBe("kuma-media-cache://resolved-2");
    await act(async () => { first.resolve("kuma-media-cache://obsolete-1"); });
    expect(result.current.url).toBe("kuma-media-cache://resolved-2");
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("does not report a failure from a track that is no longer selected", async () => {
    const previous = deferred<string>();
    installBridge(vi.fn().mockReturnValueOnce(previous.promise).mockResolvedValue("kuma-media-cache://track-2"));
    const { result, rerender } = renderHook(({ track }) => useCachedMediaUrl(track, "work-1"), { initialProps: { track: media } });
    rerender({ track: { ...media, id: "track-2", streamUrl: "https://nas.test/stream/2" } });
    await waitFor(() => expect(result.current.url).toBe("kuma-media-cache://track-2"));
    await act(async () => { previous.reject(new Error("上个文件的缓存失败")); });
    expect(result.current.warning).toBeNull();
    expect(result.current.url).toBe("kuma-media-cache://track-2");
  });

  it("does not resolve again when only the media object or subtitle metadata changes", async () => {
    const invoke = installBridge();
    const { result, rerender } = renderHook(({ track }) => useCachedMediaUrl(track, "work-1"), {
      initialProps: { track: media },
    });
    await waitFor(() => expect(result.current.url).toBe("kuma-media-cache://track-1"));
    rerender({ track: { ...media, matchedSubtitle: { path: "/track.srt", url: "media://track.srt", relativePath: "track.srt" } } });
    expect(result.current.url).toBe("kuma-media-cache://track-1");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("keeps the active URL when playback fills in the media duration", async () => {
    const invoke = installBridge();
    const { result, rerender } = renderHook(({ track }) => useCachedMediaUrl(track, "work-1"), {
      initialProps: { track: { ...media, durationMs: null } as LibraryMediaItem },
    });
    await waitFor(() => expect(result.current.url).toBe("kuma-media-cache://track-1"));
    rerender({ track: { ...media, durationMs: 123456 } });
    expect(result.current.url).toBe("kuma-media-cache://track-1");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]?.[1]).not.toHaveProperty("durationMs");
  });

  it("keeps pending and active URLs stable when history omits or replaces the optional media ID", async () => {
    const pending = deferred<string>();
    const invoke = installBridge(vi.fn().mockReturnValue(pending.promise));
    const { result, rerender } = renderHook(({ track }) => useCachedMediaUrl(track, "work-1"), {
      initialProps: { track: media },
    });
    rerender({ track: { ...media, id: undefined, sizeBytes: 0, durationMs: 123456 } });
    expect(result.current.url).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve("kuma-media-cache://active-track"); });
    expect(result.current.url).toBe("kuma-media-cache://active-track");
    rerender({ track: { ...media, id: "refreshed-track-id" } });
    expect(result.current.url).toBe("kuma-media-cache://active-track");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("snapshots size for each selection without interrupting pending or active media as size is enriched", async () => {
    const pending = deferred<string>();
    const invoke = installBridge(vi.fn().mockReturnValueOnce(pending.promise)
      .mockResolvedValue("kuma-media-cache://next-selection"));
    const { result, rerender } = renderHook(({ track }) => useCachedMediaUrl(track, "work-1"), {
      initialProps: { track: { ...media, sizeBytes: undefined } as LibraryMediaItem },
    });
    rerender({ track: { ...media, sizeBytes: 0 } });
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve("kuma-media-cache://original-selection"); });
    expect(result.current.url).toBe("kuma-media-cache://original-selection");
    rerender({ track: { ...media, sizeBytes: 2048 } });
    expect(result.current.url).toBe("kuma-media-cache://original-selection");
    expect(invoke).toHaveBeenCalledTimes(1);

    rerender({ track: { ...media, id: "track-2", streamUrl: "https://nas.test/stream/2" } });
    await waitFor(() => expect(result.current.url).toBe("kuma-media-cache://next-selection"));
    rerender({ track: { ...media, sizeBytes: 2048 } });
    expect(invoke).toHaveBeenLastCalledWith(channels.mediaCacheResolve, expect.objectContaining({ sizeBytes: 2048 }));
    await waitFor(() => expect(result.current.url).toBe("kuma-media-cache://next-selection"));
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("clears a resolved URL when the work changes and ignores the request after switching to a local track", async () => {
    const pending = deferred<string>();
    const invoke = installBridge(vi.fn().mockResolvedValueOnce("kuma-media-cache://work-1").mockReturnValueOnce(pending.promise));
    const { result, rerender } = renderHook(({ track, workId }) => useCachedMediaUrl(track, workId), {
      initialProps: { track: media, workId: "work-1" },
    });
    await waitFor(() => expect(result.current.url).toBe("kuma-media-cache://work-1"));
    rerender({ track: media, workId: "work-2" });
    expect(result.current.url).toBeNull();
    expect(invoke).toHaveBeenLastCalledWith(channels.mediaCacheResolve, expect.objectContaining({ workId: "work-2" }));
    rerender({ track: { ...media, streamUrl: null, url: "media://local/track.mp3" }, workId: "work-2" });
    expect(result.current.url).toBe("media://local/track.mp3");
    await act(async () => { pending.resolve("kuma-media-cache://obsolete-work-2"); });
    expect(result.current.url).toBe("media://local/track.mp3");
  });
});

it("Tauri 媒体授权失败只允许重新解析，绝不把源地址交给解码器", async () => {
  const invoke = installBridge(vi.fn().mockRejectedValueOnce(new Error("access denied"))
    .mockResolvedValue("http://127.0.0.1:1234/kuma/new"));
  window.dlsitePlayer.isTauri = true;
  const { result } = renderHook(() => useCachedMediaUrl(media, "kikoeru:root:1"));
  await waitFor(() => expect(result.current.warning).toMatch("请重试"));
  expect(result.current.url).toBeNull();
  act(() => result.current.dismissWarning());
  expect(result.current.retry).toBeTypeOf("function");
  act(() => result.current.retry!());
  await waitFor(() => expect(result.current.url).toBe("http://127.0.0.1:1234/kuma/new"));
  expect(result.current.retry).toBeUndefined();
  expect(invoke).toHaveBeenCalledTimes(2);
});
