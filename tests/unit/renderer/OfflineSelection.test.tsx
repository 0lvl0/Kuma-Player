import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { OfflineSelection } from "../../../src/renderer/components/OfflineSelection";
import type { LibraryMediaItem, LibraryWorkSummary } from "../../../src/shared/types";

const mib = 1024 ** 2;
const resource = (relativePath: string, id: string, sizeBytes?: number) => ({
  relativePath, id, sizeBytes, path: "https://example.invalid/file?token=x", url: "stream",
});
const track = (relativePath: string, id: string, sizeBytes?: number): LibraryMediaItem =>
  ({ ...resource(relativePath, id, sizeBytes), type: "audio" });
const sub = resource("字幕/01.lrc", "s1", 1024);
const work: LibraryWorkSummary = {
  id: "kikoeru:root-1:9", sourceType: "kikoeru", workKind: "folder", externalId: "9", title: "测试",
  creator: null, coverPath: null, rjCode: null, language: "ja", metadataJson: null,
  audioCount: 3, videoCount: 1, imageCount: 1, hasSubtitles: true, progress: 0,
  mediaFiles: [
    { ...track("含 SE/MP3/01.mp3", "a1", 2 * mib), matchedSubtitle: sub },
    track("含 SE/MP3/02.mp3", "a2", mib),
    { ...track("无 SE/WAV/01.WAV", "a3", 40 * mib), matchedSubtitle: sub },
    { ...resource("视频.mp4", "v1", 6 * mib), type: "video" },
    { ...resource("插画.png", "i1"), type: "image" },
  ],
  subtitleFiles: [sub],
};
const options = () => ({ work, saved: [], busy: false, availableBytes: 500 * mib, onDownload: vi.fn() });
const select = (path: string) => screen.getByRole("checkbox", { name: "选择 " + path });
const submit = () => screen.getByRole("button", { name: "下载所选文件" });

it("默认全不选，按含 SE / 无 SE 版本和单轨勾选，字幕可独立添加和取消", () => {
  const props = options();
  render(<OfflineSelection {...props} />);
  expect(screen.queryByRole("button", { name: "全选" })).toBeNull();
  expect(screen.queryAllByRole("checkbox", { checked: true })).toHaveLength(0);
  expect(submit()).toBeDisabled();
  fireEvent.click(select("含 SE/MP3"));
  expect(select("无 SE/WAV")).not.toBeChecked();
  expect(select(sub.relativePath)).not.toBeChecked();
  expect(screen.getByText("已选 2 项 · 3.0 MB")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "展开 含 SE/MP3" }));
  fireEvent.click(select("含 SE/MP3/02.mp3"));
  expect(select("含 SE")).toBePartiallyChecked();
  fireEvent.click(select("无 SE/WAV"));
  fireEvent.click(screen.getByRole("button", { name: "勾选匹配字幕（1）" }));
  expect(select(sub.relativePath)).toBeChecked();
  fireEvent.click(select(sub.relativePath));
  expect(select(sub.relativePath)).not.toBeChecked();
  fireEvent.click(select("无 SE/WAV"));
  fireEvent.click(select(sub.relativePath));
  fireEvent.click(submit());
  expect(props.onDownload).toHaveBeenCalledExactlyOnceWith([
    { relativePath: "含 SE/MP3/01.mp3", id: "a1" }, { relativePath: sub.relativePath, id: "s1" },
  ]);
  fireEvent.click(screen.getByRole("button", { name: "清空选择" }));
  expect(submit()).toBeDisabled();
});

it("首次下载不能只选图片和字幕，空间不明时提示，已知空间不足时保留 100 MiB", () => {
  const props = options();
  const { rerender } = render(<OfflineSelection {...props} availableBytes={null} />);
  fireEvent.click(select("插画.png"));
  fireEvent.click(select(sub.relativePath));
  expect(screen.getByText(/首次下载/)).toBeInTheDocument();
  expect(submit()).toBeDisabled();
  expect(screen.getByText(/暂时无法读取可用空间/)).toBeInTheDocument();
  expect(screen.getByText(/有 1 个文件大小未知/)).toBeInTheDocument();
  fireEvent.click(select("视频.mp4"));
  fireEvent.click(select(sub.relativePath));
  expect(submit()).toBeEnabled();
  rerender(<OfflineSelection {...props} availableBytes={106 * mib} />);
  expect(submit()).toBeDisabled();
  expect(screen.getByText(/空间不足/)).toBeInTheDocument();
  fireEvent.click(select("插画.png"));
  expect(submit()).toBeEnabled();
  rerender(<OfflineSelection {...props} availableBytes={106 * mib - 1} />);
  expect(submit()).toBeDisabled();
  rerender(<OfflineSelection {...props} busy />);
  expect(submit()).toBeDisabled();
  expect(select("视频.mp4")).toBeDisabled();
});

it("补充下载跳过已有、同名冲突、格式不支持和无编号的文件，能补选已有音轨的字幕", () => {
  const props = options();
  const album = { ...work, mediaFiles: [...work.mediaFiles,
    track("含 SE/MP3/03.aac", "unsupported"), track("含 SE/MP3/04.mp3", ""),
    track("含 SE/MP3/05.mp3", "one"), track("含 SE/MP3/05.mp3", "two")] };
  render(<OfflineSelection {...props} work={album} saved={[
    { relativePath: "含 SE/MP3/01.mp3", type: "audio", sizeBytes: 2 * mib },
  ]} />);
  fireEvent.click(screen.getByRole("button", { name: "展开 含 SE/MP3" }));
  for (const name of ["01.mp3", "03.aac", "04.mp3", "05.mp3"]) expect(select("含 SE/MP3/" + name)).toBeDisabled();
  expect(screen.getByText("已下载")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /勾选匹配字幕/ }));
  expect(submit()).toBeEnabled();
  fireEvent.click(select("含 SE"));
  fireEvent.click(submit());
  expect(props.onDownload).toHaveBeenCalledExactlyOnceWith([
    { relativePath: "含 SE/MP3/02.mp3", id: "a2" }, { relativePath: sub.relativePath, id: "s1" },
  ]);
});

it("换作品、同路径换文件或文件已保存后，旧选择不会自动提交", () => {
  const props = options();
  const { rerender } = render(<OfflineSelection {...props} />);
  fireEvent.click(select("视频.mp4"));
  const replacement = { ...work, mediaFiles: work.mediaFiles.map(file =>
    file.type === "video" ? { ...file, id: "replacement" } : file) };
  rerender(<OfflineSelection {...props} work={replacement} />);
  expect(submit()).toBeDisabled();
  fireEvent.click(select("视频.mp4"));
  rerender(<OfflineSelection {...props} work={replacement}
    saved={[{ relativePath: "视频.mp4", type: "video", sizeBytes: 6 * mib }]} />);
  expect(submit()).toBeDisabled();
  fireEvent.click(select("含 SE"));
  rerender(<OfflineSelection {...props} work={{ ...work, id: "kikoeru:root-1:10" }} />);
  expect(submit()).toBeDisabled();
  rerender(<OfflineSelection {...props} work={{ ...work, sourceType: "local" }} />);
  expect(screen.queryByRole("button", { name: "下载所选文件" })).toBeNull();
});
