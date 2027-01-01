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

it("文件夹点播只更新当前曲目，保留同名文件序号，不写混合队列", async () => {
  const {save}=setup();
  await loadPlayback(work);
  const folder: PlaybackSession = {...queue, queueMode:"selection", fromFileTree:true, repeatMode:"off"};
  await rememberWebPlayback(folder, false);
  expect(save.mock.calls[0]).toEqual([work.id,"demo",{track:"1:audio:a.wav",repeatMode:"off",trackOnly:true},undefined]);
  const owners = new Map(files.map(row => [row,work] as const));
  await rememberWebPlayback({...folder, owners}, true);
  expect(save).toHaveBeenCalledTimes(2);
  owners.set(files[2],{...work,id:"other"});
  await rememberWebPlayback({...folder, owners}, false);
  expect(nativeHistory({...folder, owners},false)).toEqual({kind:"selection"});
  expect(save).toHaveBeenCalledTimes(2);
});

it("继续文件夹点播的另一格式时保留同章节的随机槽位、还原顺序与循环", () => {
  const versions = ["MP3/A/01.mp3","WAV/B/01.wav","WAV/A/01.wav","WAV/A/02.wav"].map((relativePath,i) =>
    ({...files[0],relativePath,id:String(i)}));
  const [mp3,other,wav,last] = versions;
  const keys = versions.map(row=>"0:audio:"+row.relativePath);
  const saved: SavedQueue = {track:keys[0],repeatMode:"all",manual:keys,shuffled:[keys[1],keys[2],keys[3]]};
  const album = {...work,mediaFiles:versions};
  expect(resumeTarget(album,null,undefined,saved)?.track).toBe(mp3);
  const restored = restorePlayback(album,mp3,saved);
  expect(restored).toMatchObject({queue:[other,mp3,last],queueIndex:1,repeatMode:"all",queueMode:"manual"});
  expect(restored?.beforeShuffle).toEqual([mp3,other,wav,last]);
});

it("重复路径的另一格式沿用同序号的打乱位置", () => {
  const versions = ["MP3/01.mp3","MP3/01.mp3","WAV/01.wav","WAV/01.wav"].map((relativePath,i) =>
    ({...files[0],relativePath,id:String(i)}));
  const saved: SavedQueue = {track:"1:audio:MP3/01.mp3",repeatMode:"all",shuffled:["0:audio:WAV/01.wav","1:audio:WAV/01.wav"]};
  const restored = restorePlayback({...work,mediaFiles:versions},versions[1],saved);
  expect(restored).toMatchObject({queue:[versions[2],versions[1]],queueIndex:1});
});

it("原生重连保留一次性续播标记，后台已切走时移除该项", async () => {
  const {read} = setup();
  const manual = ["0:audio:b.wav","0:audio:a.wav"];
  read.mockResolvedValue({scope:"demo", saved:{track:"1:audio:a.wav",repeatMode:"all",manual}});
  const state: Parameters<typeof liveSession>[0] = {index:0,revision:1,repeatMode:"all",oneOffIndex:0,
    sequence:1,serial:1,id:1,queueLength:3,phase:"playing",autoplay:true,positionMs:0,durationMs:1000,
    volume:1,canNext:true,canPrevious:true,catalog:[[work.id,"a.wav","audio","1"],[work.id,"b.wav","audio","2"],[work.id,"a.wav","audio","0"]]};
  const resumed = await liveSession(state);
  expect(resumed?.retireOnSkip).toBe(files[1]);
  expect(nativeHistory(resumed!,false)).toEqual({kind:"oneOff",index:0});
  read.mockResolvedValue({scope:"demo",saved:{track:manual[0],repeatMode:"all",manual}});
  const skipped = await liveSession({...state,index:1});
  expect(skipped).toMatchObject({track:files[2],queue:[files[2],files[0]],queueIndex:0,retained:[1,2]});
  expect(nativeHistory(skipped!,false)).toEqual({kind:"manual"});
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
