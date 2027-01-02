import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { DesktopContextMenus } from "../../../src/renderer/components/DesktopContextMenus";
import { WorkDetail } from "../../../src/renderer/components/WorkDetail";
import { detailTurn } from "../../../src/renderer/hooks/useDetailPager";
import { clearWorkImages } from "../../../src/renderer/hooks/workImages";
import { useMobileBack } from "../../../src/renderer/mobile/useMobileBack";
import { AsmrPlaylistEditor } from "../../../src/renderer/components/AsmrPlaylistEditor";
import { DetailCollectionButton } from "../../../src/renderer/components/DetailCollectionButton";
import type { WorkSummary } from "../../../src/renderer/components/types";

const work: WorkSummary = {
  id: "dlsite:RJ01000001",
  sourceType: "dlsite",
  externalId: "RJ01000001",
  rjCode: "RJ01000001",
  workKind: "folder",
  language: "ja",
  creator: "サンプルサークル",
  title: "サンプル音声",
  coverPath: null,
  audioCount: 1,
  imageCount: 1,
  videoCount: 1,
  hasSubtitles: true,
  progress: 0,
  mediaFiles: [
    {
      type: "audio",
      path: "/library/RJ01000001/track.wav",
      relativePath: "01_WAV/track.wav",
      url: "file:///library/RJ01000001/track.wav",
      durationMs: 123_000,
      sizeBytes: 12_582_912,
    },
    {
      type: "video",
      path: "/library/RJ01000001/sample.mp4",
      relativePath: "sample.mp4",
      url: "file:///library/RJ01000001/sample.mp4",
    },
    {
      type: "image",
      path: "/library/RJ01000001/cover.jpg",
      relativePath: "cover.jpg",
      url: "file:///library/RJ01000001/cover.jpg",
    },
  ],
  subtitleFiles: [
    {
      path: "/library/RJ01000001/track.srt",
      relativePath: "track.srt",
      url: "file:///library/RJ01000001/track.srt",
    },
  ],
  metadataJson: {
    circle: "メタサークル",
    voiceActors: ["声優A", "声優B"],
    genres: ["ASMR", "舔耳"],
  },
};

