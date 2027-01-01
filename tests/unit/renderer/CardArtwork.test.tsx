import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CardArtwork, cardPreview } from "../../../src/renderer/components/CardArtwork";
import { ComicCover } from "../../../src/renderer/components/ComicCover";
import { clearCoverPool, clearLocalCovers, coverGeneration, imageChanged, peekCover,
  prepareCatalogCovers, retainCover, takeCover, trimCoverPool } from "../../../src/renderer/hooks/coverPool";

afterEach(() => {
  clearCoverPool();
  vi.restoreAllMocks();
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

it("目录空闲才预热网关封面，漫画卡片接手同一请求，跳过视频流和重复地址", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isTauri: true, platform: "darwin", recoverGateway: vi.fn() });
  const started: HTMLImageElement[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  vi.stubGlobal("Image", class extends Image {
    constructor() {
      super();
      this.decode = () => gate;
      started.push(this);
    }
  });
  document.body.dataset.catalogScrolling = "";
  const stop = prepareCatalogCovers(["https://example.invalid/video.mp4", address, address]);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(started).toHaveLength(0);
    delete document.body.dataset.catalogScrolling;
    await vi.advanceTimersByTimeAsync(350);
    expect(started).toHaveLength(1);
    const { container, unmount } = render(<ComicCover title="漫画" url={address} immediate />);
    const node = started[0];
    expect(container.querySelector("img")).toBe(node);
    decoded(node);
    await act(async () => { fireEvent.load(node); finish(); });
    expect(node.dataset.ready).toBe("true");
    expect(peekCover(address)).toBeUndefined();
    unmount();
    expect(takeCover(address)).toBe(node);
    await vi.advanceTimersByTimeAsync(1000);
    expect(started).toHaveLength(1);
  } finally {
    delete document.body.dataset.catalogScrolling;
    finish();
    stop();
  }
});

it("移动端网关封面离开列表后复用已解码节点，清理后旧节点不回填", async () => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true, platform: "ios", recoverGateway: vi.fn() });
  const card = <CardArtwork url={address} alt="封面" eager />;
  const { container, rerender } = render(card);
  const image = decoded(container.querySelector("img")!);
  await act(async () => { fireEvent.load(image); });
  rerender(<div />);
  rerender(card);
  expect(container.querySelector("img")).toBe(image);
  expect(image).toHaveAttribute("data-reused");
  clearCoverPool();
  rerender(<div />);
  expect(peekCover(cardPreview(address))).toBeUndefined();
});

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

it("按解码大小和最近使用顺序回收离屏封面，闲置时间不会单独淘汰可用节点", () => {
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
  expect(takeCover("one")).toBe(first);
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


it("封面解码未结束时切走，回来接手同一节点和解码，完成后可直接再用", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true, recoverGateway: vi.fn() });
  const card = <CardArtwork url={address} alt="封面" eager />;
  const { container, rerender } = render(card);
  const original = decoded(container.querySelector("img")!);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  original.decode = vi.fn(() => gate);
  fireEvent.load(original);
  rerender(<div />);
  await vi.advanceTimersByTimeAsync(40);
  rerender(card);
  expect(container.querySelector("img")).toBe(original);
  expect(original).toHaveAttribute("data-artwork", "loading");
  await act(async () => finish());
  expect(original.decode).toHaveBeenCalledOnce();
  expect(original).toHaveAttribute("data-artwork", "ready");
  rerender(<div />);
  rerender(card);
  expect(container.querySelector("img")).toBe(original);
  expect(original).toHaveAttribute("data-reused");
});

