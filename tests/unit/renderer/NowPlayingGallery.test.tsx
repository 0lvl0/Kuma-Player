import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NowPlayingGallery } from "../../../src/renderer/components/NowPlayingGallery";
import { gallerySwipeRouter, type GallerySwipe } from "../../../src/renderer/hooks/reelGesture";
import type { WorkSummary } from "../../../src/renderer/components/types";
import type { LibraryMediaItem } from "../../../src/shared/types";

const cover = "https://example.test/cover.png?signature=cover&size=large";
const first = "https://example.test/image.png?signature=first&size=large";
const second = "https://example.test/image.png?signature=second&size=large";
const image = (url: string): LibraryMediaItem => ({ type: "image", url, path: url, relativePath: "image.png" });
const work: WorkSummary = {
  id: "generic_folder:gallery", sourceType: "generic_folder", externalId: "gallery", rjCode: null,
  workKind: "folder", language: "zh", creator: "测试作者", title: "测试图片作品", coverPath: cover,
  audioCount: 1, imageCount: 3, videoCount: 0, hasSubtitles: false, progress: 0,
  mediaFiles: [image(first), image(second)], subtitleFiles: [], metadataJson: null,
};
const gallery = () => screen.getByRole("region", { name: "作品图片浏览器" });
const mainImage = () => gallery().querySelector<HTMLImageElement>(".now-playing-gallery-image:not([aria-hidden])");
const next = () => fireEvent.click(screen.getByRole("button", { name: "下一张图片" }));
const previous = () => fireEvent.click(screen.getByRole("button", { name: "上一张图片" }));
const thumbnail = (index: number) => screen.getByRole("button", { name: `查看第 ${index} 张图片` });
const swipe = (deltaX: number, timeStamp: number, deltaMode = 0) => {
  const event = new WheelEvent("wheel", { bubbles: true, deltaX, deltaMode });
  Object.defineProperty(event, "timeStamp", { value: timeStamp });
  fireEvent(mainImage()!, event);
};

afterEach(cleanup);

