import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkDetail } from "../../../src/renderer/components/WorkDetail";
import type { WorkSummary } from "../../../src/renderer/components/types";

function makeWork(id: string, paths: string[]): WorkSummary {
  return {
    id, sourceType: "local", externalId: null, rjCode: null, title: "海岸", workKind: "folder",
    language: "ja", creator: null, coverPath: null, audioCount: paths.length, imageCount: 0, videoCount: 0,
    hasSubtitles: false, progress: 0, metadataJson: null, subtitleFiles: [],
    mediaFiles: paths.map(relativePath => ({
      type: "audio", path: "/" + relativePath, relativePath, url: "file:///" + relativePath,
    })),
  };
}

const work = makeWork("local:1", [
  "正篇/原音/01 海风.mp3",
  "正篇\\原音\\02 车站.mp3",
  "番外/原音/03 日落.mp3",
  "正篇/原音/04 夜雨.mp3",
  "05 晨曦.mp3",
]);
const props = { onBack: vi.fn(), onSelectSubtitle: vi.fn() };
const tracks = () => screen.getAllByRole("button", { name: /^播放音轨 / });
const firstFolder = () => screen.getAllByRole("button", { name: /^正篇\/原音/ })[0];
afterEach(() => vi.unstubAllGlobals());

it("音轨和文件树仅对当前版本使用播放时长，切轨后还原目录时长", () => {
  const album = makeWork("local:duration", ["MP3/雨声.mp3", "WAV/雨声.wav"]);
  for (const track of album.mediaFiles) track.durationMs = 1_473_000;
  const view = (index: number, activeDurationSeconds: number) =>
    <WorkDetail {...props} work={album} onSelectMedia={vi.fn()}
      activeAudio={{ ...album.mediaFiles[index] }} activeDurationSeconds={activeDurationSeconds} />;
  const { rerender } = render(view(0, 1472.999));
  const check = (mp3: string, wav: string) => {
    expect(screen.getByRole("button", { name: "播放音轨 雨声.mp3" })).toHaveTextContent(mp3);
    expect(screen.getByRole("button", { name: "播放音轨 雨声.wav" })).toHaveTextContent(wav);
  };
  check("24:32", "24:33");
  fireEvent.click(screen.getByRole("tab", { name: "文件 2" }));
  check("24:32", "24:33");
  rerender(view(1, 1474.1));
  check("24:33", "24:34");
  rerender(view(1, 0));
  check("24:33", "24:33");
});

it("按音轨后缀在标题前标注格式，收起目录后保留去重的格式", () => {
  const album = makeWork("local:formats", [
    "原音/01 海风.Mp3", "原音\\02 海风.WAV", "原音/03 海风.flac", "原音/04 夜雨.wave",
    "MP3/05 车站.mp3", "附录/06 版本.2", "附录/07 无后缀",
  ]);
  render(<WorkDetail {...props} work={album} onSelectMedia={vi.fn()} />);
  const folder = screen.getByRole("button", { name: /^原音/ });
  const formats = (el: HTMLElement) => Array.from(el.querySelectorAll("[data-track-format]"), tag => tag.textContent);
  expect(tracks().map(formats)).toEqual([["MP3"], ["WAV"], ["FLAC"], ["WAV"], ["MP3"], [], []]);
  expect(within(tracks()[0]).getByText("海风").previousElementSibling).toHaveTextContent("MP3");
  expect(within(tracks()[3]).getByText("夜雨")).toHaveAttribute("title", "04 夜雨.wave");
  expect(within(tracks()[5]).getByText("版本.2")).toBeVisible();
  expect(screen.getByRole("button", { name: /^MP3/ }).textContent?.match(/MP3/g)).toHaveLength(1);
  fireEvent.click(folder);
  expect(formats(folder)).toEqual(["MP3", "WAV", "FLAC"]);
  expect(folder).toHaveAttribute("aria-expanded", "false");
});

