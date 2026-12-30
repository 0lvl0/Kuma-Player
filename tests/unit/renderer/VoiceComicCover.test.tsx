import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceComicLibraryView, type VoiceComicWork } from "../../../src/renderer/components/VoiceComicLibraryView";
import { ComicCover } from "../../../src/renderer/components/ComicCover";

const works: VoiceComicWork[] = ["A", "B"].map((id) => ({
  id, title: `作品 ${id}`, code: null, circle: null, coverUrl: `/covers/${id}.jpg`, durationMs: null,
  addedAt: "", tags: [], versions: [],
}));

interface ObserverFixture {
  options: IntersectionObserverInit;
  callback: IntersectionObserverCallback;
  instance: IntersectionObserver;
  observe: ReturnType<typeof vi.fn>;
  unobserve: ReturnType<typeof vi.fn>;
}

function installObserver() {
  const entries: ObserverFixture[] = [];
  const constructor = vi.fn(function (callback: IntersectionObserverCallback, options: IntersectionObserverInit) {
    const observe = vi.fn(), unobserve = vi.fn();
    const instance = { observe, unobserve, disconnect: vi.fn() } as unknown as IntersectionObserver;
    entries.push({ options, callback, instance, observe, unobserve });
    return instance;
  });
  vi.stubGlobal("IntersectionObserver", constructor);
  return {
    entries,
    intersect(target: Element, isIntersecting = true) {
      const entry = [...entries].reverse().find((item) => item.observe.mock.calls.some(([element]) => element === target))!;
      act(() => entry.callback([{ target, isIntersecting } as IntersectionObserverEntry], entry.instance));
    },
  };
}

const decodeDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
function installDecode(implementation: () => Promise<void>) {
  const decode = vi.fn(implementation);
  Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: decode });
  return decode;
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (decodeDescriptor) Object.defineProperty(HTMLImageElement.prototype, "decode", decodeDescriptor);
  else delete (HTMLImageElement.prototype as Partial<HTMLImageElement>).decode;
});

async function exhaustRetries(cover: Element, decodeFailure = false) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const image = cover.querySelector("img")!;
    if (decodeFailure) await act(async () => { fireEvent.load(image); });
    else fireEvent.error(image);
    if (attempt < 2) await act(async () => { await vi.advanceTimersByTimeAsync(attempt === 0 ? 700 : 1800); });
  }
}

