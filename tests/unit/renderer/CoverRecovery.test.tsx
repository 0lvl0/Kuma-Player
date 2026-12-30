import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CardArtwork, cardPreview, PlayerCover } from "../../../src/renderer/components/CardArtwork";
import { ArtworkReel } from "../../../src/renderer/components/ArtworkReel";
import { NowPlayingGallery } from "../../../src/renderer/components/NowPlayingGallery";
import { gatewayReady } from "../../../src/renderer/tauri/mediaRecovery";
import type { WorkSummary } from "../../../src/renderer/components/types";

const cover = "http://127.0.0.1:4107/kuma/" + "c".repeat(32) + "/image" + "a".repeat(96) + "/file.jpg";
const delays = [700, 1800, 5000, 15000, 30000];
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const host = (isMobile: boolean) => vi.stubGlobal("dlsitePlayer", {isMobile, isTauri:true, recoverGateway:vi.fn()});

beforeEach(() => {
  vi.useFakeTimers();
  host(false);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([false,true])("主封面按五次间隔重试，耗尽后等到恢复事件，移动端 %s", async mobile => {
  host(mobile);
  const {container} = render(<CardArtwork alt="作品封面" url={cover} eager />);
  await tick(0);
  const image = () => container.querySelector("img");
  for (const delay of delays) {
    fireEvent.error(image()!);
    await tick(delay - 1);
    expect(image()).toBeNull();
    await tick(1);
    expect(image()).toHaveAttribute("src", cardPreview(cover));
  }
  fireEvent.error(image()!);
  await tick(120000);
  expect(image()).toBeNull();
  fireEvent(window, new CustomEvent(gatewayReady, {detail:{restarted:false}}));
  await tick(0);
  await act(async () => { fireEvent.load(image()!); });
  expect(image()).toHaveAttribute("data-artwork","ready");
  expect(vi.getTimerCount()).toBe(0);
});

it("详情页被覆盖时暂停，返回后恢复真实封面，切换作品取消旧计时", async () => {
  host(true);
  const view = (url: string, covered=false) => <div className="mobile-page" inert={covered}>
    <ArtworkReel images={[{url,cover:true}]} index={0} offset={0} move={vi.fn()} detailTitle="作品"/>
  </div>;
  const {container,rerender} = render(view(cover));
  const image = () => container.querySelector(".work-detail-cover")!;
  fireEvent.error(image());
  expect(image()).toHaveAttribute("data-fallback-applied",cover);
  await act(async () => { rerender(view(cover,true)); });
  await tick(60000);
  expect(image()).not.toHaveAttribute("src",cover);
  await act(async () => { rerender(view(cover)); });
  await tick(700);
  expect(image()).toHaveAttribute("src",cover);
  fireEvent.error(image());
  const next = cover.replace("/imagea","/imageb");
  rerender(view(next));
  await tick(60000);
  expect(image()).toHaveAttribute("src",next);
  expect(vi.getTimerCount()).toBe(0);
});

it("桌面播放页和播放栏加载失败后同时恢复主封面，不等待切换前台", async () => {
  const work: WorkSummary = {
    id:"kikoeru:root-1:42", title:"测试", sourceType:"kikoeru", workKind:"folder", language:"ja",
    externalId:"42", rjCode:null, creator:null, coverPath:cover, mediaFiles:[], subtitleFiles:[],
    audioCount:1, imageCount:0, videoCount:0, progress:0, hasSubtitles:false, metadataJson:null,
  };
  const {container} = render(<><NowPlayingGallery work={work}/><PlayerCover url={cover} className="player-cover" fallback="/fallback" /></>);
  const main = () => container.querySelector(".now-playing-gallery-image");
  const bar = () => container.querySelector(".player-cover");
  for (const delay of delays) {
    fireEvent.error(main()!);
    fireEvent.error(bar()!);
    await tick(delay - 1);
    expect(main()).toBeNull();
    expect(bar()).toHaveAttribute("src","/fallback");
    await tick(1);
    expect(main()).toHaveAttribute("src",cover);
    expect(bar()).toHaveAttribute("src",cover);
  }
  fireEvent.error(main()!);
  fireEvent.error(bar()!);
  await tick(60000);
  expect(main()).toBeNull();
  expect(bar()).toHaveAttribute("src","/fallback");
  expect(vi.getTimerCount()).toBe(0);
});