it("离屏后加载完毕仍可复用，超时、内存压力、更新通知或退出立即让在途资源失效", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isTauri:true, recoverGateway:vi.fn() });
  const card = <ComicCover title="漫画" url={address} immediate />;
  const { container, rerender } = render(<div />);
  const detach = () => {
    rerender(card);
    const image = container.querySelector("img")!;
    rerender(<div />);
    expect(image).toHaveAttribute("src", address);
    return image;
  };
  const completed = decoded(detach());
  await act(async () => { fireEvent.load(completed); });
  expect(takeCover(address)).toBe(completed);
  const timeout = detach();
  await vi.advanceTimersByTimeAsync(501);
  expect(timeout).not.toHaveAttribute("src");
  for (const clear of [trimCoverPool, () => imageChanged("a".repeat(64)), clearCoverPool]) {
    const held = detach();
    clear();
    expect(held).not.toHaveAttribute("src");
    expect(held.onload).toBeNull();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("短暂折返最多保留两项在途封面，新可见行优先占用四个位置", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isTauri:true, isMobile:true, recoverGateway:vi.fn() });
  const grid = (first: number, count: number) => <div className="fs-library-results">
    {Array.from({ length:count }, (_,i) => <CardArtwork key={i+first} eager alt={String(i+first)}
      url={address.replace("a".repeat(96), String(i+first).padStart(96,"0"))} />)}
  </div>;
  const { container, rerender } = render(grid(0,4));
  await act(async () => {});
  const initial = Array.from(container.querySelectorAll("img"));
  expect(initial).toHaveLength(4);
  rerender(grid(0,0));
  expect(initial.filter(img => img.hasAttribute("src"))).toHaveLength(2);
  rerender(grid(4,6));
  await act(async () => {});
  expect(initial.filter(img => img.hasAttribute("src"))).toHaveLength(0);
  expect(container.querySelectorAll("img")).toHaveLength(4);
});

it("只失效变更的本机索引图、角色别名和缩图，挂载中的旧图不得回填或影响在线封面", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isTauri:true, recoverGateway:vi.fn() });
  const local = address.replace("image" + "a".repeat(96), "f".repeat(16) + "1" + "a".repeat(64));
  const attachment = local.replace("f1a", "f0a");
  const preview = local.replace("file.jpg", "preview.jpg");
  const other = local.replace("a".repeat(64), "d".repeat(64));
  const card = <ComicCover title="本地" url={local} immediate />;
  const view = render(card);
  const mounted = decoded(view.container.querySelector("img")!);
  await act(async () => { fireEvent.load(mounted); });
  for (const key of [preview, attachment, other, address]) {
    const node = decoded(new Image());
    node.src = key;
    retainCover(key, node, coverGeneration());
  }
  clearLocalCovers([local]);
  expect(peekCover(attachment)).toBeUndefined();
  expect(peekCover(preview)).toBeUndefined();
  expect(peekCover(other)).toBeDefined();
  expect(peekCover(address)).toBeDefined();
  view.unmount();
  expect(peekCover(local)).toBeUndefined();
  const pending = render(card);
  const held = pending.container.querySelector("img")!;
  pending.unmount();
  clearLocalCovers();
  expect(held).not.toHaveAttribute("src");
  expect(peekCover(other)).toBeUndefined();
  expect(peekCover(address)).toBeDefined();
});

it("手机画廊在已有像素预算内优先保留近期原图，循环副本也按尺寸计费", () => {
  const slide = (key: string, side: "main" | "wrap", size = 2048) => {
    const node = decoded(new Image(), size);
    node.src = key;
    retainCover(key,node,coverGeneration(),side);
    return node;
  };
  slide("old","main");
  const main = slide(address,"main");
  const wrap = slide(address,"wrap");
  const recent = slide("recent","main");
  expect(peekCover("old")).toBeUndefined();
  expect(takeCover(address,"main")).toBe(main);
  expect(takeCover(address,"wrap")).toBe(wrap);
  slide("too-large","main",4096);
  expect(peekCover("too-large")).toBeUndefined();
  slide(address,"wrap");
  imageChanged("a".repeat(64));
  expect(takeCover(address,"wrap")).toBeUndefined();
  expect(peekCover("recent")).toBeDefined();
  trimCoverPool();
  expect(peekCover("recent")).toBeUndefined();
  expect(recent).not.toHaveAttribute("src");
});

