import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LibraryMediaItem, LibraryWorkSummary } from "../../../src/shared/types";
import { matchingPlaybackEntry, rememberPlayback, resumeTarget } from "../../../src/renderer/playbackHistory";
import { usePlaybackSession } from "../../../src/renderer/hooks/usePlaybackSession";
import { PlaybackQueue } from "../../../src/renderer/components/PlaybackControls";
import { audioIdentity } from "../../../src/renderer/mobile/nativeQueue";
import { MobileQueueSheet } from "../../../src/renderer/mobile/MobileTransport";

function media(id: string, type: LibraryMediaItem["type"] = "audio"): LibraryMediaItem {
  return {
    id,
    type,
    path: `/library/${id}`,
    relativePath: id,
    url: `file:///library/${id}`,
  };
}

function work(mediaFiles: LibraryMediaItem[]): LibraryWorkSummary {
  return {
    id: "work-1",
    sourceType: "generic_folder",
    externalId: "work-1",
    rjCode: null,
    workKind: "folder",
    language: "ja",
    creator: "测试社团",
    title: "测试作品",
    coverPath: null,
    rootPaths: ["/library/work-1"],
    audioCount: mediaFiles.filter((item) => item.type === "audio").length,
    imageCount: mediaFiles.filter((item) => item.type === "image").length,
    videoCount: mediaFiles.filter((item) => item.type === "video").length,
    hasSubtitles: false,
    progress: 0,
    mediaFiles,
    subtitleFiles: [],
    metadataJson: null,
  };
}

