import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CardArtwork, cardPreview } from "../../../src/renderer/components/CardArtwork";
import { clearCoverPool, coverGeneration, peekCover, retainCover, takeCover } from "../../../src/renderer/hooks/coverPool";

afterEach(() => {
  clearCoverPool();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const address = "http://127.0.0.1:4455/kuma/" + "b".repeat(32) + "/image" + "a".repeat(96) + "/file.jpg";
function decoded(image: HTMLImageElement, size = 480) {
  Object.defineProperties(image, {
    complete: { value: true }, naturalWidth: { value: size }, naturalHeight: { value: size },
  });
  return image;
}

it("桌面卡片重新挂载时直接复用原图节点，清缓存后不接收旧节点", async () => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true, platform: "darwin", recoverGateway: vi.fn() });
  const { container, rerender } = render(<CardArtwork url={address} alt="原题" eager />);
  const img = decoded(container.querySelector("img")!);
  img.decode = vi.fn().mockResolvedValue(undefined);
  await act(async () => { fireEvent.load(img); });
  rerender(<div />);
  expect(peekCover(cardPreview(address))).toBe(img);
  expect(img.onload).toBeNull();
  expect(img.onerror).toBeNull();
  const other = address.replace("b".repeat(32), "c".repeat(32));
  rerender(<CardArtwork url={other} alt="另一来源" eager />);
  expect(container.querySelector("img")).not.toBe(img);
  rerender(<CardArtwork url={address} alt="新标题" className="fs-work-cover" eager />);
  expect(container.querySelector("img")).toBe(img);
  expect(img).toHaveAttribute("alt", "新标题");
  expect(img).toHaveClass("fs-work-cover");
  expect(img).toHaveAttribute("data-reused");
  expect(img).toHaveAttribute("data-artwork", "ready");
  expect(container.querySelector(".artwork-placeholder")).toBeNull();
  expect(img.decode).toHaveBeenCalledOnce();
  clearCoverPool();
  rerender(<div />);
  expect(peekCover(cardPreview(address))).toBeUndefined();
});

it("按解码大小和最近使用顺序回收离屏封面，过期节点不再复用", () => {
  vi.useFakeTimers();
  const hold = (key: string) => {
    const image = decoded(new Image(), 3072);
    image.src = key;
    retainCover(key, image, coverGeneration());
    return image;
  };
  const first = hold("one");
  hold("two");
  expect(takeCover("one")).toBe(first);
  retainCover("one", first, coverGeneration());
  hold("three");
  expect(peekCover("two")).toBeUndefined();
  expect(peekCover("one")).toBe(first);
  vi.advanceTimersByTime(10 * 60_000);
  expect(takeCover("one")).toBeUndefined();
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
