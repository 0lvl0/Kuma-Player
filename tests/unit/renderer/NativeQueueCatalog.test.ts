import { afterEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { liveSession } from "../../../src/renderer/mobile/nativeQueue";
import type { NativeAudioState } from "../../../src/shared/nativeAudio";
import { rememberPlayback, restorePlayback } from "../../../src/renderer/playbackHistory";
import type { PlaybackSession } from "../../../src/renderer/hooks/usePlaybackSession";

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

it("同一作品只读一次，每批至多 32 个作品，不读取整库或往返逐个读取目录", async () => {
  const invoke = vi.fn(async (_channel: string, {queueWorkIds}: {queueWorkIds:string[]}) =>
    queueWorkIds.map(id => ({id, mediaFiles: [{type:"audio", relativePath:"01.wav", path:id}]})));
  vi.stubGlobal("dlsitePlayer", { invoke });
  const catalog = Array.from({length: 134}, (_, i) => ["work-" + (i % 67), "01.wav"]);
  const result = await liveSession({catalog, index: 33} as NativeAudioState);
  expect(result?.queue).toHaveLength(134);
  expect(result?.work.id).toBe("work-33");
  expect(invoke.mock.calls.map(([c, p]) => [c,p.queueWorkIds.length])).toEqual(
    [32,32,3].map(n => [channels.libraryListWorks,n]));
});

it("普通播放记住同名轨道的原始序号，恢复时不把临时链接写进存储", () => {
  const items = [0,1,2].map(i=>({type:"audio",relativePath:"晚风.wav",path:"temporary-"+i}));
  const session = {work:{id:"demo",mediaFiles:items},track:items[2],queue:items,queueIndex:2,repeatMode:"all"} as PlaybackSession;
  rememberPlayback(session);
  const saved = localStorage.getItem("playback.queue.v1:demo")!;
  expect(JSON.parse(saved)).toEqual({track:"2:audio:晚风.wav",repeatMode:"all"});
  expect(restorePlayback(session.work, session.track)?.queueIndex).toBe(2);
});
