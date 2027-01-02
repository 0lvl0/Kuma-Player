import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageLightbox } from "../../../src/renderer/components/ImageLightbox";

const images = [
  { url: "file:///img1.jpg", relativePath: "img1.jpg" },
  { url: "file:///img2.jpg", relativePath: "img2.jpg" },
  { url: "file:///img3.jpg", relativePath: "img3.jpg" },
];

describe("ImageLightbox", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders nothing when closed", () => {
    const { container } = render(
      <ImageLightbox images={images} initialIndex={0} open={false} onClose={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("displays the current image when open", () => {
    render(
      <ImageLightbox images={images} initialIndex={0} open onClose={vi.fn()} />,
    );
    expect(screen.getByRole("dialog", { name: "图片查看" })).toHaveAttribute("aria-modal", "true");
    expect(screen.getByRole("dialog")).toHaveFocus();
    expect(screen.queryByRole("button")).toBeNull();
    const img = screen.getByRole("img");
    expect(img).toHaveAttribute("src", "file:///img1.jpg");
  });

  it("shows page indicator", () => {
    render(
      <ImageLightbox images={images} initialIndex={1} open onClose={vi.fn()} />,
    );
    expect(screen.getByText("2 / 3")).toBeTruthy();
  });

  it("navigates to next image with arrow key", () => {
    render(
      <ImageLightbox images={images} initialIndex={0} open onClose={vi.fn()} />,
    );
    fireEvent.keyDown(document, { key: "ArrowRight" });
    expect(screen.getByRole("img")).toHaveAttribute("src", "file:///img2.jpg");
    expect(screen.getByText("2 / 3")).toBeTruthy();
  });

  it("navigates to previous image with arrow key", () => {
    render(
      <ImageLightbox images={images} initialIndex={2} open onClose={vi.fn()} />,
    );
    fireEvent.keyDown(document, { key: "ArrowLeft" });
    expect(screen.getByRole("img")).toHaveAttribute("src", "file:///img2.jpg");
  });

  it("连续翻页保留经过的画面，窗口改宽后对齐最后请求的图片", () => {
    vi.useFakeTimers();
    const gallery = Array.from({ length: 15 }, (_, i) => ({ url: `file:///${i}.jpg`, relativePath: `${i}.jpg` }));
    render(<ImageLightbox images={gallery} initialIndex={0} open onClose={vi.fn()} />);
    const view = screen.getByRole("dialog");
    Object.defineProperty(view, "clientWidth", { value: 390, configurable: true });
    for (let i = 0; i < 11; ++i) fireEvent.keyDown(document, { key: "ArrowRight" });
    for (let i = 0; i < 5; ++i) {
      const page = Math.round(view.scrollLeft / 390);
      expect(screen.getByRole("img")).toHaveAttribute("src", gallery[page].url);
      expect(view.querySelectorAll("img").length).toBeLessThanOrEqual(6);
      act(() => vi.advanceTimersByTime(16));
    }
    expect(view.scrollLeft).toBeGreaterThan(390);
    Object.defineProperty(view, "clientWidth", { value: 844 });
    fireEvent.resize(window);
    expect(view.scrollLeft).toBe(11 * 844);
    expect(view).not.toHaveAttribute("data-panning");
    act(() => vi.advanceTimersByTime(350));
    expect(view.scrollLeft).toBe(11 * 844);
    expect(screen.getByText("12 / 15")).toBeVisible();
    expect(view.querySelectorAll("img")).toHaveLength(3);
  });

  it("减少动态效果时直接翻页，不启动滑行动画", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    render(<ImageLightbox images={images} initialIndex={0} open onClose={vi.fn()} />);
    const view = screen.getByRole("dialog");
    Object.defineProperty(view, "clientWidth", { value: 390 });
    fireEvent.keyDown(document, { key: "ArrowRight" });
    expect(view.scrollLeft).toBe(390);
    expect(view).not.toHaveAttribute("data-panning");
    expect(screen.getByRole("img")).toHaveAttribute("src", images[1].url);
  });

  it.each(["img", "dialog"])("clicking %s closes the preview", role => {
    const onClose = vi.fn();
    render(
      <ImageLightbox images={images} initialIndex={0} open onClose={onClose} />,
    );
    fireEvent.click(screen.getByRole(role));
    expect(onClose).toHaveBeenCalled();
  });

  it("calls onClose on Escape key", () => {
    const onClose = vi.fn();
    render(
      <ImageLightbox images={images} initialIndex={0} open onClose={onClose} />,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it.each([["ArrowLeft", 0], ["ArrowRight", 2]] as const)("加载失败后按 %s 可以显示下一张图片", (key, index) => {
    render(<ImageLightbox images={images} initialIndex={1} open onClose={vi.fn()} />);
    fireEvent.error(screen.getByRole("img"));
    expect(screen.getByText("图片加载失败")).toBeVisible();
    fireEvent.keyDown(document, { key });
    expect(screen.queryByText("图片加载失败")).toBeNull();
    expect(screen.getByRole("img")).toHaveAttribute("src", images[index].url);
  });

  it("a drag follows the pointer and the resulting click does not close the preview", () => {
    const onClose = vi.fn();
    render(<ImageLightbox images={images} initialIndex={0} open onClose={onClose} />);
    const view = screen.getByRole("dialog");
    Object.defineProperty(view, "clientWidth", { value: 390 });
    view.setPointerCapture = vi.fn();
    const pointer = (type: string, clientX: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX, clientY: 120 });
      fireEvent(view, Object.assign(event, { pointerId: 1, isPrimary: true }));
    };
    pointer("pointerdown", 320);
    pointer("pointermove", 125);
    expect(view.scrollLeft).toBe(195);
    pointer("pointerup", 125);
    fireEvent.click(view);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("img")).toHaveAttribute("src", images[1].url);
    pointer("pointerdown", 125);
    pointer("pointerup", 125);
    fireEvent.click(view);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([-1, 1])("单图在适屏时支持快速竖滑，反向、停顿和中断不退出（方向 %i）", direction => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const onClose = vi.fn();
    render(<ImageLightbox images={[images[0]]} initialIndex={0} open onClose={onClose} />);
    const view = screen.getByRole("dialog");
    view.setPointerCapture = vi.fn();
    const point = (type: string, y: number, time: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: 130, clientY: 300 + y * direction });
      Object.defineProperty(event, "timeStamp", { value: time });
      fireEvent(view, Object.assign(event, { pointerType: "touch", isPrimary: true, pointerId: 1 }));
    };
    point("pointerdown", 0, 0);
    point("pointermove", 250, 240);
    point("pointermove", 170, 300);
    point("pointerup", 170, 310);
    point("pointerdown", 0, 400);
    point("pointermove", 56, 440);
    point("pointerup", 56, 650);
    point("pointerdown", 0, 700);
    point("pointermove", 180, 800);
    fireEvent.blur(window);
    point("pointerup", 180, 830);
    expect(onClose).not.toHaveBeenCalled();
    point("pointerdown", 0, 900);
    point("pointermove", 56, 960);
    point("pointerup", 56, 973);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("hides navigation when only one image", () => {
    const single = [images[0]];
    render(
      <ImageLightbox images={single} initialIndex={0} open onClose={vi.fn()} />,
    );
    expect(screen.queryByText("1 / 1")).toBeNull();
    expect(screen.queryByLabelText("下一张")).toBeNull();
  });
});