describe("voice-comic cover loading", () => {
  it("does not use the recent grid wrapper as a scroll root when only an outer ancestor scrolls", () => {
    const observer = installObserver();
    const { container } = render(<div id="actual-scroll-root" style={{ overflowY: "auto", height: 500 }}>
      <div className="work-grid-viewport" style={{ minHeight: 260 }}>
        <ComicCover url="/covers/recent.jpg" title="最近播放" layout="fill" />
      </div>
    </div>);
    expect(observer.entries[0].options.root).toBe(container.querySelector("#actual-scroll-root"));
  });

  it("falls back to the browser viewport when recent cards have no scrolling ancestor", () => {
    const observer = installObserver();
    render(<div className="work-grid-viewport" style={{ minHeight: 260 }}>
      <ComicCover url="/covers/recent.jpg" title="最近播放" layout="fill" />
    </div>);
    expect(observer.entries[0].options.root).toBeNull();
  });

  it.each([[true, "440px 0px 760px"], [false, "180px 0px 640px"]] as const)(
    "连续浏览提前加载下方几行封面，保持上方回看范围不变 (mobile=%s)", (isMobile, rootMargin) => {
      vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile });
      const observer = installObserver();
      render(<div className="fs-library-results"><ComicCover url="/cover.jpg" title="封面" /></div>);
      expect(observer.entries[0].options.rootMargin).toBe(rootMargin);
    },
  );

  it("requests only nearby covers and keeps completed images when they leave the viewport", async () => {
    const observer = installObserver();
    installDecode(async () => {});
    const { container } = render(<VoiceComicLibraryView works={works} />);
    const covers = container.querySelectorAll(".voice-comic-card .voice-comic-cover");
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(observer.entries).toHaveLength(1);
    expect(observer.entries[0].options).toMatchObject({ root: container.querySelector(".voice-comic-library"), rootMargin: "180px" });
    observer.intersect(covers[0], false);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    observer.intersect(covers[0]);
    const image = covers[0].querySelector("img")!;
    expect(image).toHaveAttribute("src", "/covers/A.jpg");
    expect(image).toHaveAttribute("loading", "eager");
    expect(covers[1].querySelector("img")).toBeNull();
    await act(async () => { fireEvent.load(image); });
    observer.intersect(covers[0], false);
    expect(covers[0].querySelector("img")).toBe(image);
  });

  it("reveals a complete image only after decoding finishes", async () => {
    const observer = installObserver();
    let decoded!: () => void;
    installDecode(() => new Promise<void>((resolve) => { decoded = resolve; }));
    const { container } = render(<VoiceComicLibraryView works={[works[0]]} />);
    const cover = container.querySelector(".voice-comic-cover")!;
    observer.intersect(cover);
    const image = cover.querySelector("img")!;
    expect(image).toHaveAttribute("data-ready", "false");
    fireEvent.load(image);
    expect(image).toHaveAttribute("data-ready", "false");
    expect(cover.querySelector(".voice-comic-cover-placeholder")).not.toBeNull();
    await act(async () => decoded());
    expect(image).toHaveAttribute("data-ready", "true");
    expect(cover.querySelector(".voice-comic-cover-placeholder")).toBeNull();
  });

  it("requests a dialog cover immediately even when its card has not entered the viewport", () => {
    const observer = installObserver();
    const { container } = render(<VoiceComicLibraryView works={[works[0]]} />);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "查看作品 作品 A" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("img", { name: "作品 A 封面" })).toHaveAttribute("src", "/covers/A.jpg");
    expect(observer.entries).toHaveLength(1);
    expect(container.querySelector(".voice-comic-card img")).toBeNull();
  });

  it("uses the existing failure placeholder if the image cannot decode", async () => {
    vi.useFakeTimers();
    const observer = installObserver();
    installDecode(async () => { throw new Error("decode failed"); });
    const { container } = render(<VoiceComicLibraryView works={[works[0]]} />);
    observer.intersect(container.querySelector(".voice-comic-cover")!);
    await exhaustRetries(container.querySelector(".voice-comic-cover")!, true);
    expect(screen.getByText("封面暂不可用")).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.queryByText("暂无封面")).toBeNull();
  });

  it("resets a changed cover and ignores the previous cover's late decode result", async () => {
    const observer = installObserver();
    const decoders: Array<() => void> = [];
    installDecode(() => new Promise<void>((resolve) => { decoders.push(resolve); }));
    const { container, rerender } = render(<VoiceComicLibraryView works={[works[0]]} />);
    observer.intersect(container.querySelector(".voice-comic-cover")!);
    fireEvent.load(container.querySelector("img")!);
    rerender(<VoiceComicLibraryView works={[{ ...works[0], coverUrl: "/covers/new.jpg" }]} />);
    expect(container.querySelector("img")).toBeNull();
    observer.intersect(container.querySelector(".voice-comic-cover")!);
    const replacement = container.querySelector("img")!;
    fireEvent.load(replacement);
    await act(async () => decoders[0]());
    expect(replacement).toHaveAttribute("src", "/covers/new.jpg");
    expect(replacement).toHaveAttribute("data-ready", "false");
    await act(async () => decoders[1]());
    expect(replacement).toHaveAttribute("data-ready", "true");
  });

  it("still requests and decodes a cover under StrictMode", async () => {
    const observer = installObserver();
    installDecode(async () => {});
    const { container } = render(<StrictMode><VoiceComicLibraryView works={[works[0]]} /></StrictMode>);
    observer.intersect(container.querySelector(".voice-comic-cover")!);
    const image = container.querySelector("img")!;
    fireEvent.load(image);
    await waitFor(() => expect(image).toHaveAttribute("data-ready", "true"));
  });

  it("automatically retries a transient failure and stops retrying after success", async () => {
    vi.useFakeTimers();
    const observer = installObserver();
    const decode = installDecode(async () => {});
    const { container } = render(<VoiceComicLibraryView works={[works[0]]} />);
    const cover = container.querySelector(".voice-comic-cover")!;
    observer.intersect(cover);
    const first = cover.querySelector("img")!;
    fireEvent.error(first);
    expect(cover.querySelector("img")).toBeNull();
    expect(screen.queryByText("封面暂不可用")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    const retry = cover.querySelector("img")!;
    expect(retry).not.toBe(first);
    await act(async () => { fireEvent.load(retry); });
    expect(retry).toHaveAttribute("data-ready", "true");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(cover.querySelector("img")).toBe(retry);
    expect(decode).toHaveBeenCalledOnce();
  });

  it("recovers a failed card after the same URL succeeds in its detail dialog", async () => {
    vi.useFakeTimers();
    const observer = installObserver();
    installDecode(async () => {});
    const { container } = render(<VoiceComicLibraryView works={[works[0]]} />);
    const cover = container.querySelector(".voice-comic-card .voice-comic-cover")!;
    observer.intersect(cover);
    await exhaustRetries(cover);
    expect(screen.getByText("封面暂不可用")).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(cover.querySelector("img")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查看作品 作品 A" }));
    const detail = within(screen.getByRole("dialog")).getByRole("img");
    await act(async () => { fireEvent.load(detail); });
    const recovered = cover.querySelector("img")!;
    expect(recovered).toHaveAttribute("src", "/covers/A.jpg");
    expect(recovered).toHaveAttribute("data-ready", "false");
    expect(screen.queryByText("封面暂不可用")).toBeNull();
    await act(async () => { fireEvent.load(recovered); });
    fireEvent.click(screen.getByRole("button", { name: "关闭作品详情" }));
    expect(cover.querySelector("img")).toBe(recovered);
    expect(recovered).toHaveAttribute("data-ready", "true");
    expect(container.querySelector("button button")).toBeNull();
  });

  it("cancels an unfinished offscreen image, ignores its late decode, and restores it on return", async () => {
    const observer = installObserver();
    const decoders: Array<() => void> = [];
    installDecode(() => new Promise<void>((resolve) => { decoders.push(resolve); }));
    const { container } = render(<VoiceComicLibraryView works={[works[0]]} />);
    const cover = container.querySelector(".voice-comic-cover")!;
    observer.intersect(cover);
    const first = cover.querySelector("img")!;
    fireEvent.load(first);
    observer.intersect(cover, false);
    expect(cover.querySelector("img")).toBeNull();
    expect(first).not.toHaveAttribute("src");
    await act(async () => decoders[0]());
    expect(cover.querySelector("img")).toBeNull();
    observer.intersect(cover);
    const replacement = cover.querySelector("img")!;
    expect(replacement).not.toBe(first);
    expect(replacement).toHaveAttribute("data-ready", "false");
    fireEvent.load(replacement);
    await act(async () => decoders[1]());
    expect(replacement).toHaveAttribute("data-ready", "true");
    observer.intersect(cover, false);
    expect(cover.querySelector("img")).toBe(replacement);
  });

  it("starts a fresh finite retry cycle when a failed cover reenters the viewport", async () => {
    vi.useFakeTimers();
    const observer = installObserver();
    const { container } = render(<VoiceComicLibraryView works={[works[0]]} />);
    const cover = container.querySelector(".voice-comic-cover")!;
    observer.intersect(cover);
    await exhaustRetries(cover);
    observer.intersect(cover, false);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(cover.querySelector("img")).toBeNull();
    observer.intersect(cover);
    expect(cover.querySelector("img")).not.toBeNull();
    await exhaustRetries(cover);
    expect(screen.getByText("封面暂不可用")).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["focus", "visibilitychange"])("retries a failed visible cover on page return: %s", async (event) => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const observer = installObserver();
    const { container } = render(<VoiceComicLibraryView works={[works[0]]} />);
    const cover = container.querySelector(".voice-comic-cover")!;
    observer.intersect(cover);
    await exhaustRetries(cover);
    act(() => { (event === "focus" ? window : document).dispatchEvent(new Event(event)); });
    expect(cover.querySelector("img")).toHaveAttribute("src", "/covers/A.jpg");
    expect(screen.queryByText("封面暂不可用")).toBeNull();
  });

  it("cleans up pending retries and safely mounts a different URL under StrictMode", async () => {
    vi.useFakeTimers();
    const observer = installObserver();
    const { container, rerender, unmount } = render(<StrictMode><VoiceComicLibraryView works={[works[0]]} /></StrictMode>);
    observer.intersect(container.querySelector(".voice-comic-cover")!);
    fireEvent.error(container.querySelector("img")!);
    expect(vi.getTimerCount()).toBe(1);
    rerender(<StrictMode><VoiceComicLibraryView works={[{ ...works[0], coverUrl: "/covers/replacement.jpg" }]} /></StrictMode>);
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(container.querySelector("img")).toBeNull();
    observer.intersect(container.querySelector(".voice-comic-cover")!);
    expect(container.querySelector("img")).toHaveAttribute("src", "/covers/replacement.jpg");
    fireEvent.error(container.querySelector("img")!);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