describe("usePlaybackSession", () => {
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it("同编号重名行优先定位准确地址，加入新目录中的第二行时保留原始序号", () => {
    const first = media("01.wav");
    const second = { ...first, path: "/other/01.wav", url: "file:///other/01.wav" };
    expect(resumeTarget(work([first, second]), { ...second })?.track).toBe(second);
    const album = { ...work([first, { ...first }]), sourceType: "kikoeru" as const };
    const fresh = { ...album, mediaFiles: album.mediaFiles.map(row => ({ ...row })) };
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: album, track: first }));
    act(() => result.current.enqueue(fresh, fresh.mediaFiles[1], "next"));
    act(() => result.current.enqueue(fresh, fresh.mediaFiles[1], "next"));
    expect(result.current.session?.queue).toHaveLength(2);
    act(() => result.current.playAt(1));
    expect(result.current.session?.track).toBe(result.current.session?.work.mediaFiles[1]);
  });

  it.each([false, true])("重名同编号的音轨换序后，混合队列不会替换另一首，网关换链 %s", renewed => {
    const a = media("01.wav");
    const b = { ...a, path: "/other/01.wav", url: "file:///other/01.wav" };
    const c = media("03.wav");
    const album = { ...work([a, b]), sourceType: "kikoeru" as const };
    const next = { ...b, url: renewed ? b.url + "?new" : b.url };
    const detail = { ...album, mediaFiles: [next, { ...a }] };
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: album, track: a }));
    act(() => result.current.enqueue({ ...work([c]), id: "other" }, c, "end"));
    const before = result.current.session;
    act(() => result.current.enqueue(detail, detail.mediaFiles[1], "next"));
    expect(result.current.session).toBe(before);
    act(() => result.current.enqueue(detail, detail.mediaFiles[0], "end"));
    const after = result.current.session!;
    expect(after.queue).toEqual([a, c, next]);
    expect(after.webSource ?? after.track).toBe(a);
    expect(audioIdentity(after, 0)).not.toBe(audioIdentity(after, 2));
  });

  it.each(["A", "B"])("混合队列换序时只更新部分链接，保留正在播放的 %s", current => {
    const index = current === "A" ? 0 : 1;
    const a = media("01.wav");
    const b = { ...a, path: "/other/01.wav", url: "file:///other/01.wav" };
    const c = media("03.wav");
    const album = { ...work([a, b]), sourceType: "kikoeru" as const };
    const fresh = { ...album, mediaFiles: [{ ...b, path: b.path + "?2", url: b.url + "?2" }, { ...a }] };
    const { result } = renderHook(() => usePlaybackSession());
    const playing = album.mediaFiles[index];
    act(() => result.current.start({ work: album, track: playing }));
    act(() => result.current.enqueue({ ...work([c]), id: "other" }, c, "end"));
    expect(matchingPlaybackEntry(album, playing, fresh)).toBe(fresh.mediaFiles[1 - index]);
    const before = result.current.session;
    act(() => result.current.enqueue(fresh, fresh.mediaFiles[1 - index], "end"));
    expect(result.current.session).toBe(before);
    act(() => result.current.reconcileWorks([fresh], playing));
    const updated = result.current.session!;
    expect(updated.queue).toEqual([fresh.mediaFiles[1], fresh.mediaFiles[0], c]);
    expect(updated.track).toBe(fresh.mediaFiles[1 - index]);
    expect(updated.webSource).toBe(playing);
  });

  it("只有一份目录里的地址唯一时，同名同编号的两轨仍按原序号区分", () => {
    const a = media("01.wav");
    const b = { ...a, path: "/other/01.wav" };
    const original = { ...work([a, { ...a }]), sourceType: "kikoeru" as const };
    const other = { ...original, mediaFiles: [b, { ...a }] };
    expect(matchingPlaybackEntry(original, a, other)).toBe(b);
    expect(matchingPlaybackEntry(other, other.mediaFiles[1], original)).toBe(original.mediaFiles[1]);
  });

  it.each(["桌面", "移动"])("%s混合队列重排后能看到并读出所属作品，同名同路径也能区分", (device) => {
    const albums = ["夜间列车", "海边的旅店", "海边的旅店"].map((title, i) => ({
      ...work([media("WAV/01.wav")]), id: "local:" + i, title,
    }));
    const { result } = renderHook(() => usePlaybackSession());
    act(() => albums.forEach(album => result.current.enqueue(album, album.mediaFiles[0], "end")));
    const view = () => {
      const { session, queueActions, playAt } = result.current;
      const { queue, queueIndex } = session!;
      return device === "移动"
        ? <MobileQueueSheet inline close={vi.fn()} player={{ queue, queueIndex, queueActions, playing: false, onPlayQueueItem: playAt }} />
        : <PlaybackQueue queue={queue} queueIndex={queueIndex} paused actions={queueActions} onPlay={playAt} />;
    };
    const { rerender } = render(view());
    const second = () => screen.getByRole("button", { name: /^播放队列第 2 项/ });
    expect(screen.getByRole("button", { name: /^播放队列第 1 项/ })).toHaveTextContent("夜间列车");
    expect(second()).toHaveAccessibleName(/本地 1 · 海边的旅店/);
    expect(second()).toHaveTextContent("本地 1 · 海边的旅店");
    fireEvent.keyDown(second(), { key: "ArrowDown", altKey: true });
    rerender(view());
    expect(second()).toHaveAccessibleName(/本地 2 · 海边的旅店/);
    expect(second()).toHaveTextContent("本地 2 · 海边的旅店");
    fireEvent.click(second());
    expect(result.current.session?.work).toBe(albums[2]);
    act(() => {
      result.current.queueActions.remove!(2);
      result.current.queueActions.remove!(0);
    });
    rerender(view());
    expect(result.current.queueActions.workFor).toBeUndefined();
    expect(screen.getByRole("button", { name: /^播放队列第 1 项/ })).not.toHaveTextContent("海边的旅店");
  });

  it.each([
    ["缺失", undefined],
    ["异常", () => { throw new Error(); }],
    ["拒绝", () => Promise.reject(new Error())],
    ["返回重复索引", async () => [0, 0]],
  ] as const)("随机命令%s时只合并同作品的同名不同格式，切歌还原后保持归属", async (_, shuffleQueue) => {
    vi.stubGlobal("dlsitePlayer", { shuffleQueue });
    const current = media("MP3/01.mp3"), alternate = media("WAV/01.wav"), other = media("WAV/01.wav");
    const first = work([current, alternate]);
    const second = { ...work([other]), id: "work-2", sourceType: "kikoeru" as const, rootPaths: ["https://api.asmr-200.com"] };
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: first, track: current }));
    act(() => result.current.enqueue(second, other, "end"));
    await act(async () => result.current.queueActions.shuffle!());
    expect(result.current.session?.queue).toHaveLength(2);
    expect(result.current.session?.queue[0]).toBe(current);
    expect(result.current.session?.queue[1]).toBe(other);
    expect(result.current.queueActions.workFor?.(other)?.label).toContain("ASMR.ONE");
    act(() => result.current.next());
    act(() => result.current.queueActions.restore!());
    expect(result.current.session?.queue).toEqual([current, alternate, other]);
    expect(result.current.session?.queueIndex).toBe(2);
    expect(result.current.session?.work).toBe(second);
  });

  it("混合队列打乱后不显示已隐藏作品的标识，迟到的失败也不能打断主动切歌", async () => {
    const first = work([media("01.mp3"), media("02.mp3")]);
    const video = { ...work([media("01.mp4", "video")]), id: "video", title: null, rjCode: "RJ123456" };
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: first, track: first.mediaFiles[0] }));
    act(() => result.current.enqueue(video, video.mediaFiles[0], "end"));
    const mixed = result.current.session?.queue;
    let reject!: () => void;
    vi.stubGlobal("dlsitePlayer", { shuffleQueue: () => new Promise((_, fail) => { reject = fail; }) });
    act(() => result.current.queueActions.shuffle!());
    act(() => result.current.playAt(1));
    await act(async () => reject());
    expect(result.current.session?.queue).toBe(mixed);
    expect(result.current.session?.track).toBe(first.mediaFiles[1]);
    vi.unstubAllGlobals();
    act(() => result.current.queueActions.shuffle!());
    expect(result.current.queueActions.workFor).toBeUndefined();
    act(() => result.current.queueActions.restore!());
    expect(result.current.queueActions.workFor?.(video.mediaFiles[0])?.label).toBe("RJ123456");
  });

  it("默认队列先按目录再按文件名自然排序，切歌、刷新和续播共用同一顺序", () => {
    const first = media("CD2/2.wav"), second = media("CD2\\10.wav");
    const child = media("CD2/Bonus/1.wav"), last = media("CD10/1.wav");
    const album = work([last, second, child, first]);
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: album, track: first }));
    expect(result.current.session?.queue).toEqual([first, second, child, last]);
    expect(result.current.canPrevious).toBe(false);
    act(() => result.current.next());
    expect(result.current.session?.track).toBe(second);
    expect(album.mediaFiles).toEqual([last, second, child, first]);

    const added = media("CD2/3.wav");
    const renewed = { ...second, url: second.url + "?new" };
    const updated = work([child, added, last, renewed, first]);
    const expected = [first, added, renewed, child, last];
    act(() => result.current.reconcileWorks([updated]));
    expect(result.current.session?.queue).toEqual(expected);
    expect(result.current.session?.track).toBe(renewed);
    expect(result.current.session?.queueIndex).toBe(2);
    act(() => result.current.queueActions.cycleRepeat!());
    rememberPlayback(result.current.session!);
    act(() => result.current.stop());
    const target = resumeTarget(updated)!;
    expect(target).toEqual({ label: "从第 3 轨继续", track: renewed });
    act(() => result.current.start({ work: updated, track: target.track }));
    expect(result.current.session).toMatchObject({ queue: expected, queueIndex: 2, repeatMode: "all" });
    act(() => result.current.next());
    expect(result.current.session?.track).toBe(child);
  });

  it("文件点播替换已有临时队列，刷新和还原不引入子目录，也不覆盖作品的手动顺序", () => {
    const [a, b, child] = ["A/1.wav", "A/2.wav", "A/YES/3.wav"].map(name => media(name));
    const album = work([a, child, b]);
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: album, track: child }));
    act(() => result.current.queueActions.move(2, 0));
    // The player commits legacy history only after a successful start.
    rememberPlayback(result.current.session!);
    act(() => result.current.enqueue({ ...album, id: "other" }, media("other.wav"), "next"));
    act(() => result.current.start({ work: album, track: b, queue: [a, b], fromFileTree: true }));
    expect(result.current.session).toMatchObject({ queue: [a, b], queueIndex: 1, track: b });
    expect(result.current.session?.owners).toBeUndefined();
    act(() => result.current.queueActions.shuffle!());
    const fresh = album.mediaFiles.map(item => ({ ...item, url: item.url + "?new" }));
    const updated = work(fresh);
    act(() => result.current.reconcileWorks([updated]));
    expect(result.current.session?.queue).toEqual([fresh[2], fresh[0]]);
    act(() => result.current.queueActions.restore!());
    expect(result.current.session?.queue).toEqual([fresh[0], fresh[2]]);
    expect(result.current.canNext).toBe(false);
    rememberPlayback(result.current.session!);
    expect(resumeTarget(updated)?.track).toBe(fresh[2]);
    act(() => result.current.start({ work: updated, track: fresh[0] }));
    expect(result.current.session?.queue).toEqual([fresh[1], fresh[0], fresh[2]]);
  });

  it("旧随机顺序不能重新加入已从手动队列移除的曲目", () => {
    const [a,b,c] = ["a.wav","b.wav","c.wav"].map(name => media(name));
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: work([a,b,c]), track: a, saved: {
      track: "0:audio:a.wav", repeatMode: "off",
      manual: ["0:audio:b.wav","0:audio:a.wav"], shuffled: ["0:audio:a.wav","0:audio:c.wav"],
    }}));
    expect(result.current.session?.queue).toEqual([a]);
    act(() => result.current.queueActions.restore!());
    expect(result.current.session).toMatchObject({ queue:[b,a], queueIndex:1, track:a });
  });

  it("从文件夹续播原手动队列排除的音轨，目录刷新和切歌后仍保留原顺序", () => {
    const [a,b,c] = ["a.wav","b.wav","c.wav"].map(name => media(name));
    const album = work([a,b,c]);
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({work:album,track:c,saved:{
      track:"0:audio:c.wav",repeatMode:"all",manual:["0:audio:b.wav","0:audio:a.wav"],
    }}));
    expect(result.current.session).toMatchObject({track:c,queue:[c,b,a],repeatMode:"all"});
    const fresh = album.mediaFiles.map(row => ({...row,url:row.url+"?renewed"}));
    act(() => result.current.reconcileWorks([work(fresh)]));
    act(() => result.current.next());
    expect(result.current.session).toMatchObject({track:fresh[1],queue:[fresh[1],fresh[0]],queueIndex:0});
  });

  it.each([false,true])("临时续播时还原打乱，接着按原手动顺序播放，预先打乱 %s", preShuffled => {
    const [a,b,c] = ["a.wav","b.wav","c.wav"].map(name => media(name));
    const album = work([a,b,c]);
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({work:album,track:c,saved:{
      track:"0:audio:c.wav",repeatMode:"all",manual:["0:audio:b.wav","0:audio:a.wav"],
      shuffled:preShuffled ? ["0:audio:a.wav","0:audio:b.wav"] : undefined,
    }}));
    if (!preShuffled) act(() => result.current.queueActions.shuffle!());
    expect(result.current.session?.beforeShuffle).toEqual([b,a]);
    act(() => result.current.queueActions.restore!());
    expect(result.current.session).toMatchObject({track:c,queue:[c,b,a],retireOnSkip:c});
    act(() => result.current.next());
    expect(result.current.session).toMatchObject({track:b,queue:[b,a],queueIndex:0});
  });

  it("打乱隐藏的视频续播时还原顺序，切歌后仍保留原有视频", () => {
    const a = media("a.wav"), v = media("v.mp4","video");
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({work:work([v,a]),track:v,saved:{
      track:"0:video:v.mp4",repeatMode:"all",shuffled:["0:audio:a.wav"],
    }}));
    act(() => result.current.queueActions.restore!());
    act(() => result.current.next());
    expect(result.current.session).toMatchObject({track:a,queue:[v,a],queueIndex:1});
  });

  it("混合队列换签时刷新非当前作品，移除、切歌再还原仍有有效的当前项", () => {
    const files = (v: number) => ["a.wav","b.wav","c.wav"].map(name => {
      const url = "https://audio.example/" + name + "?v=" + v;
      return {...media(name), type:"audio" as const, path:url, url};
    });
    const old = files(1), next = files(2), last = files(3);
    const album = { ...work(old), sourceType:"kikoeru" as const };
    const d = media("d.wav");
    const other = { ...work([d]), id:"other" };
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work:album, track:old[0] }));
    act(() => result.current.enqueue(other,d,"end"));
    act(() => result.current.queueActions.shuffle!());
    const index = (id: string) => result.current.session!.queue.findIndex(row => row.id === id);
    act(() => result.current.playAt(index(d.id!)));
    const fresh = {...album,mediaFiles:next};
    act(() => result.current.reconcileWorks([fresh]));
    expect(result.current.session?.work).toBe(other);
    expect(result.current.session?.queue[index("b.wav")]).toBe(next[1]);
    expect(result.current.session?.owners?.get(next[1])).toBe(fresh);
    act(() => result.current.enqueue({...album,mediaFiles:last},last[1],"end"));
    expect(result.current.session?.queue).toHaveLength(4);
    act(() => result.current.playAt(index("a.wav")));
    act(() => result.current.reconcileWorks([{...album,mediaFiles:last}]));
    act(() => result.current.queueActions.remove!(index("c.wav")));
    act(() => result.current.playAt(index("b.wav")));
    act(() => result.current.queueActions.restore!());
    const restored = result.current.session!;
    expect(restored.queue).toEqual([last[0],d,last[1]]);
    expect(restored.queue[restored.queueIndex]).toBe(last[1]);
  });

  it.each(["kikoeru", "generic_folder"] as const)("混合队列中从 %s 的新目录点播，保留顺序且不再使用旧地址", (sourceType) => {
    const files = (version: number) => ["a.wav", "b.wav"].map(name => {
      const path = sourceType === "kikoeru" ? `https://audio.test/${name}?v=${version}` : `/Volumes/NAS ${version}/${name}`;
      return { ...media(name), type: "audio" as const, path, url: sourceType === "kikoeru" ? path : "file://" + path };
    });
    const local = media("a.wav");
    const old = { ...work(files(1)), id: "other", sourceType };
    const fresh = { ...old, mediaFiles: files(2) };
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: work([local]), track: local }));
    act(() => result.current.enqueue(old, old.mediaFiles[1], "end"));
    act(() => result.current.enqueue(old, old.mediaFiles[0], "end"));
    act(() => result.current.start({ work: fresh, track: fresh.mediaFiles[1] }));
    expect(result.current.session?.track).toBe(fresh.mediaFiles[1]);
    expect(result.current.session?.work).toBe(fresh);
    expect(result.current.session?.queue).toEqual([local, fresh.mediaFiles[1], fresh.mediaFiles[0]]);
    act(() => result.current.next());
    expect(result.current.session?.track).toBe(fresh.mediaFiles[0]);
  });

  it("损坏的还原队列不会产生负索引，越界与小数索引也不会替换当前项", () => {
    const [a,b] = ["a.wav","b.wav"].map(name => ({ ...media(name), type:"audio" as const }));
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.reconnect({
      work:work([a,b]),queue:[a,b],track:b,queueIndex:1,repeatMode:"off",beforeShuffle:[a],
    }));
    act(() => result.current.queueActions.restore!());
    act(() => result.current.playAt(0.5));
    expect(result.current.session).toMatchObject({queueIndex:1,track:b,queue:[a,b]});
    expect(result.current.queueActions.restore).toBeUndefined();
  });

  it("移除随机队列的全部可见来源时，其他作品被随机隐藏的视频仍在原队列中待播", () => {
    const audio = { ...work([media("1.mp3"), media("2.mp3")]), sourceType: "kikoeru" as const };
    const video = { ...work([media("film.mp4", "video")]), id: "video" };
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: audio, track: audio.mediaFiles[0] }));
    act(() => result.current.enqueue(video, video.mediaFiles[0], "end"));
    act(() => result.current.queueActions.shuffle!());
    expect(result.current.session?.queue).toEqual(audio.mediaFiles);
    act(() => result.current.detachSource(owner => owner.id === audio.id));
    expect(result.current.session).toMatchObject({
      queue: video.mediaFiles, work: video, track: video.mediaFiles[0], queueIndex: 0, waitingForPlay: true,
    });
    expect(result.current.queueActions.restore).toBeUndefined();
  });

  it("移除离线文件只清理指定作品的对应队列项，撤销随机也不会恢复它", () => {
    const a = media("01.mp3"), b = media("01.mp3"), c = media("02.mp3");
    const offline = { ...work([b, c]), id: "local:offline:test" };
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: work([a]), track: a }));
    act(() => result.current.enqueue(offline, b, "next"));
    act(() => result.current.enqueue(offline, c, "end"));
    act(() => result.current.queueActions.shuffle!());
    act(() => result.current.detachSource((owner, track) =>
      owner.id === offline.id && track.relativePath === b.relativePath));
    expect(result.current.session?.queue).toEqual([a, c]);
    expect(Array.from(result.current.session?.owners?.keys() ?? [])).not.toContain(b);
    act(() => result.current.queueActions.restore!());
    expect(result.current.session?.track).toBe(a);
    expect(result.current.session?.queue).toEqual([a, c]);
    act(() => result.current.next());
    expect(result.current.session?.work).toBe(offline);
    expect(result.current.session?.track).toBe(c);
  });

  it("远程源的重名同编号条目按目录序号换签，切换账号只清掉相关队列", () => {
    const files = (v: number) => [0,1].map(i => ({ ...media("a.wav"),path:`https://example/${i}?v=${v}` }));
    const original = files(1),fresh = files(2);
    const album = {...work(original),sourceType:"kikoeru" as const};
    const d = media("d.wav"),local = {...work([d]),id:"second"};
    const {result} = renderHook(() => usePlaybackSession());
    act(() => result.current.start({work:album, track:original[1]}));
    act(() => result.current.queueActions.move(1,0));
    act(() => result.current.enqueue(local,d,"end"));
    act(() => result.current.playAt(2));
    act(() => result.current.reconcileWorks([{...album, mediaFiles:fresh}]));
    expect(result.current.session?.queue).toEqual([fresh[1],fresh[0],d]);
    act(() => result.current.detachSource(w => w.id === album.id));
    expect(result.current.session).toMatchObject({work:local,queue:[d],track:d,queueIndex:0});
    act(() => result.current.detachSource(w => w.id === local.id));
    expect(result.current.session).toBeNull();
  });

  it("删除正在播放的远程文件时仍更新后续曲目的地址", () => {
    const a = media("a.wav"),b = media("b.wav");
    const album = {...work([a,b]),sourceType:"kikoeru" as const};
    const fresh = {...b,path:"https://example/b?v=2",url:"https://example/b?v=2"};
    const {result} = renderHook(() => usePlaybackSession());
    act(() => result.current.start({work:album,track:a}));
    act(() => result.current.reconcileWorks([{...album, mediaFiles:[fresh]}],a));
    expect(result.current.session?.track).toBe(a);
    act(() => result.current.next());
    expect(result.current.session?.track).toBe(fresh);
    expect(result.current.canPrevious).toBe(false);
    expect(result.current.session?.queue).toEqual([fresh]);
  });

  it("移除非当前项时保留正在播放的曲目，释放跨作品引用，撤销随机不会复活已移除项", () => {
    const { result } = renderHook(() => usePlaybackSession());
    const a = media("01.mp3"), b = media("02.mp3"), c = media("03.mp3");
    const first = work([a,b,c]);
    act(() => result.current.start({work:first, track:b}));
    act(() => result.current.queueActions.remove!(1));
    expect(result.current.session?.queue).toEqual([a,b,c]);
    act(() => result.current.queueActions.remove!(0));
    expect(result.current.session).toMatchObject({queue:[b,c],queueIndex:0,track:b});
    const d = media("other.mp3");
    act(() => result.current.enqueue({...work([d]), id:"other"}, d, "next"));
    act(() => result.current.queueActions.shuffle!());
    const index = result.current.session!.queue.findIndex(row => row === d);
    act(() => result.current.queueActions.remove!(index));
    expect(Array.from(result.current.session?.owners?.keys() ?? [])).not.toContain(d);
    act(() => result.current.queueActions.restore!());
    expect(result.current.session).toMatchObject({queue:[b,c],queueIndex:0,track:b});
  });

  it("加入队列不自动播放，跨作品按指定位置移动，切换时使用对应作品", () => {
    const { result } = renderHook(() => usePlaybackSession());
    const a = media("01.wav"), b = media("02.wav"), c = media("03.wav");
    const first = work([a, b, c]);
    const video = { ...media("01.wav", "video"), path: "/other/01.mp4", url: "file:///other/01.mp4" };
    const other = { ...work([video]), id: "work-2" };
    act(() => result.current.enqueue(first, b, "end"));
    expect(result.current.session).toMatchObject({ queue: [b], waitingForPlay: true });
    act(() => result.current.markPlaying());
    act(() => result.current.enqueue(first, a, "end"));
    act(() => result.current.enqueue(first, c, "next"));
    act(() => result.current.enqueue(first, c, "end"));
    expect(result.current.session?.queue).toEqual([b, a, c]);
    act(() => result.current.enqueue(other, video, "next"));
    act(() => result.current.enqueue(first, b, "end"));
    expect(result.current.session?.queue).toEqual([b, video, a, c]);
    expect(result.current.session?.track).toBe(b);
    act(() => result.current.next());
    expect(result.current.session?.work).toBe(other);
    expect(result.current.session?.track).toBe(video);
    const changed = { ...video, url: "file:///other/updated.mp4" };
    act(() => result.current.reconcileWorks([{ ...other, mediaFiles: [changed] }]));
    expect(result.current.session?.queue).toEqual([b, changed, a, c]);
    act(() => result.current.playAt(3));
    expect(result.current.session?.work).toBe(first);
    act(() => result.current.previous());
    expect(result.current.session?.track).toBe(a);
    act(() => result.current.previous());
    expect(result.current.session?.track).toBe(changed);
  });

  it("现有队列的前后移动保留当前项及顺序，取消随机也保留插入结果", () => {
    const { result } = renderHook(() => usePlaybackSession());
    const a = media("a.wav"), b = media("b.wav"), c = media("c.wav");
    const album = work([a, b, c]);
    act(() => result.current.start({ work: album, track: b }));
    act(() => result.current.enqueue(album, a, "next"));
    expect(result.current.session).toMatchObject({ queueIndex: 0, queue: [b, a, c], track: b });
    act(() => result.current.queueActions.shuffle!());
    act(() => result.current.enqueue(album, a, "end"));
    expect(result.current.session?.queue).toEqual([b, c, a]);
    act(() => result.current.queueActions.restore!());
    expect(result.current.session?.queue).toEqual([b, c, a]);
  });


  it("切换作品并重启后按原样恢复随机顺序、当前项、循环模式与随机前手动排序", () => {
    const files = ["01.wav", "02.wav", "03.wav", "01.mp3", "04.wav"].map(name => media(name));
    const album = work(files);
    const first = renderHook(() => usePlaybackSession());
    act(() => first.result.current.start({ work: album, track: files[1] }));
    act(() => first.result.current.queueActions.move(4, 0));
    act(() => first.result.current.queueActions.shuffle!());
    act(() => first.result.current.queueActions.move(0, 2));
    act(() => first.result.current.queueActions.cycleRepeat!());
    const order = first.result.current.session!.queue.map(track => track.relativePath);
    expect(order).toHaveLength(4);
    rememberPlayback(first.result.current.session!);
    const other = { ...album, id: "another" };
    act(() => first.result.current.start({ work: other, track: files[0] }));
    expect(first.result.current.queueActions.restore).toBeUndefined();
    expect(first.result.current.queueActions.repeatMode).toBe("off");
    first.unmount();
    expect(JSON.stringify(localStorage)).not.toContain("/library/");
    const fresh = files.map((file, i) => ({ ...file, id: "new-" + i, path: "/fresh/" + i, url: "https://fresh/" + i }));
    const updated = work(fresh);
    const target = resumeTarget(updated);
    expect(target).toEqual({ label: "从第 3 轨继续", track: fresh[1] });
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: updated, track: target!.track }));
    expect(result.current.session?.queue.map(track => track.relativePath)).toEqual(order);
    expect(result.current.session?.queueIndex).toBe(2);
    expect(result.current.session?.track).toBe(fresh[1]);
    expect(result.current.queueActions.repeatMode).toBe("all");
    act(() => result.current.next());
    expect(result.current.session?.track.relativePath).toBe(order[3]);
    act(() => result.current.queueActions.restore!());
    const manual = [fresh[4], fresh[3], fresh[0], fresh[1], fresh[2]];
    expect(result.current.session?.queue).toEqual(manual);
    rememberPlayback(result.current.session!);
    act(() => result.current.stop());
    act(() => result.current.start({ work: updated, track: fresh[0] }));
    expect(result.current.queueActions.restore).toBeUndefined();
    expect(result.current.session?.queue).toEqual(manual);
    expect(result.current.session?.track).toBe(fresh[0]);
  });

  it("恢复时跳过已删除的文件，当前音轨消失后不再套用旧队列", () => {
    const files = ["A.mp3", "B.mp3", "C.mp3"].map(name => media(name));
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: work(files), track: files[1] }));
    act(() => result.current.queueActions.shuffle!());
    rememberPlayback(result.current.session!);
    act(() => result.current.stop());
    const shorter = work(files.slice(0, 2));
    act(() => result.current.start({ work: shorter, track: resumeTarget(shorter)!.track }));
    expect(result.current.session?.queue).toEqual([files[1], files[0]]);
    act(() => result.current.stop());
    const replaced = work([files[0], files[2]]);
    expect(resumeTarget(replaced)).toBeNull();
    act(() => result.current.start({ work: replaced, track: files[0] }));
    expect(result.current.queueActions.restore).toBeUndefined();
    expect(result.current.session?.queue).toEqual(replaced.mediaFiles);
  });

  it("重复文件名按目录中的实际条目恢复，取消随机后仍跟随新增音轨", () => {
    const first = media("同名.wav");
    const second = { ...first, path: "/other/同名.wav" };
    const files = [first, second, media("03.wav")];
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: work(files), track: second }));
    act(() => result.current.queueActions.shuffle!());
    rememberPlayback(result.current.session!);
    act(() => result.current.stop());
    const updated = work([...files, media("04.wav")]);
    const target = resumeTarget(updated)!;
    expect(target.track).toBe(second);
    act(() => result.current.start({ work: updated, track: target.track }));
    expect(result.current.session?.queue).toHaveLength(3);
    expect(result.current.session?.track).toBe(second);
    act(() => result.current.queueActions.restore!());
    expect(result.current.session?.queue).toEqual([files[2], updated.mediaFiles[3], first, second]);
    expect(result.current.session?.queueIndex).toBe(3);
  });

  it("列表循环沿用去重和手动调整后的顺序，切换循环模式不改变队列", () => {
    const files = ["01.wav", "02.wav", "03.wav", "01.mp3", "02.mp3"].map((name) => media(name));
    const album = work(files);
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: album, track: files[0] }));
    expect(result.current.queueActions.repeatMode).toBe("off");
    act(() => result.current.queueActions.cycleRepeat!());
    act(() => result.current.queueActions.shuffle!());
    act(() => result.current.queueActions.move(0, 2));
    const order = result.current.session!.queue;
    expect(order).toHaveLength(3);
    expect(result.current.queueActions.repeatMode).toBe("all");
    expect(result.current.canNext).toBe(true);
    act(() => result.current.next());
    expect(result.current.session?.track).toBe(order[0]);
    expect(result.current.session?.queue).toBe(order);
    expect(result.current.canPrevious).toBe(true);
    act(() => result.current.previous());
    expect(result.current.session?.track).toBe(files[0]);
    act(() => result.current.queueActions.cycleRepeat!());
    expect(result.current.queueActions.repeatMode).toBe("one");
    act(() => result.current.next());
    expect(result.current.session?.track).toBe(order[0]);
    act(() => result.current.reconcileWorks([album]));
    act(() => result.current.queueActions.restore!());
    expect(result.current.queueActions.repeatMode).toBe("one");
    expect(result.current.session?.track).toBe(order[0]);
    act(() => result.current.queueActions.cycleRepeat!());
    act(() => result.current.playAt(files.length - 1));
    expect(result.current.queueActions.repeatMode).toBe("off");
    expect(result.current.canNext).toBe(false);
  });

  it("循环模式仅保留在当前作品，单条队列不启用切歌", () => {
    const track = media("01.wav");
    const album = work([track]);
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: album, track }));
    act(() => result.current.queueActions.cycleRepeat!());
    act(() => result.current.start({ work: album, track }));
    expect(result.current.queueActions.repeatMode).toBe("all");
    expect(result.current.canPrevious).toBe(false);
    expect(result.current.canNext).toBe(false);
    act(() => result.current.start({ work: { ...album, id: "another-work" }, track }));
    expect(result.current.queueActions.repeatMode).toBe("off");
    act(() => result.current.queueActions.cycleRepeat!());
    act(() => result.current.stop());
    expect(result.current.queueActions.cycleRepeat).toBeUndefined();
    expect(result.current.queueActions.repeatMode).toBe("off");
  });

  it("随机播放优先当前格式，保留不同篇章和独有音轨，按可见顺序切歌", () => {
    const current = media("音声数据/ＷＡＶ/说明.wav");
    const first = media("音声数据/WAV/梅花篇/玩法1.WAV");
    const second = media("音声数据/WAV/方块篇/玩法1.wav");
    const extra = media("音声数据/MP3/特典.mp3");
    const files = [
      media("音声数据/MP3/说明.mp3"), media("音声数据\\mp3版\\梅花篇\\玩法1.mp3"),
      media("音声数据（MP3）/方块篇/玩法1 [MP3].mp3"), current, first, second, extra,
      media("movie.mp4", "video"), media("cover.jpg", "image"),
    ];
    const album = work(files.slice());
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: album, track: current }));
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      act(() => result.current.queueActions.shuffle!());
    } finally {
      random.mockRestore();
    }
    expect(result.current.session?.queue).toEqual([current, second, first, extra]);
    expect(result.current.session?.track).toBe(current);
    expect(result.current.canPrevious).toBe(false);
    act(() => result.current.next());
    expect(result.current.session?.track).toBe(second);
    act(() => result.current.previous());
    expect(result.current.session?.track).toBe(current);
    act(() => result.current.start({ work: album, track: first }));
    expect(result.current.session?.queue).toEqual([current, second, first, extra]);
    expect(result.current.session?.queueIndex).toBe(2);
    act(() => result.current.queueActions.restore!());
    expect(result.current.session?.queue).toEqual([files[0], extra, files[1], second, first, current, files[2], files[7]]);
    expect(result.current.session?.track).toBe(first);
    expect(album.mediaFiles).toEqual(files);
  });

  it("手动调整后可反复打乱，刷新远程地址不会丢失当前顺序或还原顺序", () => {
    const tracks = ["01.wav", "02.wav", "01.mp3", "02.mp3", "03.mp3"].map((name, index) => ({
      ...media(name), path: "https://old/stream/" + index,
    }));
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: work(tracks), track: tracks[3] }));
    act(() => result.current.queueActions.move(3, 0));
    act(() => result.current.queueActions.move(4, 0));
    expect(result.current.session?.queueIndex).toBe(4);
    act(() => result.current.queueActions.shuffle!());
    expect(result.current.session?.queue[0]).toBe(tracks[3]);
    expect(new Set(result.current.session?.queue)).toEqual(new Set(tracks.slice(2)));
    act(() => result.current.queueActions.shuffle!());
    act(() => result.current.queueActions.move(0, 1));
    const order = result.current.session!.queue.map((item) => item.relativePath);
    const refreshed = tracks.map((track, index) => ({ ...track, path: "https://new/" + index, id: "new-" + index }));
    act(() => result.current.reconcileWorks([work(refreshed)]));
    expect(result.current.session?.queue.map((item) => item.relativePath)).toEqual(order);
    expect(result.current.session?.queueIndex).toBe(1);
    expect(result.current.session?.track).toBe(refreshed[3]);
    act(() => result.current.queueActions.restore!());
    expect(result.current.session?.queue).toEqual([refreshed[4], refreshed[1], refreshed[2], refreshed[0], refreshed[3]]);
    expect(result.current.session?.queueIndex).toBe(4);
    expect(result.current.session?.track).toBe(refreshed[3]);
    expect(result.current.canNext).toBe(false);
  });

  it("只有同一音轨的多个版本时仍能还原，换作品后不带入旧队列", () => {
    const tracks = [media("01.mp3"), media("01.wav")];
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: work(tracks), track: tracks[0] }));
    act(() => result.current.queueActions.shuffle!());
    expect(result.current.session?.queue).toEqual([tracks[0]]);
    expect(result.current.queueActions.shuffle).toBeUndefined();
    expect(result.current.queueActions.restore).toBeDefined();
    const video = media("电影.mp4", "video");
    act(() => result.current.start({ work: { ...work([video]), id: "other" }, track: video }));
    expect(result.current.session?.queue).toEqual([video]);
    expect(result.current.queueActions.restore).toBeUndefined();
    expect(result.current.queueActions.shuffle).toBeUndefined();
  });

  it("builds an audio-video queue, excludes images, and moves within its boundaries", () => {
    const first = media("01.mp3");
    const cover = media("cover.jpg", "image");
    const second = media("02.mp4", "video");
    const third = media("03.mp3");
    const currentWork = work([first, cover, second, third]);
    const { result } = renderHook(() => usePlaybackSession());

    act(() => result.current.start({ work: currentWork, track: second }));

    expect(result.current.session).toMatchObject({
      work: currentWork,
      track: second,
      queue: [first, second, third],
      queueIndex: 1,
    });
    expect(result.current.canPrevious).toBe(true);
    expect(result.current.canNext).toBe(true);

    act(() => result.current.previous());
    expect(result.current.session?.track).toBe(first);
    expect(result.current.session?.queueIndex).toBe(0);
    expect(result.current.canPrevious).toBe(false);
    expect(result.current.canNext).toBe(true);

    const firstBoundarySession = result.current.session;
    act(() => result.current.previous());
    expect(result.current.session).toBe(firstBoundarySession);

    act(() => result.current.next());
    expect(result.current.session?.track).toBe(second);
    expect(result.current.session?.queueIndex).toBe(1);

    act(() => result.current.next());
    expect(result.current.session?.track).toBe(third);
    expect(result.current.session?.queueIndex).toBe(2);

    const lastBoundarySession = result.current.session;
    act(() => result.current.next());
    expect(result.current.session).toBe(lastBoundarySession);
  });

  it("ignores attempts to start playback with a non-playable item", () => {
    const first = media("01.mp3");
    const cover = media("cover.jpg", "image");
    const currentWork = work([first, cover]);
    const { result } = renderHook(() => usePlaybackSession());

    act(() => result.current.start({ work: currentWork, track: first }));
    const currentSession = result.current.session;
    act(() => result.current.start({ work: currentWork, track: cover }));

    expect(result.current.session).toBe(currentSession);
    expect(result.current.session?.queue).toEqual([first]);
  });

  it("stops the active media session explicitly", () => {
    const video = media("movie.mp4", "video");
    const currentWork = work([video]);
    const { result } = renderHook(() => usePlaybackSession());

    act(() => result.current.start({ work: currentWork, track: video }));
    expect(result.current.session?.track).toBe(video);

    act(() => result.current.stop());
    expect(result.current.session).toBeNull();
    expect(result.current.canPrevious).toBe(false);
    expect(result.current.canNext).toBe(false);
  });

  it("keeps the queue invariant when the selected track is a cloned item", () => {
    const first = media("01.mp3");
    const queuedSecond = media("02.mp3");
    const selectedClone = { ...queuedSecond };
    const currentWork = work([first, queuedSecond]);
    const { result } = renderHook(() => usePlaybackSession());

    act(() => result.current.start({ work: currentWork, track: selectedClone }));

    expect(result.current.session?.queueIndex).toBe(1);
    expect(result.current.session?.track).toBe(queuedSecond);
    expect(result.current.session?.track).toBe(result.current.session?.queue[1]);
  });

  it("混合队列里相同链接和编号分属多个目录时，点播保留指定目录", () => {
    const first = { ...media("rain.mp3"), relativePath: "A/rain.mp3" };
    const second = { ...first, relativePath: "B/rain.mp3" };
    const album = { ...work([first, second]), sourceType: "kikoeru" as const };
    const other = { ...work([media("local.mp3")]), id: "other" };
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: album, track: first }));
    act(() => result.current.enqueue(other, other.mediaFiles[0], "end"));
    act(() => result.current.playAt(2));
    act(() => result.current.start({ work: album, track: second }));
    expect(result.current.session?.track).toBe(second);
    expect(result.current.session?.queueIndex).toBe(1);
  });

  it.each([true, false])("同一外部编号有多个文件时按实际路径点播（复制条目 %s）", cloned => {
    const first = media("duplicate.mp3");
    const second = { ...media("duplicate.mp3"), path: "/other/duplicate.mp3", url: "file:///other/duplicate.mp3" };
    const currentWork = work([first, second]);
    const { result } = renderHook(() => usePlaybackSession());

    act(() => result.current.start({ work: currentWork, track: cloned ? { ...second } : second }));

    expect(result.current.session?.queueIndex).toBe(1);
    expect(result.current.session?.track).toBe(second);
  });

  it("preserves the active work and queue across page rerenders", () => {
    const first = media("01.mp3");
    const second = media("02.mp3");
    const currentWork = work([first, second]);
    const { result, rerender } = renderHook(
      ({ page }: { page: string }) => ({ page, playback: usePlaybackSession() }),
      { initialProps: { page: "work-detail" } },
    );

    act(() => result.current.playback.start({ work: currentWork, track: first }));
    rerender({ page: "kikoeru-library" });

    expect(result.current.page).toBe("kikoeru-library");
    expect(result.current.playback.session).toMatchObject({
      work: currentWork,
      track: first,
      queue: [first, second],
      queueIndex: 0,
    });
    expect(result.current.playback.canNext).toBe(true);
  });

  it("reconciles the active queue after a NAS mount point changes", () => {
    const oldTrack = media("movie.mp4", "video");
    const currentWork = work([oldTrack]);
    const refreshedTrack = {
      ...oldTrack,
      path: "/Volumes/NAS 1/work-1/movie.mp4",
      url: "file:///Volumes/NAS%201/work-1/movie.mp4",
    };
    const refreshedWork = { ...currentWork, mediaFiles: [refreshedTrack] };
    const { result } = renderHook(() => usePlaybackSession());

    act(() => result.current.start({ work: currentWork, track: oldTrack }));
    act(() => result.current.reconcileWorks([refreshedWork]));

    expect(result.current.session).toEqual(expect.objectContaining({
      work: refreshedWork,
      track: refreshedTrack,
      queue: [refreshedTrack],
      queueIndex: 0,
    }));
  });

  it("ignores invalid direct queue indexes", () => {
    const first = media("01.mp3");
    const currentWork = work([first]);
    const { result } = renderHook(() => usePlaybackSession());

    act(() => result.current.start({ work: currentWork, track: first }));
    const currentSession = result.current.session;
    act(() => result.current.playAt(-1));
    act(() => result.current.playAt(1));

    expect(result.current.session).toBe(currentSession);
  });

  it("keeps an explicitly selected video queue after catalog and history refreshes", () => {
    const first = media("original.mp4", "video");
    const selected = media("translated.mp4", "video");
    const currentWork = work([first, selected]);
    const { result } = renderHook(() => usePlaybackSession());
    act(() => result.current.start({ work: currentWork, track: selected, queue: [selected] }));
    const refreshed = { ...selected, url: "voice-comic://media/test/translated" };
    const refreshedWork = { ...currentWork, mediaFiles: [first, refreshed], lastPlayedAt: "2026-11-08T00:00:00Z" };
    act(() => result.current.reconcileWorks([refreshedWork]));
    expect(result.current.session?.work.mediaFiles).toHaveLength(2);
    expect(result.current.session?.queue).toEqual([refreshed]);
    expect(result.current.session?.track).toBe(refreshed);
    expect(result.current.canNext).toBe(false);
    expect(result.current.canPrevious).toBe(false);
    act(() => result.current.next());
    expect(result.current.session?.track).toBe(refreshed);
  });
});