describe("WorkDetail", () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("右键音轨和视频可以排到下一首或末尾，不触发直接播放", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const enqueue = vi.fn(), play = vi.fn();
    render(<><DesktopContextMenus onEnqueue={enqueue} />
      <WorkDetail work={work} onBack={vi.fn()} onSelectMedia={play} onSelectSubtitle={vi.fn()} /></>);
    fireEvent.contextMenu(screen.getByRole("button", { name: "播放音轨 track.wav" }));
    expect(screen.getByRole("menuitem", { name: "复制文件名" })).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "下一首播放" }));
    expect(enqueue).toHaveBeenLastCalledWith(work.mediaFiles[0].path, "next");
    fireEvent.click(screen.getByRole("tab", { name: /视频/ }));
    fireEvent.contextMenu(screen.getByRole("button", { name: "播放视频 sample.mp4" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "追加到末尾" }));
    expect(enqueue).toHaveBeenLastCalledWith(work.mediaFiles[1].path, "end");
    expect(play).not.toHaveBeenCalled();
  });

  it.each(["桌面", "手机", "平板竖屏"])("%s详情保留三个主操作，刷新在右上角，两个菜单分别打开对应入口", async layout => {
    const invoke = vi.fn().mockResolvedValue({ serviceUrl: "", hasToken: false });
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: layout !== "桌面", supportsNasDownload: true, invoke });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: layout === "手机" || (layout === "平板竖屏" && query.includes("orientation: portrait")),
    }));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const onSelectMedia = vi.fn();
    const cache = vi.fn();
    const refresh = vi.fn();
    const root = {
      id: 7, type: "kikoeru", name: "ASMR.ONE", path: "https://api.asmr-200.com", status: "available",
      workDirectoryDepth: 1, workCount: 1, lastScannedAt: null, lastSeenAt: null, lastError: null,
    } as const;
    const album = { ...work, id: "kikoeru:root-7:1000001", sourceType: "kikoeru" as const, rootPaths: [root.path],
      coverPath: "file:///first.jpg" };
    const { container } = render(<QueryClientProvider client={new QueryClient()}>
      <AsmrPlaylistEditor root={root} username={null} onLogin={vi.fn()}>
        <WorkDetail onBack={vi.fn()} onSelectMedia={onSelectMedia} onSelectSubtitle={vi.fn()}
          activeAudio={work.mediaFiles[0]} onDownload={cache} onRefreshFiles={refresh}
          nativeDownloadRoot={{ ...root, id: 9, path: "https://library.test" }}
          collectionAction={<DetailCollectionButton work={album} collections={[]} onAdd={vi.fn()} />}
          work={album} />
      </AsmrPlaylistEditor>
      </QueryClientProvider>
    );
    const stage = container.querySelector(".work-detail-hero[data-tauri-stage]")!;
    const code = screen.getByRole("button", { name: "复制番号 RJ01000001" });
    expect(code.parentElement?.parentElement).toBe(stage);
    expect(code.parentElement).toContainElement(screen.getByRole("link", { name: "在 DLsite 打开 RJ01000001" }));
    fireEvent.click(code);
    await screen.findByText("已复制");
    expect(writeText).toHaveBeenCalledWith("RJ01000001");
    const toolbar = container.querySelector(".work-detail-toolbar-actions");
    const reload = screen.getByRole("button", { name: "刷新数据" });
    expect(toolbar).toContainElement(reload);
    fireEvent.click(reload);
    expect(refresh).toHaveBeenCalledOnce();
    const play = screen.getByRole("button", { name: "从第 1 轨继续 track.wav" });
    const add = screen.getByRole("button", { name: "添加到播放列表" });
    const download = screen.getByRole("button", { name: "下载" });
    expect(within(play.parentElement!).getAllByRole("button")).toEqual([play, add, download]);
    expect(play.closest(".work-detail-hero")).toBe(stage);
    fireEvent.click(add);
    fireEvent.click(screen.getByRole("menuitem", { name: "Kuma 播放列表" }));
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭列表选择" }));
    expect(add).toHaveFocus();
    fireEvent.keyDown(add, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("menuitem", { name: "ASMR.ONE 在线列表" }));
    fireEvent.keyDown(screen.getByRole("dialog", { name: "加入 ASMR.ONE 播放列表" }), { key: "Escape" });
    fireEvent.click(download);
    expect(screen.getByRole("menuitem", { name: "保存到资源库" })).toBeEnabled();
    fireEvent.click(screen.getByRole("menuitem", { name: "缓存到本地" }));
    expect(cache).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadNativeTargets, expect.anything());
    fireEvent.click(play);
    expect(onSelectMedia).toHaveBeenCalledWith(work.mediaFiles[0], { resume: true });
    fireEvent.click(screen.getByRole("tab", { name: "视频 1" }));
    fireEvent.click(screen.getByRole("button", { name: "播放视频 sample.mp4" }));
    expect(onSelectMedia).toHaveBeenLastCalledWith(work.mediaFiles[1]);
    fireEvent.wheel(stage.querySelector(".work-detail-cover")!, { deltaX: 80 });
    expect(stage.querySelector(".work-detail-cover")).toHaveAttribute("src", work.mediaFiles[2].url);
  });

  it("Tauri 仅在实测标题超过三行时展开，缩放和更换标题后重新判断", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    let resize!: () => void;
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect = disconnect;
    });
    const props = { onBack: vi.fn(), onSelectMedia: vi.fn(), onSelectSubtitle: vi.fn() };
    const title = "标题".repeat(100);
    const { rerender, unmount } = render(<WorkDetail {...props} work={{ ...work, title }} />);
    const heading = screen.getByRole("heading", { name: title });
    heading.style.lineHeight = "20px";
    let height = 60;
    Object.defineProperty(heading, "scrollHeight", { get: () => height });
    act(() => resize());
    expect(screen.queryByRole("button", { name: "展开标题" })).toBeNull();
    height = 80;
    act(() => resize());
    const toggle = screen.getByRole("button", { name: "展开标题" });
    expect(toggle).toHaveAttribute("aria-controls", heading.id);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(heading).toHaveAttribute("data-expanded", "true");
    expect(screen.getByRole("button", { name: "收起标题" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(heading).not.toHaveAttribute("data-expanded");
    fireEvent.click(toggle);
    height = 40;
    act(() => resize());
    expect(heading).not.toHaveAttribute("data-expanded");
    expect(screen.queryByRole("button", { name: /展开标题|收起标题/ })).toBeNull();
    height = 80;
    act(() => resize());
    fireEvent.click(screen.getByRole("button", { name: "展开标题" }));
    rerender(<WorkDetail {...props} work={{ ...work, title: "换一个长标题".repeat(50) }} />);
    expect(screen.getByRole("button", { name: "展开标题" })).toHaveAttribute("aria-expanded", "false");
    unmount();
    expect(disconnect).toHaveBeenCalled();
  });

  it.each(["标题","作者"])("切换作品时不把原来的%s草稿保存给新作品", field => {
    const props={onBack:vi.fn(),onSelectMedia:vi.fn(),onSelectSubtitle:vi.fn(),onUpdateWork:vi.fn()};
    const a={...work,sourceType:"local" as const};
    const b={...a,id:"local:other",title:"作品二"};
    const {rerender}=render(<WorkDetail {...props} work={a}/>);
    fireEvent.click(screen.getByRole("button",{name:"编辑"+field}));
    const draft=screen.getByRole("textbox",{name:"作品"+field});
    fireEvent.change(draft,{target:{value:"未提交内容"}});
    rerender(<WorkDetail {...props} work={b}/>);
    fireEvent.blur(draft);
    expect(screen.queryByDisplayValue("未提交内容")).toBeNull();
    expect(props.onUpdateWork).not.toHaveBeenCalledWith(expect.objectContaining({stableId:b.id}));
  });

  it.each(["win32", "ios"])("%s 同一作品刷新时，未输入就失焦不会写回旧标题和作者", platform => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, platform, isMobile: platform === "ios" });
    const onUpdateWork = vi.fn();
    const props = { onBack: vi.fn(), onSelectMedia: vi.fn(), onSelectSubtitle: vi.fn(), onUpdateWork };
    const local = { ...work, sourceType: "local" as const };
    const { rerender } = render(<WorkDetail {...props} work={local} />);
    for (const field of ["标题", "作者"]) {
      fireEvent.click(screen.getByRole("button", { name: "编辑" + field }));
      const input = screen.getByRole("textbox", { name: "作品" + field });
      rerender(<WorkDetail {...props} work={{ ...local, title: "新标题", metadataJson: { circle: "社团" + field } }} />);
      fireEvent.blur(input);
    }
    expect(onUpdateWork).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "新标题" })).toBeVisible();
    expect(screen.getByText("社团作者")).toBeVisible();
  });

  it("Tauri 详情保留本地编辑、声优和长标签筛选", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const onUpdateWork = vi.fn();
    const onMetadataFilter = vi.fn();
    const onTagFilter = vi.fn();
    const genres = Array.from({ length: 9 }, (_, index) => "长标签".repeat(12) + index);
    render(<WorkDetail work={{ ...work, sourceType: "local", metadataJson: { ...work.metadataJson, genres } }}
      onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()} onUpdateWork={onUpdateWork}
      onMetadataFilter={onMetadataFilter} onTagFilter={onTagFilter} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑标题" }));
    const input = screen.getByRole("textbox", { name: "作品标题" });
    fireEvent.change(input, { target: { value: "本地作品" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onUpdateWork).toHaveBeenCalledWith({ stableId: work.id, title: "本地作品" });
    fireEvent.click(screen.getByRole("button", { name: "按详情声优筛选 声優A" }));
    expect(onMetadataFilter).toHaveBeenCalledWith("声優A");
    fireEvent.click(screen.getByRole("button", { name: "+1" }));
    fireEvent.click(screen.getByRole("button", { name: "按详情标签筛选 " + genres[8] }));
    expect(onTagFilter).toHaveBeenCalledWith(genres[8]);
  });

  it.each([
    ["1727574", "RJ01727574"],
    ["12345", "RJ012345"],
  ])("copies the complete code for legacy Kikoeru ID %s and links to DLsite", async (externalId, code) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      work={{ ...work, sourceType: "kikoeru", externalId, rjCode: null }} />);

    const copyButton = screen.getByRole("button", { name: `复制番号 ${code}` });
    expect(copyButton.firstChild).toBe(copyButton.querySelector('svg[aria-hidden="true"]'));
    expect(copyButton).toHaveTextContent(code);
    const link = screen.getByRole("link", { name: `在 DLsite 打开 ${code}` });
    expect(link).toHaveAttribute("href", `https://www.dlsite.com/home/work/=/product_id/${code}.html`);
    expect(link).toHaveAttribute("target", "_blank");
    fireEvent.click(copyButton);
    expect(writeText).toHaveBeenCalledWith(code);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("已复制"));
  });

  it("reports clipboard failure and allows copying again", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()} work={work} />);

    fireEvent.click(screen.getByRole("button", { name: "复制番号 RJ01000001" }));
    expect(await screen.findByText("复制失败，请重试")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "复制番号 RJ01000001" }));
    expect(await screen.findByText("已复制")).toBeVisible();
  });

  it("does not invent a DLsite link or copy action for an unidentified local folder", () => {
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      work={{ ...work, sourceType: "local", externalId: null, rjCode: null }} />);
    expect(screen.queryByRole("button", { name: /复制番号/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /DLsite/ })).toBeNull();
  });

  it("renders a media-focused hero and plays the first track", () => {
    const onSelectMedia = vi.fn();
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={onSelectMedia} onSelectSubtitle={vi.fn()} work={work} />);

    expect(screen.getByRole("img", { name: "サンプル音声 封面" })).toHaveAttribute(
      "src",
      "file:///library/RJ01000001/cover.jpg",
    );
    expect(screen.queryByLabelText("作品媒体统计")).toBeNull();
    expect(screen.getByRole("tab", { name: "音轨 1" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "图片 1" })).toBeVisible();
    expect(screen.getByText("track")).toHaveAttribute("title", "track.wav");
    expect(screen.getAllByText("01_WAV")).toHaveLength(2);
    expect(screen.getByText("2:03")).toBeTruthy();

    const play = screen.getByRole("button", { name: "播放第一轨 track.wav" });
    expect(play).toHaveTextContent(/^播放$/);
    expect(play).toHaveAttribute("title", "01_WAV/track.wav");
    expect(screen.getByRole("button", { name: "播放第一个视频 sample.mp4" })).toHaveTextContent("播放第一个视频");
    fireEvent.click(play);
    expect(onSelectMedia).toHaveBeenCalledWith(work.mediaFiles[0]);
  });

  it("keeps the full filename in the tooltip and file browser when shortening an audio title", () => {
    const fileName = "01 海岸.夜.WAV";
    const track = { ...work.mediaFiles[0], relativePath: fileName };
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      work={{ ...work, mediaFiles: [track], subtitleFiles: [] }} />);
    expect(screen.getByText("海岸.夜")).toHaveAttribute("title", fileName);
    fireEvent.click(screen.getByRole("tab", { name: "文件 1" }));
    expect(screen.getByText(fileName)).toBeVisible();
  });

  it("在详情封面上滑动可逐张浏览去重后的图片，切换作品后回到封面", () => {
    const props = { onBack: vi.fn(), onSelectMedia: vi.fn(), onSelectSubtitle: vi.fn() };
    const pictures = ["cover", "page2", "page3", "page4"].map(name => ({
      type: "image" as const, relativePath: name + ".jpg", path: "/" + name, url: "file:///" + name + ".jpg",
    }));
    const item = { ...work, coverPath: pictures[0].url, mediaFiles: [work.mediaFiles[0], ...pictures] };
    const { container, rerender } = render(<WorkDetail {...props} work={item} />);
    const cover = () => container.querySelector(".work-detail-cover")!;
    fireEvent.wheel(cover(), { deltaX: 60, deltaY: 120 });
    fireEvent.wheel(cover(), { deltaX: 60, ctrlKey: true });
    expect(cover()).toHaveAttribute("src", pictures[0].url);
    let time = 0;
    for (const [deltaX, index] of [[80, 1], [80, 2], [80, 3], [80, 0], [-80, 3], [-80, 2]]) {
      const event = new WheelEvent("wheel", { bubbles: true, deltaX });
      time += 100;
      Object.defineProperty(event, "timeStamp", { value: time });
      fireEvent(cover(), event);
      expect(cover()).toHaveAttribute("src", pictures[index].url);
    }
    expect(props.onSelectMedia).not.toHaveBeenCalled();
    rerender(<WorkDetail {...props} work={{ ...item, id: "other" }} />);
    expect(cover()).toHaveAttribute("src", pictures[0].url);
  });

  it("详情预载相邻图片，快速连翻立即移动并更新页码，过期解码不会抢回画面", async () => {
    vi.useFakeTimers();
    const pictures = Array.from({ length: 8 }, (_, i) => ({
      ...work.mediaFiles[2], relativePath: `${i}.jpg`, path: `/${i}.jpg`, url: `file:///${i}.jpg`,
    }));
    const { container } = render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      work={{ ...work, mediaFiles: pictures }} />);
    const frame = container.querySelector(".work-detail-cover-frame")!;
    const visible = () => frame.querySelector("img.work-detail-cover");
    const picture = (i: number) => frame.querySelector<HTMLImageElement>(`img[src="${pictures[i].url}"]`)!;
    const turn = (timeStamp: number, deltaX = 80) => {
      const event = new WheelEvent("wheel", { bubbles: true, deltaX });
      Object.defineProperty(event, "timeStamp", { value: timeStamp });
      fireEvent(frame, event);
    };
    const original = visible()!;
    fireEvent.load(original);
    expect(frame.querySelectorAll("img")).toHaveLength(3);
    expect(picture(7)).not.toBeVisible();
    const slow = picture(1);
    let decode!: () => void;
    slow.decode = () => new Promise(resolve => { decode = resolve; });
    fireEvent.load(slow);
    turn(100);
    expect(visible()).toBe(slow);
    expect(slow).not.toHaveAttribute("data-ready");
    expect(slow).toHaveAttribute("data-slide", "next");
    expect(frame).toHaveTextContent("2 / 8");
    expect(original).not.toHaveAttribute("hidden");
    act(() => vi.advanceTimersByTime(64));
    turn(200);
    const latest = picture(2);
    expect(visible()).toBe(latest);
    expect(frame).toHaveTextContent("3 / 8");
    expect(latest).toHaveAttribute("data-slide", "next");
    expect(slow).toHaveAttribute("data-outgoing");
    act(() => vi.advanceTimersByTime(320));
    expect(latest).not.toHaveAttribute("data-slide");
    expect(latest).not.toHaveAttribute("data-ready");
    fireEvent.load(latest);
    await act(async () => decode());
    expect(visible()).toBe(latest);
    expect(latest).toHaveAttribute("data-ready");
    expect(latest).not.toHaveAttribute("data-slide");
    expect(frame.querySelector("[data-moving]")).toBeNull();
    expect(frame).toHaveTextContent("3 / 8");
    expect(frame.querySelectorAll("img")).toHaveLength(3);
    turn(300, -80);
    expect(visible()).toBe(slow);
    expect(slow).toHaveAttribute("data-slide", "previous");
    expect(frame).toHaveTextContent("2 / 8");
  });

  it.each([false, true])("12 张详情原图只按需请求，桌面回看不重载，移动端保持相邻窗口 (mobile=%s)", isMobile => {
    vi.useFakeTimers();
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile, platform: isMobile ? "ios" : "darwin" });
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(1920);
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(1440);
    const pictures = Array.from({ length: 12 }, (_, i) => ({
      ...work.mediaFiles[2], relativePath: `${i}.jpg`, path: `/${i}.jpg`, url: `https://example.test/${i}.jpg?sig=a`,
    }));
    const props = { onBack: vi.fn(), onSelectMedia: vi.fn(), onSelectSubtitle: vi.fn() };
    const item = { ...work, mediaFiles: pictures };
    const { container, rerender } = render(<WorkDetail {...props} work={item} />);
    const reel = container.querySelector(".gallery-reel")!;
    const current = () => reel.querySelector<HTMLImageElement>("img.work-detail-cover")!;
    const turn = () => {
      fireEvent.wheel(reel, { deltaX: 1, deltaMode: 2 });
      act(() => vi.advanceTimersByTime(320));
    };
    const seen: HTMLImageElement[] = [];
    expect(reel.querySelectorAll("img")).toHaveLength(3);
    for (const picture of pictures) {
      const node = current();
      expect(node).toHaveAttribute("src", picture.url);
      fireEvent.load(node);
      seen.push(node);
      expect(reel.querySelectorAll("img:not([hidden])")).toHaveLength(1);
      turn();
    }
    if (isMobile) {
      expect(reel.querySelectorAll("img")).toHaveLength(3);
      expect(current()).not.toBe(seen[0]);
      return;
    }
    expect(reel.querySelectorAll("img")).toHaveLength(12);
    for (const node of seen) {
      expect(current()).toBe(node);
      expect(node).toHaveAttribute("data-ready");
      turn();
    }
    // A changed signature invalidates only that original. Don't request
    // the replacement until it actually reaches the active window.
    const revised = pictures.map((picture, i) => i === 4 ? { ...picture, url: picture.url.replace("sig=a", "sig=b") } : picture);
    rerender(<WorkDetail {...props} work={{ ...item, mediaFiles: revised }} />);
    expect(seen[4]).not.toBeInTheDocument();
    expect(reel.querySelectorAll("img")).toHaveLength(11);
    expect(current()).toBe(seen[0]);
    rerender(<WorkDetail {...props} work={{ ...item, id: "another-work" }} />);
    expect(reel).not.toBeInTheDocument();
    expect(container.querySelectorAll(".gallery-reel img")).toHaveLength(3);
  });

  it("全屏复用详情封面，拖动只翻页，单击任意位置或按 Esc 退出并保留选图", () => {
    const select = vi.fn();
    const { container } = render(<WorkDetail onBack={vi.fn()} onSelectMedia={select} onSelectSubtitle={vi.fn()}
      work={{ ...work, coverPath: "file:///main.jpg" }} />);
    const expand = screen.getByRole("button", { name: "全屏查看图片" });
    const image = () => container.querySelector<HTMLImageElement>(".work-detail-cover")!;
    const cover = image();
    fireEvent.load(cover);
    fireEvent.load(container.querySelector(".work-detail-cover-view img[hidden]")!);
    fireEvent.click(expand);
    const viewer = screen.getByRole("dialog", { name: "全屏查看图片" });
    expect(viewer).toHaveFocus();
    expect(viewer.querySelector("button")).toBeNull();
    expect(viewer.querySelector(".work-detail-cover-position")).toHaveAttribute("aria-hidden", "true");
    expect(image()).toBe(cover);
    expect(cover).toHaveStyle({ objectFit: "contain" });
    const reel = viewer.querySelector<HTMLElement>(".gallery-reel")!;
    reel.setPointerCapture = vi.fn();
    for (const [type, clientX] of [["pointerdown", 200], ["pointerup", 20]] as const) {
      fireEvent(reel, Object.assign(new MouseEvent(type, { bubbles: true, clientX }), { isPrimary: true, pointerId: 1 }));
    }
    fireEvent.click(reel);
    expect(viewer).toHaveAttribute("aria-modal", "true");
    expect(image()).toHaveAttribute("src", work.mediaFiles[2].url);
    expect(image()).toHaveAttribute("data-slide", "next");
    expect(viewer.querySelector(".work-detail-cover-position")).not.toHaveAttribute("aria-hidden");
    expect(viewer).toHaveTextContent("2 / 2");
    fireEvent.keyDown(expand, { key: "ArrowLeft" });
    expect(image()).toBe(cover);
    fireEvent.wheel(viewer, { deltaX: 1, deltaMode: 2 });
    const second = image();
    expect(second).not.toBe(cover);
    fireEvent.click(second);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(image()).toBe(second);
    expect(expand).toHaveFocus();
    fireEvent.click(second);
    expect(screen.getByRole("dialog")).toContainElement(second);
    expect(viewer.querySelector(".work-detail-cover-position")).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(viewer);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(expand);
    fireEvent.keyDown(expand, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(select).not.toHaveBeenCalled();
  });

  it.each([false, true])("队列历史未就绪时主按钮不猜曲目，等待可取消且点播仍立即生效 (mobile=%s)", async isMobile => {
    const first = work.mediaFiles[0];
    const next = { ...first, relativePath: "01_WAV/next.wav", path: "/next.wav" };
    let finish!: () => void;
    const read = vi.fn(() => new Promise(resolve => {
      finish = () => resolve({ scope: "local", saved: { track: "0:audio:01_WAV/next.wav" } });
    }));
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile, queueHistory: { read } });
    const props = {
      work: { ...work, mediaFiles: [first, next], lastPlayedRelativePath: first.relativePath },
      onBack: vi.fn(), onSelectMedia: vi.fn(), onSelectSubtitle: vi.fn(), onResolvePlayback: vi.fn(),
    };
    const { rerender } = render(<WorkDetail {...props} />);
    expect(read).toHaveBeenCalledWith(work.id, true);
    expect(screen.queryByRole("button", { name: /从第 .* 轨继续/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    expect(props.onResolvePlayback).toHaveBeenCalledOnce();
    expect(props.onSelectMedia).not.toHaveBeenCalled();
    rerender(<WorkDetail {...props} preparingPlayback />);
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.wav" }));
    expect(props.onSelectMedia).toHaveBeenCalledWith(first);
    await act(async () => finish());
    fireEvent.click(screen.getByRole("button", { name: "取消准备" }));
    expect(props.onResolvePlayback).toHaveBeenCalledTimes(2);
    expect(props.onSelectMedia).toHaveBeenCalledOnce();
    rerender(<WorkDetail {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "从第 1 轨继续 next.wav" }));
    expect(props.onSelectMedia).toHaveBeenLastCalledWith(next, { resume: true });
    expect(read).toHaveBeenCalledOnce();
  });

  it("历史为空才使用列表记录，正在播放的曲目优先于迟到的历史", async () => {
    const first = work.mediaFiles[0];
    const next = { ...first, relativePath: "01_WAV/next.wav", path: "/next.wav" };
    let finish!: () => void;
    const read = vi.fn()
      .mockResolvedValueOnce({ scope: "local", saved: null })
      .mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ scope: "local", saved: { track: "0:audio:01_WAV/track.wav" } });
      }))
      .mockResolvedValueOnce({ scope: "local", saved: null });
    vi.stubGlobal("dlsitePlayer", { isTauri: true, queueHistory: { read } });
    const props = {
      work: { ...work, mediaFiles: [first, next] },
      onBack: vi.fn(), onSelectMedia: vi.fn(), onSelectSubtitle: vi.fn(), onResolvePlayback: vi.fn(),
    };
    const { rerender } = render(<WorkDetail {...props} lastPlayedRelativePath={first.relativePath} />);
    expect(await screen.findByRole("button", { name: "从第 2 轨继续 track.wav" })).toBeVisible();
    rerender(<WorkDetail {...props} lastPlayedRelativePath={next.relativePath} />);
    expect(screen.getByRole("button", { name: "播放" })).toBeEnabled();
    rerender(<WorkDetail {...props} activeAudio={next} lastPlayedRelativePath={next.relativePath} />);
    await act(async () => finish());
    expect(screen.getByRole("button", { name: "从第 1 轨继续 next.wav" })).toBeVisible();
    rerender(<WorkDetail {...props} lastPlayedRelativePath={next.relativePath} />);
    expect(await screen.findByRole("button", { name: "从第 1 轨继续 next.wav" })).toBeVisible();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("用旧记录续播视频，保留音频入口，记录对应的文件消失后恢复默认按钮", () => {
    const video = work.mediaFiles[1];
    const next = { ...video, path: "/next.mp4", relativePath: "bonus/next.mp4" };
    const props = { onBack: vi.fn(), onSelectMedia: vi.fn(), onSelectSubtitle: vi.fn() };
    const saved = { ...work, lastPlayedRelativePath: next.relativePath };
    const { rerender } = render(<WorkDetail {...props} work={{ ...saved, mediaFiles: [...work.mediaFiles, next] }} />);
    const resume = screen.getByRole("button", { name: "从第 2 个视频继续 next.mp4" });
    expect(resume).toHaveAttribute("title", "bonus/next.mp4");
    expect(screen.getByRole("button", { name: "播放第一轨 track.wav" })).toBeVisible();
    fireEvent.click(resume);
    expect(props.onSelectMedia).toHaveBeenCalledWith(next, { resume: true });
    rerender(<WorkDetail {...props} work={saved} />);
    expect(screen.queryByRole("button", { name: /从第/ })).toBeNull();
    expect(screen.getByRole("button", { name: "播放第一个视频 sample.mp4" })).toBeVisible();
  });

  it("keeps the displayed order in sync with playback and identifies the active track", () => {
    const original = work.mediaFiles[0];
    const opening = { ...original, path: "/opening.wav", relativePath: "B/opening.wav" };
    const ending = { ...original, path: "/ending.wav", relativePath: "B/ending.wav" };
    const onSelectMedia = vi.fn();
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={onSelectMedia} onSelectSubtitle={vi.fn()}
      activeAudio={{ ...original }} work={{ ...work, mediaFiles: [opening, original, ending] }} />);
    const tracks = screen.getAllByRole("button", { name: /^播放音轨 / });
    expect(tracks[0]).toHaveAttribute("aria-current", "true");
    expect(within(tracks[1]).getByText("ending")).toHaveAttribute("title", "ending.wav");
    expect(within(tracks[2]).getByText("opening")).toHaveAttribute("title", "opening.wav");
    const resume = screen.getByRole("button", { name: "从第 1 轨继续 track.wav" });
    expect(resume).toHaveTextContent("从第 1 轨继续");
    fireEvent.click(resume);
    expect(onSelectMedia).toHaveBeenCalledWith(original, { resume: true });
    fireEvent.click(tracks[2]);
    expect(onSelectMedia).toHaveBeenLastCalledWith(opening);
  });

  it("shows circle, language and timing together without the remote source or duplicate counters", () => {
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      work={{ ...work, sourceType: "kikoeru", mediaFiles: [work.mediaFiles[0]], subtitleFiles: [],
        metadataJson: { release: "2026-11-30", totalDurationMs: 590000 } }} />);
    const stats = screen.getByLabelText("作品媒体统计");
    expect(stats).toHaveTextContent("2026-11-30");
    expect(stats).toHaveTextContent("9:50");
    expect(stats).not.toHaveTextContent(/条音轨|张图片|份字幕|个视频/);
    expect(screen.getByText("サンプルサークル").parentElement).toContainElement(stats);
    expect(screen.getByText("日语")).toBeVisible();
    expect(screen.queryByText("Kikoeru")).toBeNull();
  });

  it("本地缓存详情用绿勾表示缓存状态，社团和语言之间只留一个分隔点", () => {
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      work={{ ...work, id: "local:offline:test", sourceType: "local", metadataJson: {} }} />);
    const check = screen.getByRole("img", { name: "已缓存到本地" });
    expect(check.closest(".work-detail-byline")).toHaveTextContent(/^サンプルサークル·日语$/);
  });

  it("omits unknown metadata while retaining the local author editor", () => {
    const props = { onBack: vi.fn(), onSelectMedia: vi.fn(), onSelectSubtitle: vi.fn(), onUpdateWork: vi.fn() };
    const item = { ...work, creator: null, metadataJson: null, language: "unknown" };
    const { rerender } = render(<WorkDetail {...props} work={{ ...item, sourceType: "kikoeru" }} />);
    expect(screen.queryByText(/未知社团|语言未知|^·$/)).toBeNull();
    rerender(<WorkDetail {...props} work={{ ...item, sourceType: "local" }} />);
    expect(screen.getByText("本地资料库")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "编辑作者" }));
    expect(screen.getByRole("textbox", { name: "作品作者" })).toHaveValue("");
  });

  it("从屏幕边缘滑动也按可见标签顺序翻页，单张封面可直接右滑返回", async () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true, platform: "ios" });
    const back = vi.fn(() => true);
    function Page() {
      useMobileBack(true, back);
      return <div className="mobile-page detail-stack" data-page="detail">
        <WorkDetail work={work} onBack={back} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()} />
      </div>;
    }
    const { container } = render(<Page />);
    vi.spyOn(screen.getByRole("tablist"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 320, 1024, 50));
    const drag = (dx: number, el = screen.getByRole("tabpanel"), clientY = 410) => {
      const start = dx > 0 ? 5 : window.innerWidth - 5;
      const point = (clientX: number) => ({ clientX, clientY, identifier: 1 });
      fireEvent.touchStart(el, { touches: [point(start)] });
      fireEvent.touchMove(el, { touches: [point(start + dx)] });
      fireEvent.touchEnd(el, { touches: [], changedTouches: [point(start + dx)] });
    };
    for (const name of [/视频/, /图片/, /字幕/, /文件/, /文件/]) {
      await act(async () => drag(-190));
      expect(screen.getByRole("tabpanel")).toHaveAccessibleName(name);
    }
    drag(190);
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName(/字幕/);
    expect(back).not.toHaveBeenCalled();
    drag(190, container.querySelector<HTMLElement>(".gallery-reel")!, 160);
    expect(back).toHaveBeenCalledOnce();
  });

  it("iOS 详情收到不可取消的横移也能切页和返回，纵向起手仍交给滚动", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true, platform: "ios" });
    const back = vi.fn(() => true);
    function Page() {
      useMobileBack(true, back);
      return <div className="mobile-page detail-stack" data-page="detail" data-detail-viewport>
        <WorkDetail work={work} onBack={back} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()} />
      </div>;
    }
    render(<Page />);
    vi.spyOn(screen.getByRole("tablist"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 320, 402, 50));
    const swipe = (dx: number, verticalStart = false) => {
      const panel = screen.getByRole("tabpanel");
      const point = (offset: number, dy = 0) => ({ identifier: 1, clientX: 201 + offset, clientY: 430 + dy });
      fireEvent.touchStart(panel, { cancelable: false, touches: [point(0)] });
      if (verticalStart) fireEvent.touchMove(panel, { cancelable: false, touches: [point(1, 24)] });
      for (const offset of [dx / 4, dx / 2, dx]) {
        fireEvent.touchMove(panel, { cancelable: false, touches: [point(offset)] });
      }
      fireEvent.touchEnd(panel, { touches: [], changedTouches: [point(dx)] });
    };
    swipe(-180, true);
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName(/音轨/);
    swipe(-180);
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName(/视频/);
    swipe(180);
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName(/音轨/);
    expect(back).not.toHaveBeenCalled();
    swipe(180);
    expect(back).toHaveBeenCalledOnce();
  });

  it("桌面小作品首帧只建音轨，分批准备后预览和取消不重绘，翻页不重复取图", async () => {
    const readWorkImage = vi.fn(async () => new Uint8Array([255]).buffer);
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: false, platform: "darwin", readWorkImage });
    let blobs = 0;
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL() { return `blob:http://localhost/${++blobs}`; }
      static revokeObjectURL() {}
    });
    const photo = (i: number) => `http://127.0.0.1:3000/kuma/${"a".repeat(32)}/image${String(i).padStart(64, "0")}/file.jpg`;
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", (run: () => void) => window.setTimeout(run, 2));
    vi.stubGlobal("cancelIdleCallback", window.clearTimeout);
    const batch = () => act(() => { vi.advanceTimersByTime(30); });
    const tracks = Array.from({ length: 8 }, (_, i) => ({
      ...work.mediaFiles[0], path: `/${i}.wav`, relativePath: `音频/${i}.wav`,
    }));
    const images = Array.from({ length: 7 }, (_, i) => ({
      ...work.mediaFiles[2], path: `/${i}.jpg`, relativePath: `${i}.jpg`, url: photo(i + 1),
    }));
    const subtitleFiles = Array.from({ length: 24 }, (_, i) => ({
      ...work.subtitleFiles[0], path: `/${i}.srt`, relativePath: `${i}.srt`,
    }));
    const album = { ...work, coverPath: photo(0), mediaFiles: [...tracks, ...images], subtitleFiles };
    const paint = vi.fn(), select = vi.fn(), refresh = vi.fn();
    const view = (onSelectSubtitle: () => void) => <Profiler id="detail" onRender={paint}>
      <div className="detail-stack"><WorkDetail work={album} onBack={vi.fn()} onSelectMedia={select}
        onRefreshFiles={refresh} onSelectSubtitle={onSelectSubtitle} /></div>
    </Profiler>;
    const { container, rerender, unmount } = render(view(select));
    const library = container.querySelector<HTMLElement>(".work-detail-library")!;
    const advance = () => {
      const turn = detailTurn(library, 400, -1);
      if (!turn) throw new Error("相邻分类不可用");
      act(() => turn.preview(true));
      return (commit: boolean) => act(() => {
        turn.preview(false);
        if (commit) turn.select();
      });
    };
    const original = screen.getByRole("tabpanel");
    const track = original.querySelector<HTMLElement>(".work-detail-track-row")!;
    expect(library.querySelector(".work-detail-image-grid, .work-detail-subtitle-list, .work-detail-file-tree")).toBeNull();
    await act(async () => {});
    expect(readWorkImage).toHaveBeenCalledTimes(8);
    batch();
    const tile = library.querySelector<HTMLElement>(".work-detail-image-card")!;
    expect(tile).not.toBeVisible();
    expect(tile.querySelector("img")).toHaveAttribute("src", expect.stringMatching(/^blob:/));
    expect(library.querySelector(".work-detail-subtitle-list, .work-detail-file-tree")).toBeNull();
    batch();
    const subtitle = library.querySelector<HTMLElement>(".work-detail-subtitle-row")!;
    expect(library.querySelectorAll(".work-detail-subtitle-row")).toHaveLength(24);
    expect(library.querySelector(".work-detail-file-tree")).toBeNull();
    batch();
    const tree = library.querySelector<HTMLElement>(".work-detail-file-tree")!;
    expect(tree).not.toBeVisible();
    expect(library.querySelectorAll('[role="tabpanel"]')).toHaveLength(1);
    paint.mockClear();
    const cancel = advance();
    expect(tile).toBeVisible();
    expect(tile.closest("[inert]")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByRole("tabpanel")).toBe(original);
    cancel(false);
    expect(tile).not.toBeVisible();
    expect(paint).not.toHaveBeenCalled();
    advance()(true);
    expect(screen.getByRole("tabpanel")).toContainElement(tile);
    advance()(true);
    expect(screen.getByRole("tabpanel")).toContainElement(subtitle);
    advance()(true);
    expect(screen.getByRole("tabpanel")).toContainElement(tree);
    expect(select).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    const current = vi.fn();
    rerender(view(current));
    fireEvent.click(screen.getByRole("tab", { name: "字幕 24" }));
    fireEvent.click(subtitle);
    expect(current).toHaveBeenCalledWith(subtitleFiles[0]);
    fireEvent.click(screen.getByRole("tab", { name: "音轨 8" }));
    expect(screen.getByRole("tabpanel")).toContainElement(track);
    expect(library.querySelector(".work-detail-image-card")).toBe(tile);
    await act(async () => {});
    expect(readWorkImage).toHaveBeenCalledTimes(8);
    unmount();
    clearWorkImages();
  });

  it.each([false, true])("大目录独立预热图片页，限制后台并发，切换标签保留缩略图 (mobile=%s)", async isMobile => {
    vi.useFakeTimers();
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile, platform: isMobile ? "ios" : "darwin", recoverGateway: vi.fn() });
    const images = Array.from({ length: 17 }, (_, i) => ({
      ...work.mediaFiles[2], path: `/${i}.jpg`, relativePath: `${i}.jpg`,
      url: `http://127.0.0.1:3000/kuma/${"b".repeat(32)}/image${String(i).padStart(96, "0")}/file.jpg`,
    }));
    const subtitleFiles = Array.from({ length: 200 }, (_, i) => ({
      ...work.subtitleFiles[0], path: `/${i}.srt`, relativePath: `${i}.srt`,
    }));
    const album = { ...work, mediaFiles: [work.mediaFiles[0], ...images], subtitleFiles };
    const { container } = render(<div className="detail-stack">
      <WorkDetail work={album} onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()} />
    </div>);
    const pending = () => Array.from(container.querySelectorAll('.work-detail-image-grid img[data-artwork="loading"]'));
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(pending()).toHaveLength(2);
    for (let i = 0; i < 9; ++i) {
      expect(pending().length).toBeLessThanOrEqual(2);
      await act(async () => { pending().forEach(node => fireEvent.load(node)); });
    }
    const tiles = () => Array.from(container.querySelectorAll('.work-detail-image-grid img[data-artwork="ready"]'));
    const before = tiles();
    expect(before).toHaveLength(17);
    expect(before.every(node => node.getAttribute("src")?.endsWith("/preview.jpg"))).toBe(true);
    expect(container.querySelector(".work-detail-file-tree, .work-detail-subtitle-list")).toBeNull();
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName("音轨 1");
    for (const name of [/图片/, /音轨/, /图片/]) fireEvent.click(screen.getByRole("tab", { name }));
    expect(tiles().every((node, i) => node === before[i])).toBe(true);
    expect(tiles()).toHaveLength(17);
  });

  it.each(["desktop", "mobile", "large"])("首帧抢先预览后仅桌面小作品保留相邻页 (%s)", mode => {
    const mobile = mode === "mobile";
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin" });
    vi.useFakeTimers();
    const subtitles = Array.from({ length: mode === "large" ? 120 : 1 }, (_, i) => ({
      ...work.subtitleFiles[0], path: `/${i}.srt`, relativePath: `${i}.srt`,
    }));
    const { container } = render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      work={{ ...work, mediaFiles: [work.mediaFiles[0]], subtitleFiles: subtitles }} />);
    const library = container.querySelector<HTMLElement>(".work-detail-library")!;
    const turn = detailTurn(library, 400, -1);
    if (!turn) throw new Error("字幕预览不可用");
    act(() => turn.preview(true));
    const row = library.querySelector(".work-detail-subtitle-row")!;
    expect(row).toBeVisible();
    act(() => turn.preview(false));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(library.querySelector(".work-detail-subtitle-row")).toBe(mode === "desktop" ? row : null);
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName("音轨 1");
  });

  it.each([true, false])("文件树卸载或收起父目录后仍记得嵌套路径，仅当前作品有效 (mobile=%s)", isMobile => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile });
    const mediaFiles = Array.from({ length: isMobile ? 2 : 97 }, (_, i) => ({
      ...work.mediaFiles[0], path: `/${i}.wav`, relativePath: `专辑/正篇/原声/${i}.wav`,
    }));
    const album = { ...work, mediaFiles, subtitleFiles: [] };
    const props = { onBack: vi.fn(), onSelectMedia: vi.fn(), onSelectSubtitle: vi.fn() };
    const { container, rerender } = render(<WorkDetail {...props} work={album} />);
    const openFiles = () => fireEvent.click(screen.getByRole("tab", { name: /文件/ }));
    const toggle = (name: string) => fireEvent.click(screen.getByLabelText(name));
    openFiles();
    toggle("展开文件夹 正篇");
    toggle("展开文件夹 原声");
    expect(screen.getByText("1.wav")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: /音轨/ }));
    expect(container.querySelector(".work-detail-file-tree")).toBeNull();
    const refreshed = mediaFiles.slice();
    refreshed[1] = { ...refreshed[1], relativePath: "专辑/正篇/原声/更新.wav", path: "/更新.wav" };
    rerender(<WorkDetail {...props} work={{ ...album, mediaFiles: refreshed }} />);
    openFiles();
    expect(screen.getByText("更新.wav")).toBeVisible();
    expect(screen.queryByText("1.wav")).toBeNull();
    toggle("收起文件夹 专辑");
    fireEvent.click(screen.getByRole("tab", { name: /音轨/ }));
    openFiles();
    toggle("展开文件夹 专辑");
    expect(screen.getByText("更新.wav")).toBeVisible();
    rerender(<WorkDetail {...props} work={{ ...album, id: "other" }} />);
    openFiles();
    expect(screen.getByRole("button", { name: "展开文件夹 正篇" })).toBeVisible();
    expect(screen.queryByText("1.wav")).toBeNull();
  });

  it("skips empty categories in keyboard navigation and falls back when a refresh removes a tab", () => {
    const props = { onBack: vi.fn(), onSelectMedia: vi.fn(), onSelectSubtitle: vi.fn() };
    const item = { ...work, mediaFiles: [work.mediaFiles[0]] };
    const { rerender } = render(<WorkDetail {...props} work={item} />);
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    fireEvent.keyDown(screen.getByRole("tab", { name: "音轨 1" }), { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "字幕 1" })).toHaveFocus();
    rerender(<WorkDetail {...props} work={{ ...item, subtitleFiles: [] }} />);
    expect(screen.getByRole("tab", { name: "音轨 1" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName("音轨 1");
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    rerender(<WorkDetail {...props} work={{ ...item, mediaFiles: [], subtitleFiles: [] }} />);
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("tabpanel")).toBeNull();
    expect(screen.getByText("未发现媒体文件。")).toBeVisible();
  });

  it("moves focus and selection together when navigating the detail tabs by keyboard", () => {
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()} work={work} />);
    const tabs = screen.getAllByRole("tab");
    const move = (from: number, key: string, to: number) => {
      fireEvent.keyDown(tabs[from], { key });
      expect(tabs[from]).toHaveAttribute("tabindex", "-1");
      expect(tabs[to]).toHaveFocus();
      expect(tabs[to]).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("tabpanel").id).toBe(tabs[to].getAttribute("aria-controls"));
    };
    move(0, "ArrowLeft", 4);
    move(4, "ArrowRight", 0);
    move(0, "End", 4);
    move(4, "Home", 0);
  });

  it.each(["win32", "darwin"])("%s commits once on Enter without relying on WebView blur and also saves on focus loss", (platform) => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, platform });
    const onUpdateWork = vi.fn();
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      onUpdateWork={onUpdateWork} work={{ ...work, sourceType: "local" }} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑标题" }));
    const title = screen.getByRole("textbox", { name: "作品标题" });
    vi.spyOn(title, "blur").mockImplementation(() => {});
    fireEvent.change(title, { target: { value: "新的作品名" } });
    fireEvent.keyDown(title, { key: "Enter" });
    expect(onUpdateWork).toHaveBeenCalledExactlyOnceWith({ stableId: work.id, title: "新的作品名" });
    expect(title).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "编辑作者" }));
    const creator = screen.getByRole("textbox", { name: "作品作者" });
    fireEvent.change(creator, { target: { value: " 作者甲 " } });
    fireEvent.blur(creator);
    expect(onUpdateWork).toHaveBeenCalledTimes(2);
    expect(onUpdateWork).toHaveBeenLastCalledWith({ stableId: work.id, creator: "作者甲" });
  });

  it.each([
    ["win32", "作者"],
    ["darwin", "标题"],
    ["ios", "作者"],
    ["android", "标题"],
  ])("%s 编辑%s时输入法不结束编辑，确认后即使同步失焦也只保存一次", (platform, field) => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, platform, isMobile: platform === "ios" || platform === "android" });
    const onUpdateWork = vi.fn();
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      onUpdateWork={onUpdateWork} work={{ ...work, sourceType: "local" }} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑" + field }));
    const input = screen.getByRole("textbox", { name: "作品" + field });
    fireEvent.change(input, { target: { value: "听海" } });
    for (const key of ["Enter", "Escape"]) {
      expect(fireEvent.keyDown(input, { key, isComposing: false, keyCode: 229 })).toBe(true);
      expect(input).toHaveFocus();
      expect(input).toHaveValue("听海");
      expect(onUpdateWork).not.toHaveBeenCalled();
    }
    fireEvent.change(input, { target: { value: "听海声" } });
    onUpdateWork.mockImplementation(() => input.blur());
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    expect(onUpdateWork).toHaveBeenCalledExactlyOnceWith({
      stableId: work.id, [field === "标题" ? "title" : "creator"]: "听海声",
    });
    expect(input).not.toBeInTheDocument();
  });

  it.each(["win32", "darwin"])("%s ignores Enter while composing and cancels an edit with Escape", (platform) => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, platform });
    const onUpdateWork = vi.fn();
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      onUpdateWork={onUpdateWork} work={{ ...work, sourceType: "local" }} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑标题" }));
    const input = screen.getByRole("textbox", { name: "作品标题" });
    fireEvent.change(input, { target: { value: "听海" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.getByRole("heading", { name: work.title! })).toBeVisible();
    expect(onUpdateWork).not.toHaveBeenCalled();
  });

  it("marks a completely cached remote track in both work views and removes the mark after a cache change", async () => {
    const invoke = vi.fn().mockResolvedValue([0]);
    let refresh: (() => void) | undefined;
    vi.stubGlobal("dlsitePlayer", {
      supportsMediaCache: true,
      invoke,
      on: vi.fn((channel, listener) => {
        if (channel === channels.mediaCacheCompletenessChanged) refresh = listener;
        return vi.fn();
      }),
    });
    const streamUrl = "https://media.example/track.wav";
    const remoteTrack = { ...work.mediaFiles[0], streamUrl };
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      work={{ ...work, mediaFiles: [remoteTrack, ...work.mediaFiles.slice(1)] }} />);

    const track = () => screen.getByRole("button", { name: "播放音轨 track.wav" });
    expect(await within(track()).findByTitle("临时缓存完整")).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(channels.mediaCacheAudioStatus, {
      workId: work.id,
      tracks: [{ url: streamUrl, sizeBytes: remoteTrack.sizeBytes }],
    });
    fireEvent.click(screen.getByRole("tab", { name: "文件 4" }));
    expect(within(track()).getByTitle("临时缓存完整")).toBeVisible();

    invoke.mockResolvedValue([]);
    refresh?.();
    await waitFor(() => expect(within(track()).queryByTitle("临时缓存完整")).toBeNull());
  });

  it("shows real image thumbnails and opens the selected image preview", () => {
    const onSelectMedia = vi.fn();
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={onSelectMedia} onSelectSubtitle={vi.fn()} work={work} />);

    fireEvent.click(screen.getByRole("tab", { name: "图片 1" }));

    expect(screen.getByRole("img", { name: "サンプル音声 图片 1：cover.jpg" })).toHaveAttribute(
      "src",
      "file:///library/RJ01000001/cover.jpg",
    );
    fireEvent.click(screen.getByRole("button", { name: "预览图片 cover.jpg" }));
    expect(onSelectMedia).toHaveBeenCalledWith(work.mediaFiles[2]);
  });

  it("lists subtitle files and selects subtitles", () => {
    const onSelectSubtitle = vi.fn();
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={onSelectSubtitle} work={work} />);

    fireEvent.click(screen.getByRole("tab", { name: "字幕 1" }));
    fireEvent.click(screen.getByRole("button", { name: "加载字幕 track.srt" }));
    expect(onSelectSubtitle).toHaveBeenCalledWith(work.subtitleFiles[0]);
  });

  it("keeps video selection available in the complete file tab without mounting a preview", () => {
    const onSelectMedia = vi.fn();
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={onSelectMedia} onSelectSubtitle={vi.fn()} work={work} />);

    fireEvent.click(screen.getByRole("tab", { name: "文件 4" }));

    expect(screen.getByText("sample.mp4")).toBeTruthy();
    expect(screen.getByText("cover.jpg")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "播放视频 sample.mp4" }));
    expect(onSelectMedia).toHaveBeenCalledWith(work.mediaFiles[1], { folderQueue: [work.mediaFiles[1]] });
    expect(screen.getByRole("tab", { name: "视频 1" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByLabelText("视频播放器")).toBeNull();
  });

  it("shows a dedicated video list without an inline preview", () => {
    const onSelectMedia = vi.fn();
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={onSelectMedia} onSelectSubtitle={vi.fn()} work={work} />);

    fireEvent.click(screen.getByRole("tab", { name: "视频 1" }));

    expect(screen.getByRole("tab", { name: "视频 1" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("视频列表")).toBeTruthy();
    expect(screen.queryByLabelText("视频播放器")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "播放视频 sample.mp4" }));
    expect(onSelectMedia).toHaveBeenCalledWith(work.mediaFiles[1]);
    expect(screen.getByRole("button", { name: "播放视频 sample.mp4" })).toHaveAttribute("aria-current", "true");
    expect(screen.queryByLabelText("视频播放器")).toBeNull();
  });

  it("keeps the selected video available after browsing another detail tab", () => {
    const onSelectMedia = vi.fn();
    render(
      <WorkDetail
        onBack={vi.fn()}
        onSelectMedia={onSelectMedia}
        onSelectSubtitle={vi.fn()}
        work={work}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "视频 1" }));
    fireEvent.click(screen.getByRole("button", { name: "播放视频 sample.mp4" }));
    fireEvent.click(screen.getByRole("tab", { name: "图片 1" }));

    expect(onSelectMedia).toHaveBeenCalledWith(work.mediaFiles[1]);
    expect(screen.queryByLabelText("视频播放器")).toBeNull();
  });

  it("defaults video-only works to video and offers a first-video hero action", () => {
    const videoOnlyWork: WorkSummary = {
      ...work,
      id: "folder:video-only",
      audioCount: 0,
      imageCount: 0,
      hasSubtitles: false,
      mediaFiles: [work.mediaFiles[1]],
      subtitleFiles: [],
    };
    const onSelectMedia = vi.fn();
    render(
      <WorkDetail
        onBack={vi.fn()}
        onSelectMedia={onSelectMedia}
        onSelectSubtitle={vi.fn()}
        work={videoOnlyWork}
      />,
    );

    expect(screen.getByRole("tab", { name: "视频 1" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByLabelText("视频播放器")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "播放第一个视频 sample.mp4" }));
    expect(onSelectMedia).toHaveBeenCalledWith(work.mediaFiles[1]);
  });

  it("keeps locally scanned RJ works editable and labels their source as local", () => {
    const onUpdateWork = vi.fn();
    const localWork: WorkSummary = {
      ...work,
      id: "local:RJ01000001",
      sourceType: "local",
    };
    render(
      <WorkDetail
        onBack={vi.fn()}
        onSelectMedia={vi.fn()}
        onSelectSubtitle={vi.fn()}
        onUpdateWork={onUpdateWork}
        work={localWork}
      />,
    );

    expect(screen.getByText("本地资料库")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "编辑标题" }));
    fireEvent.change(screen.getByRole("textbox", { name: "作品标题" }), {
      target: { value: "已编辑的本地作品" },
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "作品标题" }), { key: "Enter" });

    expect(onUpdateWork).toHaveBeenCalledWith({
      stableId: "local:RJ01000001",
      title: "已编辑的本地作品",
    });
  });

  it("renders normalized metadata fields as detail chips", () => {
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()} work={work} />);

    expect(screen.getByText("メタサークル")).toBeTruthy();
    expect(screen.getByText("声優A")).toBeTruthy();
    expect(screen.getByText("声優B")).toBeTruthy();
    expect(screen.getByText("ASMR")).toBeTruthy();
    expect(screen.getByText("舔耳")).toBeTruthy();
  });

  it("filters the library from detail metadata chips", () => {
    const onMetadataFilter = vi.fn();
    render(
      <WorkDetail
        onBack={vi.fn()}
        onMetadataFilter={onMetadataFilter}
        onSelectMedia={vi.fn()}
        onSelectSubtitle={vi.fn()}
        work={work}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "按详情标签筛选 ASMR" }));
    expect(onMetadataFilter).toHaveBeenCalledWith("ASMR");

    fireEvent.click(screen.getByRole("button", { name: "按详情社团筛选 メタサークル" }));
    expect(onMetadataFilter).toHaveBeenCalledWith("メタサークル");

    fireEvent.click(screen.getByRole("button", { name: "按详情声优筛选 声優A" }));
    expect(onMetadataFilter).toHaveBeenCalledWith("声優A");
  });

  it("groups a single labeled DLsite link with the copy button beside playback", () => {
    render(<WorkDetail onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()} work={work}
      collectionAction={<button type="button">添加到 Kuma 播放列表</button>} />);
    expect(screen.queryByRole("button", { name: "添加到 Kuma 播放列表" })).toBeNull();
    expect(screen.getByRole("heading", { name: work.title! }).parentElement).toHaveClass("work-detail-title-row");

    const copy = screen.getByRole("button", { name: "复制番号 RJ01000001" });
    const link = screen.getByRole("link");
    expect(copy.closest(".work-detail-actions")).toContainElement(link);
    expect(link).toHaveTextContent("DLsite");
    expect(link).toHaveAccessibleName("在 DLsite 打开 RJ01000001");
    expect(link).toHaveAttribute("rel", "noreferrer");
    expect(link).toHaveAttribute(
      "href",
      "https://www.dlsite.com/home/work/=/product_id/RJ01000001.html",
    );
  });
});