describe("播放页左右切图与音轨名", () => {
  const track = "Disc 01/02 雨后的森林.FLAC";
  const outgoing = () => gallery().querySelector<HTMLImageElement>(".now-playing-gallery-image[data-outgoing]");
  const load = () => fireEvent.load(mainImage()!);
  function setup(tauri = true, reduce = false, album = work) {
    vi.stubGlobal("dlsitePlayer", tauri ? { isTauri: true } : {});
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduce && query === "(prefers-reduced-motion: reduce)" }));
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      clearRect: vi.fn(), drawImage, filter: "none",
    } as unknown as CanvasRenderingContext2D);
    const view = render(<NowPlayingGallery work={album} trackName={track} />);
    load();
    return { drawImage, ...view };
  }
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("背景解码失败时仍能显示和切换原图", () => {
    const {drawImage}=setup();
    drawImage.mockImplementationOnce(() => { throw new DOMException("discarded","InvalidStateError"); });
    fireEvent.click(screen.getByRole("button",{name:"下一张图片"}));
    expect(() => load()).not.toThrow();
    expect(mainImage()).toBeTruthy();
    expect(drawImage).toHaveBeenCalledTimes(2);
  });

  it("Tauri 缩略图条请求小图，主图保留原始文件和签名", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const base = "http://127.0.0.1:4472/kuma/" + "c".repeat(32) + "/image" + "d".repeat(96) + "/";
    render(<NowPlayingGallery work={{ ...work, coverPath: base + "file.bin" }} />);
    expect(mainImage()).toHaveAttribute("src", base + "file.bin");
    expect(thumbnail(1).querySelector("img")).toHaveAttribute("src", base + "preview.jpg");
    expect(thumbnail(2).querySelector("img")).toHaveAttribute("src", first);
  });

  it("封面和图册缩略图分别等解码完成后淡入，选图和切歌不重置已加载的图片", async () => {
    const { rerender } = setup();
    const coverImage = thumbnail(1).querySelector("img")!;
    const photo = thumbnail(2).querySelector("img")!;
    let finish!: () => void;
    photo.decode = () => new Promise<void>(resolve => { finish = resolve; });
    fireEvent.load(photo);
    expect(photo).toHaveAttribute("data-artwork", "loading");
    expect(coverImage).toHaveAttribute("data-artwork", "loading");
    await act(async () => { fireEvent.load(coverImage); });
    expect(coverImage).toHaveAttribute("data-artwork", "ready");
    expect(photo).toHaveAttribute("data-artwork", "loading");
    await act(async () => { finish(); });
    expect(photo).toHaveAttribute("data-artwork", "ready");
    fireEvent.click(thumbnail(2));
    rerender(<NowPlayingGallery work={work} trackName="下一首.wav" />);
    expect(thumbnail(2).querySelector("img")).toBe(photo);
    expect(photo).toHaveAttribute("data-artwork", "ready");
    expect(thumbnail(3).querySelector("img")).toHaveAttribute("data-artwork", "loading");
  });

  it("本机同一文件同时作为封面和图集项时只翻一页，不合并其他作品的同名图", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const prefix = "http://127.0.0.1:4700/kuma/" + "e".repeat(32) + "/";
    const path = "c".repeat(64) + "/file.jpg";
    const card = prefix + "00000000000000011" + path;
    const alias = prefix + "00000000000000010" + path;
    const other = prefix + "00000000000000020" + path;
    render(<NowPlayingGallery work={{ ...work, sourceType: "local", coverPath: card,
      mediaFiles: [image(alias), image(first), image(other)] }} />);
    expect(mainImage()).toHaveAttribute("src", card);
    expect(thumbnail(2).querySelector("img")).toHaveAttribute("src", first);
    expect(thumbnail(3).querySelector("img")).toHaveAttribute("src", other.replace("file.jpg", "preview.jpg"));
    expect(screen.queryByRole("button", { name: "查看第 4 张图片" })).toBeNull();
  });

  it("Tauri 在图片与缩略图之间显示音轨名和计数，切换音轨保留选图，单图也有标题", () => {
    const { rerender } = setup();
    const row = gallery().querySelector(".now-playing-gallery-controls")!;
    expect(row.previousElementSibling).toHaveClass("now-playing-gallery-stage");
    expect(row.nextElementSibling).toHaveClass("now-playing-gallery-thumbnails");
    expect(row).toContainElement(screen.getByTitle(track));
    expect(screen.getByTitle(track)).toHaveTextContent(/^02 雨后的森林$/);
    expect(row).toContainElement(screen.getByLabelText("图片位置"));
    next();
    load();
    const selected = mainImage();
    const other = "Disc 02\\新章节.wav";
    rerender(<NowPlayingGallery work={work} trackName={other} />);
    expect(screen.getByTitle(other)).toHaveTextContent(/^新章节$/);
    expect(mainImage()).toBe(selected);
    rerender(<NowPlayingGallery work={{ ...work, mediaFiles: [] }} trackName={track} />);
    expect(screen.getByTitle(track).parentElement).toHaveClass("now-playing-gallery-controls");
    expect(screen.queryByRole("group", { name: "作品图片缩略图" })).toBeNull();
  });

  it("按钮、键盘、触控板、拖动与缩略图保留切换方向，包含首尾循环", () => {
    vi.useFakeTimers();
    setup();
    const art = mainImage()!.parentElement!;
    art.setPointerCapture = vi.fn();
    const drag = (dx: number) => {
      for (const [type, clientX] of [["pointerdown", 100], ["pointerup", 100 + dx]] as const) {
        fireEvent(art, Object.assign(new MouseEvent(type, { bubbles: true, clientX }), { pointerId: 1, isPrimary: true }));
      }
    };
    const check = (go: () => unknown, url: string, direction: "next" | "previous") => {
      const before = mainImage();
      go();
      expect(mainImage()).toHaveAttribute("src", url);
      expect(mainImage()).toHaveAttribute("data-slide", direction);
      expect(outgoing()).toBe(before);
      expect(outgoing()).toHaveAttribute("aria-hidden", "true");
      load();
      expect(mainImage()).toHaveAttribute("data-slide", direction);
      expect(outgoing()).toHaveAttribute("data-slide", direction);
      expect(mainImage()).toHaveAttribute("data-ready");
      act(() => vi.advanceTimersByTime(320));
      expect(outgoing()).toBeNull();
      expect(mainImage()).not.toHaveAttribute("data-slide");
    };
    check(previous, second, "previous");
    check(next, cover, "next");
    check(() => swipe(70, 100), first, "next");
    check(() => swipe(-70, 200), cover, "previous");
    check(() => drag(-80), first, "next");
    check(() => drag(80), cover, "previous");
    check(() => fireEvent.keyDown(gallery(), { key: "End" }), second, "next");
    check(() => fireEvent.keyDown(gallery(), { key: "ArrowLeft" }), first, "previous");
    check(() => fireEvent.keyDown(gallery(), { key: "ArrowRight" }), second, "next");
    check(() => fireEvent.keyDown(gallery(), { key: "Home" }), cover, "previous");
    check(() => fireEvent.click(thumbnail(3)), second, "next");
    check(() => fireEvent.click(thumbnail(1)), cover, "previous");
  });

  function reelDrag() {
    const art = mainImage()!.parentElement!;
    art.setPointerCapture = vi.fn();
    vi.spyOn(art, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 300));
    function pointer(type: string, clientX: number, timeStamp: number, button = 0) {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button });
      Object.defineProperty(event, "timeStamp", { value: timeStamp });
      return fireEvent(art, Object.assign(event, { pointerId: 1, isPrimary: true }));
    }
    return { art, pointer, shift: () => parseFloat(art.style.getPropertyValue("--reel-shift")) };
  }

  it("慢拖松手延续末速且不重排正在移动的两张图片", () => {
    vi.useFakeTimers();
    setup();
    const { pointer, shift, art } = reelDrag();
    const old = mainImage()!;
    pointer("pointerdown", 280, 10);
    pointer("pointermove", 130, 250);
    pointer("pointermove", 120, 266);
    const incoming = art.querySelector<HTMLImageElement>("img[aria-hidden]:not([hidden])")!;
    const order = old.compareDocumentPosition(incoming);
    pointer("pointerup", 120, 270);
    expect(mainImage()).toBe(incoming);
    expect(old.compareDocumentPosition(incoming)).toBe(order);
    expect(shift()).toBeCloseTo(60);
    act(() => vi.advanceTimersByTime(16));
    const step = (60 - shift()) * 4;
    expect(step).toBeGreaterThan(8);
    expect(step).toBeLessThan(18);
    act(() => vi.advanceTimersByTime(300));
    expect(shift()).toBe(0);
  });

  it("Mac 触控板从第一段开始跟手，反向、取消、惯性和连续翻慢图都保持同一目标", () => {
    vi.useFakeTimers();
    setup();
    const { art, shift } = reelDrag();
    const route = gallerySwipeRouter();
    const send = (mode: GallerySwipe[3], x: number) => act(() => route([60, 80, x, mode]));
    const hit = vi.fn((): Element | null => art);
    const original = document.elementFromPoint;
    document.elementFromPoint = hit;
    try {
      send("start", 4);
      expect(shift()).toBe(-1);
      hit.mockReturnValue(null);
      send("move", 160);
      expect(shift()).toBe(-40);
      send("move", -80);
      expect(shift()).toBe(20);
      send("cancel", -80);
      act(() => vi.advanceTimersByTime(320));
      expect(shift()).toBe(0);
      expect(hit).toHaveBeenCalledOnce();
      expect(hit).toHaveBeenCalledWith(60, window.innerHeight - 80);
      hit.mockReturnValue(gallery().querySelector(".now-playing-gallery-next"));
      send("start", 18);
      send("end", 18);
      act(() => vi.advanceTimersByTime(320));
      expect(mainImage()).toHaveAttribute("src", cover);
      send("start", 12);
      send("move", 200);
      expect(shift()).toBe(-50);
      send("end", 200);
      expect(mainImage()).toHaveAttribute("src", first);
      expect(shift()).toBe(50);
      act(() => vi.advanceTimersByTime(70));
      const interrupted = shift();
      send("start", 40);
      expect(shift()).toBeCloseTo(interrupted - 10);
      send("move", 900);
      send("end", 900);
      send("move", 1000);
      act(() => vi.advanceTimersByTime(320));
      expect(shift()).toBe(0);
      expect(mainImage()).toHaveAttribute("src", second);
      expect(mainImage()).not.toHaveAttribute("data-ready");
      send("start", -160);
      fireEvent(window, new Event("blur"));
      send("end", -200);
      act(() => vi.advanceTimersByTime(320));
      expect(shift()).toBe(0);
      expect(mainImage()).toHaveAttribute("src", second);
      send(2, 1);
      expect(mainImage()).toHaveAttribute("src", cover);
    } finally {
      document.elementFromPoint = original;
    }
  });

  it("按住就阻止选字，拖到一半能看到邻图，反向跨过首图后从当前位置吸附", () => {
    vi.useFakeTimers();
    const { drawImage } = setup();
    const { pointer, shift, art } = reelDrag();
    expect(pointer("pointerdown", 200, 0, 2)).toBe(true);
    expect(art.setPointerCapture).not.toHaveBeenCalled();
    expect(pointer("pointerdown", 200, 10)).toBe(false);
    pointer("pointermove", 0, 100);
    expect(shift()).toBe(-50);
    expect(art.querySelector('img[aria-hidden]:not([hidden])')).toHaveAttribute("src", first);
    pointer("pointermove", 200, 190);
    expect(shift()).toBe(0);
    pointer("pointermove", 360, 240);
    expect(shift()).toBe(40);
    const preview = art.querySelector('img[aria-hidden]:not([hidden])')!;
    expect(preview).toHaveAttribute("src", second);
    fireEvent.load(preview);
    expect(drawImage).toHaveBeenCalledTimes(1);
    pointer("pointerup", 360, 290);
    expect(mainImage()).toBe(preview);
    expect(shift()).toBe(-60);
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(thumbnail(3)).toHaveAttribute("aria-current", "true");
    act(() => vi.advanceTimersByTime(330));
    expect(shift()).toBe(0);
    expect(art.querySelectorAll("img:not([hidden])")).toHaveLength(1);
    expect(art.querySelectorAll("img[hidden]")).toHaveLength(2);
  });

  it("慢短拖、取消和窗口失焦归位，轻甩会翻页，动画途中可接着拖", () => {
    vi.useFakeTimers();
    setup();
    const { pointer, shift, art } = reelDrag();
    for (const end of ["pointerup", "pointercancel", "lostpointercapture", "blur"]) {
      pointer("pointerdown", 200, 1);
      pointer("pointermove", 140, 300);
      if (end === "blur") fireEvent(window, new Event("blur"));
      else pointer(end, 140, 310);
      act(() => vi.advanceTimersByTime(350));
      expect(shift()).toBe(0);
      expect(mainImage()).toHaveAttribute("src", cover);
    }
    pointer("pointerdown", 200, 400);
    pointer("pointermove", 140, 445);
    fireEvent.load(art.querySelector('img[aria-hidden]:not([hidden])')!);
    pointer("pointerup", 140, 450);
    expect(mainImage()).toHaveAttribute("src", first);
    act(() => vi.advanceTimersByTime(75));
    const moving = shift();
    expect(moving).toBeGreaterThan(0);
    expect(moving).toBeLessThan(85);
    pointer("pointerdown", 140, 525);
    pointer("pointermove", 180, 550);
    expect(shift()).toBeCloseTo(moving + 10);
    pointer("pointerup", 180, 555);
    act(() => vi.advanceTimersByTime(350));
    expect(mainImage()).toHaveAttribute("src", cover);
    expect(shift()).toBe(0);
  });

  it("两张图持续拖过整页后仍然相连，跨两页回到同一张", () => {
    vi.useFakeTimers();
    setup().rerender(<NowPlayingGallery work={{ ...work, mediaFiles: [image(first)] }} />);
    const { pointer, shift, art } = reelDrag();
    pointer("pointerdown", 0, 0);
    pointer("pointermove", 520, 200);
    expect(shift()).toBe(130);
    expect(art.querySelectorAll("img")).toHaveLength(2);
    expect(mainImage()!.style.transform).toContain("-200%");
    pointer("pointermove", 730, 340);
    pointer("pointerup", 730, 360);
    act(() => vi.advanceTimersByTime(350));
    expect(mainImage()).toHaveAttribute("src", cover);
    expect(shift()).toBe(0);
  });

  it("播放页单击任意大图进入全屏，保留原节点和选图，拖动后的合成点击不会误关", () => {
    vi.useFakeTimers();
    setup();
    next();
    load();
    act(() => vi.advanceTimersByTime(320));
    const photo = mainImage()!;
    const { art, pointer, shift } = reelDrag();
    fireEvent.click(photo);
    const viewer = screen.getByRole("dialog", { name: "全屏查看图片" });
    expect(viewer).toContainElement(photo);
    expect(mainImage()).toBe(photo);
    const other = art.querySelector<HTMLImageElement>(`img[src="${second}"]`)!;
    fireEvent.load(other);
    pointer("pointerdown", 300, 0);
    pointer("pointermove", 100, 100);
    expect(shift()).toBe(-50);
    pointer("pointerup", 100, 150);
    fireEvent.click(art);
    expect(viewer).toHaveAttribute("aria-modal", "true");
    expect(mainImage()).toBe(other);
    expect(mainImage()).toHaveAttribute("data-slide", "next");
    act(() => vi.advanceTimersByTime(64));
    expect(shift()).toBeGreaterThan(0);
    expect(shift()).toBeLessThan(50);
    act(() => vi.advanceTimersByTime(320));
    expect(shift()).toBe(0);
    fireEvent.click(other);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(thumbnail(3)).toHaveAttribute("aria-current", "true");
    expect(gallery()).toHaveFocus();
    pointer("pointerdown", 100, 200);
    pointer("pointerup", 190, 250);
    fireEvent.click(art);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("单张播放封面也能点开放大，Esc 只退出看图", () => {
    setup().rerender(<NowPlayingGallery work={{ ...work, mediaFiles: [] }} />);
    fireEvent.click(mainImage()!);
    const viewer = screen.getByRole("dialog");
    expect(viewer).toHaveFocus();
    expect(viewer.querySelector("button, .work-detail-cover-position")).toBeNull();
    const onKey = vi.fn();
    document.addEventListener("keydown", onKey);
    try {
      fireEvent.keyDown(viewer, { key: "ArrowRight" });
      fireEvent.keyDown(viewer, { key: "Escape" });
      expect(onKey).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally { document.removeEventListener("keydown", onKey); }
  });

  it("播放页全屏翻页时立即显示页码，连翻重新计时，迟到的图片不重启计时", () => {
    vi.useFakeTimers();
    setup();
    fireEvent.click(mainImage()!);
    const viewer = screen.getByRole("dialog");
    const counter = () => viewer.querySelector(".work-detail-cover-position")!;
    expect(viewer.querySelector("button")).toBeNull();
    expect(counter()).toHaveAttribute("aria-hidden", "true");
    swipe(1, 100, 2);
    expect(counter()).toHaveTextContent("2 / 3");
    expect(counter()).not.toHaveAttribute("aria-hidden");
    act(() => vi.advanceTimersByTime(1100));
    fireEvent.keyDown(viewer, { key: "ArrowRight" });
    act(() => vi.advanceTimersByTime(800));
    load();
    expect(counter()).toHaveTextContent("3 / 3");
    expect(counter()).not.toHaveAttribute("aria-hidden");
    act(() => vi.advanceTimersByTime(701));
    expect(counter()).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(viewer);
    expect(screen.getByLabelText("图片位置")).toHaveTextContent("3 / 3");
    fireEvent.click(mainImage()!);
    expect(counter()).toHaveAttribute("aria-hidden", "true");
  });

  it("取消拖动不吞掉下一次点击，慢图解码期间先完成滑动，解码后不再滑动", async () => {
    vi.useFakeTimers();
    setup();
    const { art, pointer, shift } = reelDrag();
    pointer("pointerdown", 100, 0);
    pointer("pointermove", 250, 80);
    pointer("pointercancel", 250, 100);
    act(() => vi.advanceTimersByTime(320));
    fireEvent.click(mainImage()!);
    expect(screen.getByRole("dialog")).toBeVisible();
    pointer("pointerdown", 320, 500);
    pointer("pointermove", 100, 600);
    expect(shift()).toBeCloseTo(-55);
    pointer("pointerup", 100, 630);
    fireEvent.click(art);
    expect(outgoing()).toHaveAttribute("src", cover);
    let finish!: () => void;
    mainImage()!.decode = () => new Promise(resolve => { finish = resolve; });
    load();
    expect(mainImage()).toHaveAttribute("data-slide", "next");
    expect(shift()).toBeCloseTo(45);
    act(() => vi.advanceTimersByTime(320));
    expect(shift()).toBe(0);
    expect(mainImage()).not.toHaveAttribute("data-ready");
    expect(outgoing()).toBeNull();
    await act(async () => finish());
    expect(mainImage()).toHaveAttribute("data-ready");
    expect(mainImage()).not.toHaveAttribute("data-slide");
    expect(shift()).toBe(0);
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("自定义图片菜单可切图、隐藏缩略图，Esc 回到图库", () => {
    setup();
    expect(fireEvent.contextMenu(mainImage()!)).toBe(false);
    const menu = screen.getByRole("menu", { name: "图片浏览" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    const forward = within(menu).getByRole("menuitem", { name: "下一张图片" });
    expect(forward).toHaveFocus();
    fireEvent.click(forward);
    expect(mainImage()).toHaveAttribute("src", first);
    expect(menu).not.toBeInTheDocument();
    fireEvent.contextMenu(gallery());
    fireEvent.click(screen.getByRole("menuitem", { name: "隐藏缩略图" }));
    expect(screen.queryByLabelText("作品图片缩略图")).toBeNull();
    fireEvent.contextMenu(gallery());
    expect(fireEvent.keyDown(window, { key: "Escape" })).toBe(false);
    expect(gallery()).toHaveFocus();
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(gallery());
    fireEvent.click(screen.getByRole("menuitem", { name: "显示缩略图" }));
    expect(thumbnail(2)).toHaveAttribute("aria-current", "true");
  });

  it("连续点击和快速反向复用相邻图片，过期加载不改变虚化背景", () => {
    vi.useFakeTimers();
    const { drawImage } = setup();
    const initial = mainImage()!;
    next();
    const stale = mainImage()!;
    next();
    const target = mainImage()!;
    expect(stale).toHaveAttribute("data-outgoing");
    expect(stale.style.transform).toContain("-100%");
    expect(initial.style.transform).toContain("-200%");
    expect(initial).toHaveAttribute("data-outgoing");
    fireEvent.load(stale);
    expect(drawImage).toHaveBeenCalledTimes(1);
    load();
    expect(drawImage).toHaveBeenLastCalledWith(target, -3, -2, 30, 20);
    act(() => vi.advanceTimersByTime(90));
    next();
    expect(mainImage()).toBe(initial);
    expect(mainImage()).toHaveAttribute("data-slide", "next");
    expect(target).toHaveAttribute("data-outgoing");
    expect(target.style.transform).toContain("-100%");
    previous();
    expect(mainImage()).toBe(target);
    expect(mainImage()).toHaveAttribute("data-slide", "previous");
    expect(drawImage.mock.calls.map(([image]) => image)).toEqual([initial, target, initial, target]);
    expect(gallery().querySelectorAll(".now-playing-gallery-image")).toHaveLength(3);
    act(() => vi.advanceTimersByTime(400));
    expect(outgoing()).toBeNull();
    expect(mainImage()).toBe(target);
  });

  it("跨缩略图跳选时再翻页，滑出中的画面不会被自然顺序的邻图替换", () => {
    vi.useFakeTimers();
    setup().rerender(<NowPlayingGallery work={{ ...work, mediaFiles: [first, second, "4.jpg", "5.jpg"].map(image) }} />);
    const initial = mainImage()!;
    fireEvent.click(thumbnail(4));
    act(() => vi.advanceTimersByTime(48));
    next();
    expect(initial).toHaveAttribute("data-outgoing");
    expect(initial.style.transform).toContain("-200%");
    act(() => vi.advanceTimersByTime(320));
    expect(mainImage()).toHaveAttribute("src", "5.jpg");
    expect(initial).toHaveAttribute("hidden");
  });

  it("播放页大图按解码尺寸回收，优先保留最近回看的原图，预读不挤掉已看页", () => {
    // Each 4096 × 4096 image needs 64 MiB, leaving room for two extra photos.
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(4096);
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(4096);
    setup(true, true, { ...work, mediaFiles: Array.from({ length: 11 }, (_, i) => image(`${i + 1}.jpg`)) });
    const reel = mainImage()!.parentElement!;
    const seen = [mainImage()!];
    expect(reel.querySelectorAll("img")).toHaveLength(3);
    for (let i = 1; i <= 3; i++) {
      next();
      load();
      seen.push(mainImage()!);
    }
    const preload = reel.querySelector('img[src="4.jpg"]')!;
    fireEvent.load(preload);
    expect(reel.querySelectorAll("img")).toHaveLength(5);
    fireEvent.click(thumbnail(2));
    expect(mainImage()).toBe(seen[1]);
    expect(mainImage()).toHaveAttribute("data-ready");
    fireEvent.click(thumbnail(8));
    expect(preload).not.toBeInTheDocument();
    expect(seen[0]).not.toBeInTheDocument();
    expect(seen[2]).not.toBeInTheDocument();
    expect(seen[1]).toHaveAttribute("hidden");
    expect(seen[3]).toHaveAttribute("hidden");
    expect(reel.querySelectorAll("img")).toHaveLength(5);
    load();
    fireEvent.click(thumbnail(4));
    expect(mainImage()).toBe(seen[3]);
    expect(mainImage()).toHaveAttribute("data-ready");
  });

  it("小图也只保留 16 张额外原图，失败页恢复后不会自行重新请求", () => {
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(320);
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(240);
    setup(true, true, { ...work, mediaFiles: Array.from({ length: 30 }, (_, i) => image(`${i + 1}.jpg`)) });
    const reel = mainImage()!.parentElement!;
    const oldest = mainImage();
    for (let i = 1; i <= 20; i++) {
      fireEvent.keyDown(reel, { key: "ArrowRight" });
      load();
    }
    expect(oldest).not.toBeInTheDocument();
    expect(reel.querySelectorAll("img")).toHaveLength(19);
    expect(reel.querySelector('img[src="3.jpg"]')).toHaveAttribute("data-ready");
    fireEvent.error(mainImage()!);
    fireEvent.click(thumbnail(1));
    fireEvent(window, new Event("online"));
    expect(reel.querySelector('img[src="20.jpg"]')).toBeNull();
  });

  it("相邻图预载失败不影响首次翻入时重试", () => {
    setup();
    const neighbour = gallery().querySelector<HTMLImageElement>(`.gallery-reel img[src="${first}"]`)!;
    fireEvent.error(neighbour);
    expect(neighbour).toHaveAttribute("data-preload-failed");
    next();
    expect(mainImage()).toBe(neighbour);
    expect(neighbour).not.toHaveAttribute("data-preload-failed");
    load();
    expect(neighbour).toHaveAttribute("data-ready");
    expect(screen.queryByText("图片加载失败")).toBeNull();
  });

  it("Tauri 加载失败显示提示并移除旧背景，之后可以继续翻页", () => {
    vi.useFakeTimers();
    setup();
    next();
    fireEvent.error(mainImage()!);
    expect(screen.getByText("图片加载失败")).toBeVisible();
    act(() => vi.advanceTimersByTime(320));
    expect(outgoing()).toBeNull();
    expect(gallery().querySelector(".now-playing-backdrop")).toBeNull();
    next();
    load();
    expect(mainImage()).toHaveAttribute("src", second);
    expect(gallery().querySelector(".now-playing-backdrop")).toBeInTheDocument();
    previous();
    expect(screen.getByText("图片加载失败")).toBeVisible();
  });

  it("减少动态效果时加载成功便直接切换", () => {
    const { drawImage } = setup(true, true);
    const coverImage = mainImage()!;
    Object.defineProperties(coverImage, { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } });
    const reel = coverImage.parentElement!;
    reel.animate = vi.fn();
    fireEvent.click(coverImage);
    expect(screen.getByRole("dialog")).toContainElement(coverImage);
    fireEvent.click(coverImage);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(reel.animate).not.toHaveBeenCalled();
    next();
    load();
    expect(mainImage()).toHaveAttribute("src", first);
    expect(mainImage()).not.toHaveAttribute("data-slide");
    expect(outgoing()).toBeNull();
    expect(drawImage).toHaveBeenCalledTimes(2);
  });
});

describe("NowPlayingGallery", () => {
  it("starts with the cover, deduplicates exact URLs and preserves image order and signed queries", () => {
    render(<NowPlayingGallery work={{ ...work, mediaFiles: [
      image(first), image(cover), { ...image("https://example.test/audio.wav"), type: "audio" },
      image(first), image(second),
    ] }} />);
    expect(mainImage()).toHaveAttribute("src", cover);
    expect(mainImage()).toHaveAttribute("alt", "作品封面");
    expect(screen.getByLabelText("图片位置")).toHaveTextContent("1 / 3");
    const thumbnails = within(screen.getByRole("group", { name: "作品图片缩略图" })).getAllByRole("button");
    expect(thumbnails.map((button) => button.querySelector("img")!.getAttribute("src"))).toEqual([cover, first, second]);
    expect(thumbnails.every((button) => button.querySelector("img")!.loading === "lazy"
      || button.querySelector("img")!.getAttribute("loading") === "lazy")).toBe(true);
    expect(thumbnail(1)).toHaveAttribute("aria-current", "true");
  });

  it("loops in both directions and selects thumbnails with a single current image", () => {
    render(<NowPlayingGallery work={work} />);
    previous();
    expect(mainImage()).toHaveAttribute("src", second);
    next();
    expect(mainImage()).toHaveAttribute("src", cover);
    next();
    expect(mainImage()).toHaveAttribute("src", first);
    next(); next();
    expect(mainImage()).toHaveAttribute("src", cover);
    fireEvent.click(thumbnail(2));
    expect(mainImage()).toHaveAttribute("src", first);
    expect(screen.getByLabelText("正在播放图片")).toContainElement(mainImage());
    expect(thumbnail(2)).toHaveAttribute("aria-current", "true");
    expect(gallery().querySelectorAll('[aria-current="true"]')).toHaveLength(1);
  });

  it("wraps once per horizontal trackpad gesture without taking over zoom, vertical scrolling or thumbnails", () => {
    render(<NowPlayingGallery work={work} />);
    const art = mainImage()!.parentElement!;
    fireEvent.wheel(art, { deltaX: 70, deltaY: 110 });
    fireEvent.wheel(art, { deltaX: 100, ctrlKey: true });
    fireEvent.wheel(thumbnail(1), { deltaX: 100 });
    expect(mainImage()).toHaveAttribute("src", cover);
    swipe(-20, 10);
    expect(mainImage()).toHaveAttribute("src", cover);
    swipe(-35, 30);
    swipe(-90, 60);
    expect(mainImage()).toHaveAttribute("src", second);
    expect(thumbnail(3)).toHaveAttribute("aria-current", "true");
    swipe(90, 80);
    expect(mainImage()).toHaveAttribute("src", cover);
    swipe(90, 400);
    expect(mainImage()).toHaveAttribute("src", first);
  });

  it("快速同向滑动可逐张翻完整组，首尾循环后可以连续往回翻", () => {
    const urls = [cover, first, second, "3.jpg", "4.jpg", "5.jpg"];
    render(<NowPlayingGallery work={{ ...work, mediaFiles: urls.slice(1).map(image) }} />);
    let time = 0;
    for (const direction of [1, -1]) {
      for (let i = 1; i <= urls.length; i++) {
        swipe(85 * direction, time += 95);
        const index = (i * direction + urls.length) % urls.length;
        expect(mainImage()).toHaveAttribute("src", urls[index]);
        expect(screen.getByLabelText("图片位置")).toHaveTextContent(`${index + 1} / 6`);
        expect(thumbnail(index + 1)).toHaveAttribute("aria-current", "true");
      }
    }
  });

  it("惯性减速不会多翻，惯性未停时同向再次发力也能翻页", () => {
    render(<NowPlayingGallery work={work} />);
    let time = 0;
    for (const url of [first, second, cover, first]) {
      for (const delta of [8, 18, 24, 50, 80, 65, 47, 32, 24, 16, 11, 7, 4, 2, 1]) {
        swipe(delta, time += 16);
      }
      expect(mainImage()).toHaveAttribute("src", url);
    }
    swipe(-3, time + 10, 1);
    expect(mainImage()).toHaveAttribute("src", cover);
  });

  it("长滑、速度波动和惯性回弹只翻一张，下一次滑动立刻生效", () => {
    render(<NowPlayingGallery work={work} />);
    swipe(22, 0);
    swipe(22, 100);
    expect(mainImage()).toHaveAttribute("src", first);
    for (let time = 150; time <= 500; time += 50) {
      swipe(60, time);
      expect(mainImage()).toHaveAttribute("src", first);
    }
    let time = 500;
    for (const delta of [38, 21, 55, 47, 24, 12, 6, 2, -1, 7, 6, 5, 4, 2, 1]) {
      swipe(delta, time += 12);
      expect(mainImage()).toHaveAttribute("src", first);
    }
    swipe(55, time + 12);
    expect(mainImage()).toHaveAttribute("src", second);
  });

  it("系统已区分的快速手势每次直接翻一页，不用等待上一页动画完成", () => {
    render(<NowPlayingGallery work={work} />);
    swipe(1, 10, 2);
    expect(mainImage()).toHaveAttribute("src", first);
    swipe(1, 45, 2);
    expect(mainImage()).toHaveAttribute("src", second);
    swipe(-1, 80, 2);
    expect(mainImage()).toHaveAttribute("src", first);
  });

  it("wraps on intentional drags and ignores cancelled, short or vertical drags", () => {
    render(<NowPlayingGallery work={work} />);
    const art = mainImage()!.parentElement!;
    art.setPointerCapture = vi.fn();
    const pointer = (type: string, clientX: number, clientY = 0) =>
      fireEvent(art, Object.assign(new MouseEvent(type, { bubbles: true, clientX, clientY }), { pointerId: 1, isPrimary: true }));
    pointer("pointerdown", 80);
    pointer("pointerup", 90);
    pointer("pointerdown", 80);
    pointer("pointerup", 150, 120);
    pointer("pointerdown", 80);
    pointer("pointercancel", 160);
    pointer("pointerup", 160);
    expect(mainImage()).toHaveAttribute("src", cover);
    pointer("pointerdown", 80);
    pointer("pointerup", 160);
    expect(mainImage()).toHaveAttribute("src", second);
    pointer("pointerdown", 160);
    pointer("pointerup", 80);
    expect(mainImage()).toHaveAttribute("src", cover);
  });

  it("scrolls only the thumbnail strip horizontally to reveal selection including wraparound", () => {
    render(<NowPlayingGallery work={work} />);
    const strip = screen.getByRole("group", { name: "作品图片缩略图" });
    Object.defineProperties(strip, { clientWidth: { value: 100 }, clientLeft: { value: 0 } });
    vi.spyOn(strip, "getBoundingClientRect").mockImplementation(() => new DOMRect(10, 20, 100, 60));
    for (let index = 0; index < 3; index += 1) {
      vi.spyOn(thumbnail(index + 1), "getBoundingClientRect")
        .mockImplementation(() => new DOMRect(10 + index * 70 - strip.scrollLeft, 20, 60, 60));
    }
    strip.scrollTop = 7;
    next();
    expect(strip.scrollLeft).toBe(30);
    next();
    expect(strip.scrollLeft).toBe(100);
    next();
    expect(strip.scrollLeft).toBe(0);
    fireEvent.keyDown(gallery(), { key: "ArrowLeft" });
    expect(strip.scrollLeft).toBe(100);
    expect(strip.scrollTop).toBe(7);
    expect(document.documentElement.scrollTop).toBe(0);
    expect(document.body.scrollTop).toBe(0);
  });

  it("keeps selection when the same work refreshes progress or receives a new image array", () => {
    const { rerender } = render(<NowPlayingGallery key={work.id} work={work} />);
    next();
    rerender(<NowPlayingGallery key={work.id} work={{ ...work, progress: 0.7, mediaFiles: [...work.mediaFiles!] }} />);
    expect(mainImage()).toHaveAttribute("src", first);
    expect(thumbnail(2)).toHaveAttribute("aria-current", "true");
  });

  it("accepts asynchronous images, preserves selection after reorder and falls back when it disappears", () => {
    const { rerender } = render(<NowPlayingGallery work={{ ...work, mediaFiles: [] }} />);
    expect(screen.queryByRole("button", { name: "下一张图片" })).toBeNull();
    rerender(<NowPlayingGallery work={work} />);
    next();
    rerender(<NowPlayingGallery work={{ ...work, mediaFiles: [image(second), image(first)] }} />);
    expect(mainImage()).toHaveAttribute("src", first);
    expect(screen.getByLabelText("图片位置")).toHaveTextContent("3 / 3");
    rerender(<NowPlayingGallery work={{ ...work, mediaFiles: [image(second)] }} />);
    expect(mainImage()).toHaveAttribute("src", cover);
    rerender(<NowPlayingGallery work={work} />);
    expect(mainImage()).toHaveAttribute("src", cover);
  });

  it("resets to the new cover when the parent remounts by work id", () => {
    const { rerender } = render(<NowPlayingGallery key={work.id} work={work} />);
    next();
    const other = { ...work, id: "generic_folder:other", coverPath: "https://example.test/other.png" };
    rerender(<NowPlayingGallery key={other.id} work={other} />);
    expect(mainImage()).toHaveAttribute("src", other.coverPath);
    expect(screen.getByLabelText("图片位置")).toHaveTextContent("1 / 3");
  });

  it("uses the first image without a cover and omits switching controls for a single image", () => {
    render(<NowPlayingGallery work={{ ...work, coverPath: null, mediaFiles: [image(first), image(first)] }} />);
    expect(mainImage()).toHaveAttribute("src", first);
    expect(screen.getByLabelText("图片位置")).toHaveTextContent("1 / 1");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByRole("group", { name: "作品图片缩略图" })).toBeNull();
  });

  it("shows a neutral placeholder when no images are available", () => {
    render(<NowPlayingGallery work={{ ...work, coverPath: null, mediaFiles: [] }} />);
    expect(screen.getByText("暂无作品图片")).toBeVisible();
    expect(mainImage()).toBeNull();
    expect(gallery().querySelector(".now-playing-backdrop")).toBeNull();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByLabelText("图片位置")).toBeNull();
  });

  it("updates the backdrop only from the loaded gallery image and drops it on failure", () => {
    const drawImage = vi.fn();
    const context = { clearRect: vi.fn(), drawImage, save: vi.fn(), restore: vi.fn() } as unknown as CanvasRenderingContext2D;
    const sources = () => drawImage.mock.calls.map(([image]) => image).filter(image => image instanceof HTMLImageElement);
    const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);
    try {
      render(<NowPlayingGallery work={work} />);
      const backdrop = gallery().querySelector(".now-playing-backdrop")!;
      expect(backdrop).toHaveAttribute("aria-hidden", "true");
      const coverImage = mainImage()!;
      fireEvent.load(coverImage);
      next();
      expect(sources()).toEqual([coverImage]);
      const nextImage = mainImage()!;
      fireEvent.load(nextImage);
      expect(sources()).toEqual([coverImage, nextImage]);
      expect(spy.mock.contexts[0]).not.toBe(spy.mock.contexts[2]);
      expect(backdrop.querySelectorAll("canvas[data-css-saturate]")).toHaveLength(2);
      expect(drawImage).toHaveBeenCalledWith(expect.any(HTMLCanvasElement), -4, 0);
      expect(drawImage).toHaveBeenCalledWith(expect.any(HTMLCanvasElement), 0, 4);
      expect(context.restore).toHaveBeenCalledTimes(4);
      expect(context).not.toHaveProperty("filter");
      next();
      fireEvent.error(mainImage()!);
      expect(backdrop).not.toBeInTheDocument();
      expect(screen.getByText("图片加载失败")).toBeVisible();
    } finally {
      spy.mockRestore();
    }
  });

  it("原生画布支持模糊时不叠加第二层滤镜", () => {
    const ctx = { clearRect: vi.fn(), drawImage: vi.fn(), filter: "none" } as unknown as CanvasRenderingContext2D;
    const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
    try {
      render(<NowPlayingGallery work={work} />);
      fireEvent.load(mainImage()!);
      expect(ctx.filter).toBe("blur(2px) saturate(1.35)");
      expect(gallery().querySelector("canvas[data-css-saturate]")).toBeNull();
    } finally { spy.mockRestore(); }
  });

  it("handles gallery navigation locally without stealing outside or modified keyboard events", () => {
    const documentKeys = vi.fn();
    document.addEventListener("keydown", documentKeys);
    try {
      render(<NowPlayingGallery work={work} />);
      gallery().focus();
      expect(fireEvent.keyDown(gallery(), { key: "ArrowRight" })).toBe(false);
      expect(mainImage()).toHaveAttribute("src", first);
      expect(documentKeys).not.toHaveBeenCalled();
      expect(fireEvent.keyDown(thumbnail(2), { key: "ArrowLeft" })).toBe(false);
      expect(mainImage()).toHaveAttribute("src", cover);
      fireEvent.keyDown(gallery(), { key: "End" });
      expect(mainImage()).toHaveAttribute("src", second);
      fireEvent.keyDown(gallery(), { key: "Home" });
      expect(mainImage()).toHaveAttribute("src", cover);
      expect(documentKeys).not.toHaveBeenCalled();
      fireEvent.keyDown(gallery(), { key: "ArrowRight", ctrlKey: true });
      expect(mainImage()).toHaveAttribute("src", cover);
      expect(documentKeys).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(document, { key: "ArrowRight" });
      expect(mainImage()).toHaveAttribute("src", cover);
      expect(documentKeys).toHaveBeenCalledTimes(2);
    } finally { document.removeEventListener("keydown", documentKeys); }
  });

  it("keeps navigation usable when an image fails and remembers failure only for that URL", () => {
    const { rerender } = render(<NowPlayingGallery work={work} />);
    fireEvent.error(mainImage()!);
    expect(screen.getByText("图片加载失败")).toBeVisible();
    expect(mainImage()).toBeNull();
    next();
    expect(mainImage()).toHaveAttribute("src", first);
    expect(screen.queryByText("图片加载失败")).toBeNull();
    previous();
    expect(screen.getByText("图片加载失败")).toBeVisible();
    rerender(<NowPlayingGallery work={{ ...work, coverPath: "https://example.test/cover.png?signature=renewed" }} />);
    expect(mainImage()).toHaveAttribute("src", "https://example.test/cover.png?signature=renewed");
    expect(screen.queryByText("图片加载失败")).toBeNull();
  });
});
