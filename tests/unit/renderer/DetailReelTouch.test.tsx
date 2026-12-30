import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArtworkReel } from "../../../src/renderer/components/ArtworkReel";
import type { WorkSummary } from "../../../src/renderer/components/types";
import { useWorkGallery } from "../../../src/renderer/hooks/useWorkGallery";

const galleryWork: WorkSummary = {
  id: "local:cover", sourceType: "local", workKind: "folder", title: "海岸", language: "ja",
  externalId: null, rjCode: null, coverPath: null, creator: null, progress: 0, hasSubtitles: false,
  audioCount: 0, imageCount: 4, videoCount: 0, metadataJson: null, subtitleFiles: [],
  mediaFiles: [0, 1, 2, 3].map(index => ({
    type: "image", relativePath: index + ".jpg", path: "/" + index + ".jpg", url: "file:///" + index + ".jpg",
  })),
};

function Gallery() {
  const gallery = useWorkGallery(galleryWork);
  return <div className="detail-stack"><ArtworkReel {...gallery} detailTitle="海岸" /></div>;
}

function setup(preload = true) {
  const { container } = render(<Gallery />);
  const reel = screen.getByRole("button", { name: "全屏查看图片" });
  reel.setPointerCapture = vi.fn();
  vi.spyOn(reel, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 240));
  const list = container.firstElementChild as HTMLElement;
  Object.defineProperties(list, { scrollHeight: { value: 2500 }, clientHeight: { value: 480 } });
  const image = (n: number) => reel.querySelector<HTMLImageElement>(`img[src="file:///${n}.jpg"]`)!;
  const visible = () => reel.querySelector<HTMLImageElement>(".work-detail-cover")!;
  fireEvent.load(visible());
  if (preload) {
    fireEvent.load(image(1));
    fireEvent.load(image(3));
  }
  const touch = (type: string, dx = 0, dy = 0, timeStamp = 0, id = 1) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 270 - dx, clientY: 200 - dy });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    fireEvent(reel, Object.assign(event, { pointerType: "touch", isPrimary: id === 1, pointerId: id }));
  };
  return { reel, list, image, visible, touch };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("首段接近对角线时锁定翻页；松手偏竖也不会打断，回弹中能接下一次斜滑", () => {
  const { touch, reel, list, visible, image } = setup();
  touch("pointerdown");
  touch("pointermove", 12, 14, 25);
  touch("pointermove", 115, 161, 90);
  expect(parseFloat(reel.style.getPropertyValue("--reel-shift"))).toBeLessThan(-30);
  touch("pointerup", 115, 174, 135);
  fireEvent.click(reel);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(visible()).toBe(image(1));
  fireEvent.load(image(2));
  touch("pointerdown", 0, 0, 140);
  touch("pointermove", 15, 23, 160);
  touch("pointerup", 118, 190, 280);
  expect(visible()).toBe(image(2));
  expect(list.scrollTop).toBe(0);
});

it("先竖滑再向侧面偏移只滚详情，松手减速，下一次触摸立即停止惯性且不会放大", () => {
  const { touch, reel, list, visible, image } = setup();
  touch("pointerdown");
  touch("pointermove", 2, 22, 28);
  touch("pointermove", 142, 88, 90);
  touch("pointerup", 152, 88, 105);
  expect(list.scrollTop).toBe(88);
  act(() => vi.advanceTimersByTime(70));
  const atTouch = list.scrollTop;
  expect(atTouch).toBeGreaterThan(88);
  touch("pointerdown");
  touch("pointerup");
  fireEvent.click(reel);
  act(() => vi.advanceTimersByTime(350));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(list.scrollTop).toBe(atTouch);
  expect(visible()).toBe(image(0));
});

it("取消触摸、丢失捕获、第二指和失焦都能归位，下一次正常轻触仍可放大", () => {
  const { touch, reel, visible, image } = setup();
  for (const type of ["pointercancel", "lostpointercapture", "pointerdown", "blur"]) {
    touch("pointerdown");
    touch("pointermove", 120, 90, 100);
    if (type === "blur") fireEvent(window, new Event("blur"));
    else touch(type, 120, 90, 130, type === "pointerdown" ? 2 : 1);
    touch("pointerup", 120, 90, 150);
    fireEvent.click(reel);
    act(() => vi.advanceTimersByTime(350));
    expect(reel).not.toHaveAttribute("data-moving");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(visible()).toBe(image(0));
  }
  touch("pointerdown");
  touch("pointerup", 1, 1, 120);
  fireEvent.click(reel);
  expect(screen.getByRole("dialog")).toBeVisible();
});

it("邻图未载入时可连翻，旧解码不能抢回当前图片", () => {
  const { touch, image, visible, reel } = setup(false);
  const slow = image(1);
  for (let turn = 0; turn < 2; turn++) {
    const start = parseFloat(reel.style.getPropertyValue("--reel-shift")) || 0;
    touch("pointerdown");
    touch("pointermove", 112, 119, 90);
    expect(parseFloat(reel.style.getPropertyValue("--reel-shift"))).toBeCloseTo(start - 35);
    touch("pointerup", 112, 130, 125);
    expect(visible()).toBe(image(turn + 1));
    expect(visible()).not.toHaveAttribute("data-ready");
    act(() => vi.advanceTimersByTime(65));
  }
  fireEvent.load(image(2));
  fireEvent.load(slow);
  expect(visible()).toBe(image(2));
});

it("减少动态效果时仍能竖向滚动，不在抬手后继续滑行", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const { touch, list } = setup();
  touch("pointerdown");
  touch("pointermove", 4, 70, 50);
  touch("pointerup", 4, 70, 60);
  act(() => vi.advanceTimersByTime(300));
  expect(list.scrollTop).toBe(70);
});
