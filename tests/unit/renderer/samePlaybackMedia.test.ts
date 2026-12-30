import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LibraryMediaItem } from "../../../src/shared/types";
import { samePlaybackMedia } from "../../../src/renderer/samePlaybackMedia";

const comic = { id: "voice-comic:test:work:1" };
const nonce = "123abc00".repeat(4);
const digest = "abc45600".repeat(8);
const prefix = `http://127.0.0.1:54321/kuma/${nonce}/${digest}.`;
const id = "voice-comic:test:media:original";
const active: LibraryMediaItem = {
  id, type: "video", path: id, relativePath: "原版.mp4", url: prefix + "old_".repeat(32) + "/file.mp4",
};
const renewed = { ...active, url: prefix + "new-".repeat(32) + "/file.mp4" };

beforeEach(() => { vi.stubGlobal("dlsitePlayer", { isTauri: true }); });
afterEach(() => { vi.unstubAllGlobals(); });

it("仅在 Tauri 复用同一漫画视频重新签发的媒体地址", () => {
  expect(samePlaybackMedia(comic, renewed, comic.id, active)).toBe(true);
  expect(samePlaybackMedia(comic, renewed, "voice-comic:test:work:2", active)).toBe(false);
  const other = { id: "kikoeru:1:2" };
  expect(samePlaybackMedia(other, renewed, other.id, active)).toBe(false);
  vi.stubGlobal("dlsitePlayer", { isTauri: false });
  expect(samePlaybackMedia(comic, renewed, comic.id, active)).toBe(false);
  expect(samePlaybackMedia(other, active, other.id, active)).toBe(true);
});

it("版本、路径、类型、播放源和大小变化均不可忽略", () => {
  const changes: Partial<LibraryMediaItem>[] = [
    { id: id + "-2" }, { path: id + "-2" }, { relativePath: "汉化.mp4" },
    { type: "audio" }, { streamUrl: "https://example.test/play" }, { sizeBytes: 3500 },
  ];
  for (const change of changes) {
    expect(samePlaybackMedia(comic, { ...renewed, ...change }, comic.id, active)).toBe(false);
  }
  expect(samePlaybackMedia(comic, { ...renewed, type: "audio" }, comic.id, { ...active, type: "audio" })).toBe(false);
  expect(samePlaybackMedia(comic, { ...renewed, id: undefined }, comic.id, { ...active, id: undefined })).toBe(false);
});

it("网关端口、实例、授权摘要和文件扩展名必须相同", () => {
  for (const url of [
    renewed.url.replace("54321", "54322"), renewed.url.replace(nonce, "c".repeat(32)),
    renewed.url.replace(digest, "d".repeat(64)), renewed.url.replace(".mp4", ".mkv"),
    renewed.url + "?token=other", renewed.url + "#fragment", prefix + "x/file.mp4",
  ]) {
    expect(samePlaybackMedia(comic, { ...renewed, url }, comic.id, active)).toBe(false);
  }
});

it("相同外链前缀、图片地址或非规范摘要不得复用", () => {
  for (const base of [
    prefix.replace("127.0.0.1", "cdn.example.test"), prefix.replace("127.0.0.1", "localhost"),
    prefix.replace("54321", "99999"), prefix.replace(digest, "image" + digest),
    prefix.replace(digest, digest.slice(1)), prefix.replace(digest, "z".repeat(64)),
  ]) {
    const previous = { ...active, url: active.url.replace(prefix, base) };
    const next = { ...renewed, url: renewed.url.replace(prefix, base) };
    expect(samePlaybackMedia(comic, next, comic.id, previous)).toBe(false);
  }
});
