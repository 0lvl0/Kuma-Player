import { afterEach, expect, it, vi } from "vitest";
import type { LibraryWorkSummary } from "../../../src/shared/types";
import type { QueueHistory, SavedQueue } from "../../../src/shared/queueHistory";
import type { PlaybackSession, PlayableMediaItem } from "../../../src/renderer/hooks/usePlaybackSession";
import { loadPlayback, nativeHistory, rememberWebPlayback, restorePlayback, resumeTarget } from "../../../src/renderer/playbackHistory";
import { queueTracks, liveSession } from "../../../src/renderer/mobile/nativeQueue";

afterEach(() => { localStorage.clear(); vi.unstubAllGlobals(); });
const files = ["a.wav", "a.wav", "b.wav"].map((name, i): PlayableMediaItem => ({
  type: "audio", relativePath: name, url: "test://audio/" + i, path: "https://test.invalid/?private=" + i, id: String(i),
}));
const work = { id: "local:work", mediaFiles: files } as LibraryWorkSummary;
const oldKey = "playback.queue.v1:" + work.id;
const old: SavedQueue = {
  track:"1:audio:a.wav",repeatMode:"one",
  manual:["0:audio:b.wav","0:audio:a.wav","1:audio:a.wav"],
  shuffled:["1:audio:a.wav","0:audio:b.wav","0:audio:a.wav"],
};
const queue: PlaybackSession = {work,track:files[1],queue:[files[1],files[2],files[0]],queueIndex:0,
  repeatMode:"one",queueMode:"manual",beforeShuffle:[files[2],files[0],files[1]]};

function setup() {
  const read = vi.fn<QueueHistory["read"]>().mockResolvedValue({scope:"demo",saved:null});
  const save = vi.fn<QueueHistory["save"]>().mockResolvedValue(true);
  vi.stubGlobal("dlsitePlayer",{queueHistory:{read,save},isTauri:true,invoke:vi.fn(async()=>[work])});
  return {read,save};
}

it("旧版重复路径及打乱前的手动顺序仅在原子导入成功后移除",async()=>{
  const {save}=setup();
  localStorage.setItem(oldKey,JSON.stringify(old));
  save.mockRejectedValueOnce(Error("disk"));
  expect(await loadPlayback(work)).toEqual(old);
  expect(localStorage.getItem(oldKey)).toBeTruthy();
  const saved=await loadPlayback(work);
  expect(save.mock.calls[1]).toEqual([work.id,"demo",{track:old.track,repeatMode:"one"},
    {manual:old.manual,shuffled:old.shuffled},true]);
  expect(localStorage.getItem(oldKey)).toBeNull();
  expect(resumeTarget(work,null,undefined,saved)?.track).toBe(files[1]);
  const restored=restorePlayback(work,files[1],saved);
  expect(restored?.queue).toEqual(queue.queue);
  expect(restored?.beforeShuffle).toEqual(queue.beforeShuffle);
  expect(restored?.queueIndex).toBe(0);
  expect(restored?.repeatMode).toBe("one");
});

it("并发导入不能覆盖原生正在播放的游标",async()=>{
  const {read,save}=setup();
  localStorage.setItem(oldKey,JSON.stringify(old));
  save.mockResolvedValue(false);
  const newer: SavedQueue={track:"0:audio:b.wav",repeatMode:"all"};
  read.mockResolvedValueOnce({scope:"demo",saved:null}).mockResolvedValue({scope:"demo",saved:newer});
  expect(await loadPlayback(work,true)).toEqual(newer);
  expect(save).toHaveBeenCalledOnce();
});

it("桌面网页回退仅在队列变化时发送顺序，普通选择和循环只发送小游标",async()=>{
  const {save}=setup();
  await loadPlayback(work);
  await rememberWebPlayback(queue,false);
  await rememberWebPlayback({...queue,track:files[2],queueIndex:1,repeatMode:"all"},true);
  expect(save.mock.calls[0][3]).toEqual({manual:old.manual,shuffled:old.shuffled});
  expect(save.mock.calls[1][2]).toEqual({track:"0:audio:b.wav",repeatMode:"all"});
  expect(save.mock.calls[1][3]).toBeUndefined();
  expect(JSON.stringify(save.mock.calls)).not.toContain("private");
  await rememberWebPlayback({...queue,queueMode:"selection"},false);
  expect(save).toHaveBeenCalledTimes(2);
  expect(localStorage.length).toBe(0);
});

it("原生队列只传重复项的序号，临时队列重载后仍不记入作品",async()=>{
  const {read}=setup();
  expect(queueTracks(queue).map(row=>row.occurrence)).toEqual([1,undefined,undefined]);
  expect(nativeHistory(queue,false)).toEqual({kind:"shuffled",manual:old.manual});
  expect(nativeHistory(queue,true)).toEqual({kind:"cursor"});
  const resumed=await liveSession({index:0,revision:1,temporary:true,repeatMode:"off",
    sequence:1,serial:1,id:1,queueLength:1,phase:"paused",autoplay:false,positionMs:0,durationMs:1000,
    volume:1,canNext:false,canPrevious:false,catalog:[[work.id,"a.wav","audio","1"]]});
  expect(resumed?.queueMode).toBe("selection");
  expect(resumed?.track).toBe(files[1]);
  expect(read).not.toHaveBeenCalled();
});

it("完整读取失败时保留已有排序，恢复后重新启用保存", async () => {
  const {read,save} = setup();
  const other = { ...work, mediaFiles: [...files] };
  const session = { ...queue, work: other };
  read.mockRejectedValueOnce(Error("read interrupted"));
  expect(await loadPlayback(other)).toBeNull();
  await loadPlayback(other, true);
  expect(nativeHistory(session, false)).toEqual({kind:"selection"});
  await rememberWebPlayback(session, false);
  expect(save).not.toHaveBeenCalled();
  read.mockResolvedValue({scope:"demo",saved:old});
  expect(await loadPlayback(other)).toEqual(old);
  expect(nativeHistory(session,false).kind).toBe("shuffled");
});

it("远端旧记录的账号不确定时不展示也不删除", async () => {
  const {read,save} = setup();
  localStorage.setItem(oldKey,JSON.stringify(old));
  const remote={...work,sourceType:"kikoeru" as const,mediaFiles:[...files]};
  save.mockResolvedValue(false);
  expect(await loadPlayback(remote)).toBeNull();
  read.mockRejectedValueOnce(Error("No source"));
  expect(await loadPlayback(remote)).toBeNull();
  expect(localStorage.getItem(oldKey)).toBe(JSON.stringify(old));
});
