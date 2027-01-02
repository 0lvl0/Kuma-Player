import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkCard } from "../../../src/renderer/components/WorkCard";
import { ComicCover } from "../../../src/renderer/components/ComicCover";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const work: LibraryWorkSummary = {
  id: "voice-comic:test:work-1", sourceType: "manual", externalId: null, rjCode: null,
  workKind: "folder", language: "unknown", creator: null, title: "测试漫画", coverPath: null,
  audioCount: 0, videoCount: 2, imageCount: 0, hasSubtitles: false, progress: 0,
  mediaFiles: [], subtitleFiles: [], metadataJson: null,
};
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("最近播放来源与媒体类型", () => {
  it.each([
    ["https://api.asmr-200.com", "asmr", "ASMR.ONE", "音声/01.WAV", "音声"],
    ["https://library.test", "kikoeru", "Kikoeru", "视频/02.MP4", "视频"],
    ["https://library.test", "kikoeru", "Kikoeru", undefined, "音视频"],
  ])("混合作品按上次播放的文件标记类型，%s %s %s %s", (path, key, name, lastPlayedRelativePath, media) => {
    const remote = { ...work, id: "kikoeru:root-1:123", sourceType: "kikoeru" as const, rootPaths: [path],
      filesDeferred: true, audioCount: 1, lastPlayedRelativePath };
    render(<WorkCard work={remote} recent matchedAudio="01.wav" onSelect={vi.fn()} />);
    expect(screen.getByRole("article")).toHaveAttribute("data-recent-source", key);
    expect(screen.getByText(media)).toBeVisible();
    expect(screen.getByText("音轨 · 01.wav").closest("small")).toHaveTextContent(`${name} · 音轨 · 01.wav`);
  });

  it.each([
    ["local", "本地音声漫画"],
    ["server", "远程音声漫画"],
  ])("同名漫画标明来源 %s 并保留版本和进度，离开最近播放时去掉角标", (id, source) => {
    const comic = { ...work, id: `voice-comic:${id}:work-1`, progress: 0.5, metadataJson: { voiceComicLastPlayedMediaId: "last" } };
    const { rerender } = render(<WorkCard work={comic} recent distinguishSource showProgress onSelect={vi.fn()} />);
    expect(screen.getByRole("article")).toHaveAttribute("data-recent-source", "comic");
    expect(screen.getByText("漫画")).toBeVisible();
    expect(screen.getByText(source).closest("small")).toHaveTextContent(`${source} · 日文原版`);
    expect(screen.getByRole("button", { name: `打开作品 测试漫画 · ${source}` })).toHaveAccessibleDescription("播放进度 50%");
    rerender(<WorkCard work={comic} showProgress onSelect={vi.fn()} />);
    expect(screen.getByRole("article")).not.toHaveAttribute("data-recent-source");
    expect(screen.queryByText("漫画")).toBeNull();
    expect(screen.getByText(`${source} · 日文原版`)).toBeVisible();
  });

  it("离线下载和本地作品分开标记，没有播放类型信息时不猜测", () => {
    const local = { ...work, id: "local:root-1:abc", sourceType: "local" as const, videoCount: 0 };
    const { rerender } = render(<WorkCard work={local} recent onSelect={vi.fn()} />);
    expect(screen.getByRole("article")).toHaveAttribute("data-recent-source", "local");
    expect(screen.queryByRole("img", { name: "已缓存到本地" })).toBeNull();
    expect(screen.queryByText(/^(音声|视频|音视频)$/)).toBeNull();
    rerender(<WorkCard work={{ ...local, id: "local:offline:abc", audioCount: 1 }} recent onSelect={vi.fn()} />);
    expect(screen.getByRole("article")).toHaveAttribute("data-recent-source", "offline");
    expect(screen.getByText("音声")).toBeVisible();
    const check = screen.getByRole("img", { name: "已缓存到本地" });
    expect(check.closest("small")?.textContent).toBe("");
    rerender(<WorkCard work={{ ...local, id: "local:offline:abc", creator: "听风社" }} onSelect={vi.fn()} />);
    expect(screen.getByText("听风社")).toContainElement(screen.getByRole("img", { name: "已缓存到本地" }));
  });

  it("按音轨搜索时，已缓存作品只在音轨名前显示一个绿勾", () => {
    const offline = { ...work, id: "local:offline:test", sourceType: "local" as const };
    render(<WorkCard work={offline} matchedAudio="雨声.wav" compactTrack onSelect={vi.fn()} />);
    const check = screen.getByRole("img", { name: "已缓存到本地" });
    expect(check.closest("small")).toHaveTextContent(/^雨声\.wav$/);
  });

  it.each([
    [1, 0, "SOU", "音声"], [0, 1, "MNG", "漫画"], [0, 1, null, "视频"], [1, 1, null, "音视频"],
  ] as const)("已缓存卡片按作品类型显示小标和总时长 %s %s %s", (audioCount, videoCount, workType, label) => {
    const offline = { ...work, id: "local:offline:test", sourceType: "local" as const,
      language: "zh", audioCount, videoCount, lastPlayedRelativePath: "01.mp3", hasSubtitles: true,
      metadataJson: { workType, genres: ["日常"], durationMs: 654000, circle: "听风社" } };
    render(<WorkCard work={offline} onSelect={vi.fn()} />);
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.getByLabelText("作品总时长 10:54")).toBeVisible();
    expect(screen.getByText("中文 · 听风社")).toContainElement(screen.getByRole("img", { name: "已缓存到本地" }));
    expect(screen.getByRole("button", { name: "按标签筛选 日常" })).toBeVisible();
  });
});