it("交错的同路径分组、同名子目录及主目录可独立收起，原序号和首轨不变", () => {
  const select = vi.fn();
  render(<WorkDetail {...props} work={work} onSelectMedia={select} />);
  const folder = firstFolder();
  expect(folder).toHaveAttribute("aria-expanded", "true");
  expect(folder).toHaveTextContent("2 条");
  expect(tracks()).toHaveLength(5);
  const list = document.getElementById(folder.getAttribute("aria-controls")!)!;
  expect(within(list).getAllByRole("button")).toHaveLength(2);

  fireEvent.click(folder);
  expect(folder).toHaveAttribute("aria-expanded", "false");
  expect(list).not.toBeVisible();
  expect(list.children).toHaveLength(0);
  expect(tracks().map(track => track.dataset.queueItem)).toEqual(work.mediaFiles.slice(2).map(item => item.path));
  expect(within(tracks()[0]).getByText("03")).toBeVisible();
  expect(within(tracks()[0]).getByText("日落")).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: /番外\/原音/ }));
  fireEvent.click(screen.getByRole("button", { name: /主目录/ }));
  expect(tracks()).toHaveLength(1);
  expect(select).not.toHaveBeenCalled();
  fireEvent.click(tracks()[0]);
  fireEvent.click(screen.getByRole("button", { name: "播放第一轨 01 海风.mp3" }));
  expect(select.mock.calls).toEqual([[work.mediaFiles[3]], [work.mediaFiles[0]]]);
});

it("折叠后仍提示当前音轨，切换播放项目后提示同步，展开恢复行高亮", () => {
  const play = vi.fn();
  const view = render(<WorkDetail {...props} work={work} onSelectMedia={play} activeAudio={{ ...work.mediaFiles[1] }} />);
  fireEvent.click(firstFolder());
  expect(firstFolder()).toHaveAccessibleName(/当前音轨 02 车站.mp3/);
  view.rerender(<WorkDetail {...props} work={work} onSelectMedia={play} activeAudio={work.mediaFiles[2]} />);
  expect(firstFolder()).not.toHaveAccessibleName(/当前音轨/);
  const next = screen.getByRole("button", { name: /番外\/原音/ });
  fireEvent.click(next);
  expect(next).toHaveAccessibleName(/当前音轨 03 日落.mp3/);
  fireEvent.click(next);
  expect(tracks()[0]).toHaveAttribute("aria-current", "true");
  expect(play).not.toHaveBeenCalled();
});

it("手机端连续点击和切换标签后保留各目录状态，切换作品重置", () => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true, platform: "ios" });
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const play = vi.fn();
  const view = render(<WorkDetail {...props} work={work} onSelectMedia={play} />);
  const folder = firstFolder();
  for (let index = 0; index < 5; index++) fireEvent.click(folder);
  fireEvent.click(screen.getByRole("tab", { name: "文件 5" }));
  fireEvent.click(screen.getByRole("tab", { name: "音轨 5" }));
  expect(firstFolder()).toHaveAttribute("aria-expanded", "false");
  view.rerender(<WorkDetail {...props} work={{ ...work, mediaFiles: [...work.mediaFiles] }} onSelectMedia={play} />);
  expect(firstFolder()).toHaveAttribute("aria-expanded", "false");
  view.rerender(<WorkDetail {...props} work={{ ...work, id: "local:2" }} onSelectMedia={play} />);
  expect(firstFolder()).toHaveAttribute("aria-expanded", "true");
  expect(tracks()).toHaveLength(5);
  expect(play).not.toHaveBeenCalled();
});

it("仅含主目录音轨的作品保留原有的直接列表", () => {
  render(<WorkDetail {...props} work={makeWork("local:root", ["01 海风.mp3"])} onSelectMedia={vi.fn()} />);
  expect(screen.queryByRole("button", { name: /主目录/ })).toBeNull();
  expect(within(tracks()[0]).getByText("MP3")).toBeVisible();
});