it.each([true, false])("闲置封面先显示可用节点，再空闲校验，成功才换图 (成功=%s)", async success => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isTauri:true, recoverGateway:vi.fn() });
  const key = cardPreview(address);
  const old = decoded(new Image());
  old.src = key;
  retainCover(key,old,coverGeneration());
  await vi.advanceTimersByTimeAsync(600_001);
  const attempts: HTMLImageElement[] = [];
  vi.stubGlobal("Image", class extends Image {
    constructor() {
      super();
      attempts.push(this);
      this.decode = async () => {
        if (!success) throw new Error("offline");
        decoded(this,500);
      };
    }
  });
  document.body.dataset.catalogScrolling = "";
  const { container, unmount } = render(<CardArtwork url={address} alt="旧封面" eager />);
  try {
    expect(container.querySelector("img")).toBe(old);
    expect(container.querySelector(".artwork-placeholder")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(attempts).toHaveLength(0);
    delete document.body.dataset.catalogScrolling;
    await act(() => vi.advanceTimersByTimeAsync(350));
    expect(attempts).toHaveLength(1);
    expect(container.querySelector("img")).toBe(success ? attempts[0] : old);
    expect(container.querySelector(".artwork-placeholder")).toBeNull();
    unmount();
    expect(peekCover(key)).toBe(success ? attempts[0] : old);
  } finally {
    delete document.body.dataset.catalogScrolling;
  }
});

it.each([true, false])("同一节点换图后，旧封面解码结果不会改变新图的加载状态（旧图成功=%s）", async success => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true, recoverGateway: vi.fn() });
  const { container } = render(<CardArtwork url={address} alt="封面" eager />);
  const node = container.querySelector("img")!;
  let finish!: () => void;
  const old = new Promise<void>((resolve, reject) => { finish = success ? resolve : () => reject(new Error("replaced")); });
  node.decode = vi.fn().mockReturnValueOnce(old).mockResolvedValue(undefined);
  fireEvent.load(node);
  imageChanged("a".repeat(64));
  expect(node.src).toContain("?rev=");
  await act(async () => finish());
  expect(container.querySelector("img")).toBe(node);
  expect(node).toHaveAttribute("data-artwork", "loading");
  await act(async () => { fireEvent.load(node); });
  expect(node).toHaveAttribute("data-artwork", "ready");
});

it("服务确认删除漫画封面后立即移除旧图，无须再次回源", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isTauri: true, recoverGateway: vi.fn() });
  const url = address.replace("a".repeat(96), "a".repeat(64) + "." + "c".repeat(50));
  const { container } = render(<ComicCover url={url} title="封面" immediate />);
  const node = container.querySelector("img")!;
  await act(async () => { fireEvent.load(decoded(node)); });
  expect(node).toHaveAttribute("data-ready", "true");
  act(() => imageChanged({ removed: "a".repeat(64) }));
  expect(container).toHaveTextContent("封面暂不可用");
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(container.querySelector("img")).toBeNull();
  expect(peekCover(url)).toBeFalsy();
});

it("已显示的封面换图失败时，按原地址重试而不保留损坏的节点", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isTauri: true, recoverGateway: vi.fn() });
  const { container } = render(<CardArtwork url={address} alt="封面" eager />);
  const node = container.querySelector("img")!;
  await act(async () => { fireEvent.load(node); });
  expect(node).toHaveAttribute("data-artwork", "ready");
  imageChanged("a".repeat(64));
  fireEvent.error(node);
  expect(container.querySelector("img")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(700));
  const retried = container.querySelector("img")!;
  expect(retried).not.toBe(node);
  expect(retried).toHaveAttribute("src", cardPreview(address));
  await act(async () => { fireEvent.load(retried); });
  expect(retried).toHaveAttribute("data-artwork", "ready");
});