describe("recent voice-comic card labels", () => {
  it.each([
    { edition: "translated", label: "汉化版" },
    { edition: "original", label: "日文原版" },
    { edition: "unknown", label: "日文原版" },
    { edition: undefined, label: "日文原版" },
  ])("shows the last played version as $label for $edition", ({ edition, label }) => {
    render(<WorkCard work={{ ...work, metadataJson: {
      voiceComicLastPlayedMediaId: "last-video", voiceComicEditions: { "last-video": edition },
    } }} onSelect={vi.fn()} />);
    expect(screen.getByText(`远程音声漫画 · ${label}`)).toBeVisible();
    expect(screen.queryByText("已同步")).toBeNull();
    expect(screen.queryByText(/手动|未知|有字幕|无字幕/)).toBeNull();
  });

  it("omits a version label when no last played version was recorded", () => {
    render(<WorkCard work={{ ...work, metadataJson: { voiceComicEditions: { first: "translated", second: "original" } } }} onSelect={vi.fn()} />);
    expect(screen.getByText("远程音声漫画")).toBeVisible();
    expect(screen.queryByText(/手动|未知|有字幕|无字幕/)).toBeNull();
  });

  it("preserves source and language and shows the caption badge only for subtitled works", () => {
    const audio = { ...work, id: "manual:work-1" };
    const { rerender } = render(<WorkCard work={audio} onSelect={vi.fn()} />);
    expect(screen.getByText("手动 · 未知语言")).toBeVisible();
    expect(screen.queryByTitle("有字幕")).toBeNull();
    expect(screen.queryByText(/音声漫画/)).toBeNull();
    rerender(<WorkCard work={{ ...audio, hasSubtitles: true }} onSelect={vi.fn()} />);
    expect(screen.getByTitle("有字幕")).toBeVisible();
  });

  it("recovers a recent comic card when the same URL succeeds on another surface", async () => {
    vi.useFakeTimers();
    const recentWork = { ...work, coverPath: "/covers/recent-comic.jpg" };
    const card = <div className="work-grid-viewport"><WorkCard work={recentWork} onSelect={vi.fn()} /></div>;
    const { container, rerender } = render(<>{card}</>);
    const frame = container.querySelector(".work-card .cover")!;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      fireEvent.error(frame.querySelector("img")!);
      if (attempt < 2) await act(async () => { await vi.advanceTimersByTimeAsync(attempt === 0 ? 700 : 1800); });
    }
    expect(screen.getByText("封面暂不可用")).toBeInTheDocument();
    rerender(<>{card}<div id="detail-cover"><ComicCover url={recentWork.coverPath} title={work.title!} immediate /></div></>);
    await act(async () => { fireEvent.load(container.querySelector("#detail-cover img")!); });
    const recovered = frame.querySelector("img")!;
    expect(recovered).toHaveAttribute("src", recentWork.coverPath);
    expect(recovered).toHaveAttribute("data-ready", "false");
    await act(async () => { fireEvent.load(recovered); });
    expect(recovered).toHaveAttribute("data-ready", "true");
    expect(screen.queryByText("封面暂不可用")).toBeNull();
    expect(container.querySelector("button button")).toBeNull();
  });

  it("只在本地 JPEG 卡片请求缩略图，打开详情仍传原图", () => {
    const base = "http://127.0.0.1:34861/kuma/123abc/987def/";
    const local = { ...work, id: "local:sample", sourceType: "local" as const, coverPath: base + "file.JPEG" };
    const onSelect = vi.fn();
    const { container, rerender } = render(<WorkCard work={local} onSelect={onSelect} />);
    expect(container.querySelector(".cover img")).toHaveAttribute("src", base + "preview.jpg");
    fireEvent.click(screen.getByRole("button", { name: "打开作品 测试漫画" }));
    expect(onSelect).toHaveBeenCalledWith(local);
    expect(local.coverPath).toBe(base + "file.JPEG");
    rerender(<WorkCard work={{ ...local, coverPath: base + "file.gif" }} onSelect={onSelect} />);
    expect(container.querySelector(".cover img")).toHaveAttribute("src", base + "file.gif");
  });

  it("retains the native image path for ordinary audio cards", () => {
    const { container } = render(<WorkCard work={{ ...work, id: "local:work-1", coverPath: "/audio-cover.jpg" }} onSelect={vi.fn()} />);
    const image = container.querySelector(".cover img")!;
    expect(image).toHaveAttribute("src", "/audio-cover.jpg");
    expect(image).toHaveAttribute("loading", "lazy");
    expect(image).not.toHaveAttribute("data-ready");
  });
});
