import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CardArtwork, cardPreview } from "../../../src/renderer/components/CardArtwork";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("只改写本机网关的远程图片路由", () => {
  const path = "http://127.0.0.1:4455/kuma/" + "b".repeat(32) + "/image" + "a".repeat(64) + "/";
  expect(cardPreview(path + "file.bin")).toBe(path + "preview.jpg");
  const sealed = path.slice(0, -1) + "." + "Ab1_-".repeat(32) + "/";
  expect(cardPreview(sealed + "file.jpg")).toBe(sealed + "preview.jpg");
  for (const proof of ["short", "a".repeat(45001), "a".repeat(40) + "%00"]) {
    const address = path.slice(0, -1) + "." + proof + "/file.jpg";
    expect(cardPreview(address)).toBe(address);
  }
  for (const length of [63, 65, 95, 96, 97]) {
    const base = path.replace("a".repeat(64), "d".repeat(length));
    expect(cardPreview(base + "file.bin")).toBe(base + (length === 96 ? "preview.jpg" : "file.bin"));
  }
  for (const url of [path + "file.jpg?token=keep", path.replace("image", "") + "file.wav",
    path.replace("127.0.0.1", "example.org") + "file.jpg", "blob:example"]) {
    expect(cardPreview(url)).toBe(url);
  }
});

it("手机滚出后延迟释放图片，短暂折返保留已解码的节点", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isMobile: true });
  let notify!: IntersectionObserverCallback;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { notify = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const { container } = render(<CardArtwork alt="封面" url="/media/a.jpg" eager />);
  const image = container.querySelector("img")!;
  await act(async () => { fireEvent.load(image); });
  const change = (visible: boolean, time: number) => act(() => {
    notify([{ target: container.firstElementChild, isIntersecting: visible } as IntersectionObserverEntry], {} as IntersectionObserver);
    vi.advanceTimersByTime(time);
  });
  change(false, 180);
  change(true, 500);
  expect(container.querySelector("img")).toBe(image);
  change(false, 400);
  expect(container.querySelector("img")).toBeNull();
  change(true, 0);
  expect(container.querySelector("img")).toHaveAttribute("data-artwork", "loading");
  expect(container.querySelector("img")).not.toBe(image);
});

it("连续失败后停止请求，恢复网络时重新加载，切换作品忽略旧图", async () => {
  vi.useFakeTimers();
  const { container, rerender } = render(<CardArtwork url="/first" alt="封面" eager />);
  const first = container.querySelector("img")!;
  rerender(<CardArtwork url="/second" alt="封面" eager />);
  fireEvent.load(first);
  expect(container.querySelector("img")).toHaveAttribute("data-artwork", "loading");
  for (const delay of [700, 1800, 60000]) {
    fireEvent.error(container.querySelector("img")!);
    await act(() => vi.advanceTimersByTimeAsync(delay));
  }
  expect(container.querySelector("img")).toBeNull();
  fireEvent(window, new Event("online"));
  const retry = container.querySelector("img")!;
  expect(retry).toHaveAttribute("src", "/second");
  await act(async () => { fireEvent.load(retry); });
  expect(retry).toHaveAttribute("data-artwork", "ready");
});
