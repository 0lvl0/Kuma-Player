import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexStore } from "../../../server/store";
import { scanVoiceComicLibrary } from "../../../server/voiceComics/catalog";

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: execFileMock, default: { execFile: execFileMock } }));

let root: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "voice-comic-catalog-")));
  execFileMock.mockReset();
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function write(relativePath: string, content = "fixture") {
  const absolutePath = path.join(root, relativePath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content);
  return absolutePath;
}

describe("scanVoiceComicLibrary", () => {
  it("同 RJ 多目录和根层视频合为一作，保留所有真实文件及独立稳定 ID", async () => {
    const paths = await Promise.all([
      write("RJ99000001 原版/movie.mp4", "original"),
      write("RJ99000001 汉化/movie.mp4", "translated"),
      write("RJ99000001_chn.mp4", "root-video"),
      write("RJ99000001 原版/bonus.mp3", "audio"),
      write("RJ99000001 汉化/movie.srt", "text"),
      write("RJ99000001 原版/images/cover.jpg", "image"),
      write("RJ99000001 音频补充/track.flac", "bonus-audio"),
    ]);
    const first = await scanVoiceComicLibrary(root);
    const second = await scanVoiceComicLibrary(root);
    expect(first.works).toHaveLength(1);
    const work = first.works[0]!;
    expect(work).toMatchObject({ id: "voice-comic:RJ99000001", rjCode: "RJ99000001", title: "RJ99000001" });
    const videoSources = await Promise.all(["RJ99000001 原版", "RJ99000001 汉化", "RJ99000001_chn.mp4"]
      .map((name) => fs.stat(path.join(root, name))));
    const earliestSource = Math.min(...videoSources.map((stat) => stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs));
    expect(work.sourceCreatedAt).toBe(new Date(earliestSource).toISOString());
    expect(work.files.map((file) => file.absolutePath).sort()).toEqual(paths.sort());
    expect(new Set(work.files.map((file) => file.id)).size).toBe(7);
    expect(work.files.every((file) => /^voice-comic-file-[a-f0-9]{64}$/.test(file.id))).toBe(true);
    expect(work.files.map((file) => file.id)).toEqual(second.works[0]!.files.map((file) => file.id));
    const cover = work.files.find((file) => file.type === "image")!;
    expect(work.coverAssetId).toBe(cover.id);
    const editions = work.metadataJson!.voiceComicEditions as Record<string, string>;
    expect(work.files.filter((file) => file.type === "video").map((file) => editions[file.id]).sort())
      .toEqual(["original", "translated", "translated"]);
    expect(work.metadataJson!.voiceComicSources).toHaveLength(4);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("元数据原名优先、每个编号只补充一次，并规范社团和标签", async () => {
    await write("RJ01234567 甲/one.mp4");
    await write("RJ01234567 乙/two.mp4");
    const metadata = Object.freeze({
      work_name: " 海辺からの手紙 ", title: "另一名称", circle: { name: "潮汐社" }, tags: [{ name: "日常" }, "旅行"],
      voiceComicEditions: { injected: "translated" },
    });
    const enrich = vi.fn().mockResolvedValue(metadata);
    const index = await scanVoiceComicLibrary(root, { enrich });
    expect(enrich).toHaveBeenCalledExactlyOnceWith("RJ01234567");
    expect(index.works[0]).toMatchObject({
      title: "海辺からの手紙", circle: "潮汐社", creator: "潮汐社",
      metadataJson: { work_name: " 海辺からの手紙 ", genres: ["日常", "旅行"] },
    });
    expect(index.works[0]!.metadataJson!.voiceComicEditions).not.toHaveProperty("injected");
    expect(metadata.circle).toEqual({ name: "潮汐社" });
  });

  it("无码目录与根层视频使用稳定路径哈希，并排除没有视频的来源", async () => {
    await write("自定义故事/movie.mkv");
    await write("单片.webm");
    await write("BJ123456/story.mp4");
    await write("VJ123456/story.mp4");
    await write("RJ999999 音频包/track.mp3");
    await write("RJ999999 音频包/readme.txt");
    await write("root-note.txt");
    const index = await scanVoiceComicLibrary(root);
    expect(index.works).toHaveLength(4);
    const localWorks = index.works.filter((work) => work.rjCode === null);
    expect(localWorks.map((work) => work.title).sort()).toEqual(["单片", "自定义故事"]);
    expect(localWorks.every((work) => /^voice-comic:local-[a-f0-9]{64}$/.test(work.id))).toBe(true);
    expect(index.works.find((work) => work.rjCode === "BJ123456")).toBeDefined();
    expect(index.works.find((work) => work.rjCode === "VJ123456")).toBeDefined();
    expect(index.works.some((work) => work.rjCode === "RJ999999")).toBe(false);
    expect(index.works[0]!.metadataJson!.voiceComicScanSummary).toMatchObject({
      sourceCount: 5, includedSourceCount: 4, skippedWithoutVideoCount: 1, ignoredFileCount: 2,
    });
    const again = await scanVoiceComicLibrary(root);
    expect(again.works.map((work) => work.id)).toEqual(index.works.map((work) => work.id));
  });

  it("6 到 9 位标准编号原样保留，七位和八位编号不会擅自合并", async () => {
    const codes = ["RJ123456", "RJ1234567", "RJ01234567", "BJ123456789"];
    for (const code of codes) await write(`${code}/movie.mp4`);
    const enrich = vi.fn().mockResolvedValue(null);
    const index = await scanVoiceComicLibrary(root, { enrich });
    expect(index.works).toHaveLength(4);
    expect(index.works.map((work) => work.rjCode).sort()).toEqual([...codes].sort());
    for (const code of codes) {
      expect(index.works.find((work) => work.id === `voice-comic:${code}`)?.externalId).toBe(code);
      expect(enrich).toHaveBeenCalledWith(code);
    }
  });

  it.each(["RJ12345", "RJ1234567890", "BJ1", "VJ12345"])("含不合法编号 %s 的来源必须先确认，不自动补零查询", async (code) => {
    await write(`${code}/movie.mp4`);
    const enrich = vi.fn();
    await expect(scanVoiceComicLibrary(root, { enrich })).rejects.toThrow(/6 到 9 位数字/);
    expect(enrich).not.toHaveBeenCalled();
  });

  it("没有汉化标记的字幕、双页及分辨率来源默认日文原版", async () => {
    await write("RJ123456/movie_2up_1080p.mp4");
    await write("RJ123456/中文字幕/movie.mkv");
    await write("RJ123456/中文字幕/movie.srt");
    const work = (await scanVoiceComicLibrary(root)).works[0]!;
    expect(Object.values(work.metadataJson!.voiceComicEditions as Record<string, string>)).toEqual(["original", "original"]);
  });

  it("只读取源属性，媒体内容、原文件名和修改时间保持不变", async () => {
    const relativePath = "RJ123456 原文件夹/原文件名_chn.mp4";
    const file = await write(relativePath, "unchanged-video-content");
    const before = await fs.stat(file);
    await scanVoiceComicLibrary(root);
    const after = await fs.stat(file);
    expect(await fs.readdir(root)).toEqual(["RJ123456 原文件夹"]);
    expect(await fs.readdir(path.dirname(file))).toEqual(["原文件名_chn.mp4"]);
    expect(await fs.readFile(file, "utf8")).toBe("unchanged-video-content");
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.size).toBe(before.size);
  });

  it("拒绝目录链接及含糊编号，不静默漏掉来源", async () => {
    await write("RJ123456/movie.mp4");
    const link = path.join(root, "外部链接");
    await fs.symlink(os.tmpdir(), link, process.platform === "win32" ? "junction" : "dir");
    await expect(scanVoiceComicLibrary(root)).rejects.toThrow(/不允许符号链接/);
    await fs.unlink(link);
    await write("RJ123456 BJ123456/movie.mp4");
    await expect(scanVoiceComicLibrary(root)).rejects.toThrow(/多个作品编号/);
  });

  it("拒绝嵌套的视频文件符号链接", async ({ skip }) => {
    const movie = await write("RJ123456/movie.mp4");
    try {
      await fs.symlink(movie, path.join(root, "RJ123456/another.mp4"), "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        skip("当前 Windows 账户没有创建文件符号链接的权限");
      }
      throw error;
    }
    await expect(scanVoiceComicLibrary(root)).rejects.toThrow(/不允许符号链接/);
  });

  it("目录消失或元数据失败时报告扫描错误，避免提交残缺索引", async () => {
    await expect(scanVoiceComicLibrary(path.join(root, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
    await write("RJ123456/movie.mp4");
    await expect(scanVoiceComicLibrary(root, { enrich: async () => { throw new Error("metadata unavailable"); } }))
      .rejects.toThrow("metadata unavailable");
  });

  it("显式配置 ffprobe 时只探测时长，并将结果关联到原视频 ID", async () => {
    const video = await write("RJ123456/movie.mp4");
    execFileMock.mockImplementation((_program, _args, _options, callback) => callback(null, '{"format":{"duration":"12.345"}}'));
    const work = (await scanVoiceComicLibrary(root, { ffprobePath: "/test/ffprobe" })).works[0]!;
    expect(execFileMock).toHaveBeenCalledWith("/test/ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", video],
      expect.objectContaining({ timeout: 30_000, maxBuffer: 64 * 1024 }), expect.any(Function));
    expect(work.metadataJson!.voiceComicDurationsMs).toEqual({ [work.files[0]!.id]: 12_345 });
    execFileMock.mockImplementation((_program, _args, _options, callback) => callback(new Error("read failed"), ""));
    await expect(scanVoiceComicLibrary(root, { ffprobePath: "/test/ffprobe" })).rejects.toThrow(/时长探测失败/);
  });

  it("跨作品限制同时探测数，遇到错误会收回正在运行的探测，再报告整次扫描失败", async () => {
    for (let i = 0; i < 12; i++) await write("RJ1234" + (10 + i) + "/movie.mp4");
    let running = 0, peak = 0;
    execFileMock.mockImplementation((_program, args, _options, callback) => {
      peak = Math.max(++running, peak);
      const fail = args.at(-1).includes("RJ123410");
      setTimeout(() => {
        running--;
        callback(fail ? new Error("failed") : null, '{"format":{"duration":"1"}}');
      }, fail ? 0 : 15);
    });
    await expect(scanVoiceComicLibrary(root, { ffprobePath: "/test/ffprobe" })).rejects.toThrow(/时长探测失败/);
    expect(running).toBe(0);
    expect(peak).toBe(3);
    expect(execFileMock).toHaveBeenCalledTimes(3);
  });
});

describe("音声漫画入库时间", () => {
  it("同批收录使用各自的来源时间，重扫保留旧作品的顺序，后来移入的旧文件排在前面", async () => {
    await write("RJ123456.mp4");
    await write("RJ123457/movie.mp4");
    const index = await scanVoiceComicLibrary(root);
    const old = { ...index.works[0]!, sourceCreatedAt: "2026-10-01T01:00:00.000Z" };
    const newer = { ...index.works[1]!, sourceCreatedAt: "2026-10-01T02:00:00.000Z" };
    const store = new IndexStore(":memory:");
    try {
      store.saveIndex({ ...index, scannedAt: "2026-10-02T00:00:00.000Z", works: [old, newer] });
      expect(store.listWorks().items.map((work) => work.metadataJson?.created_at)).toEqual([old.sourceCreatedAt, newer.sourceCreatedAt]);

      await write("RJ123456 汉化/another.mp4");
      await write("RJ123458.mp4");
      const next = await scanVoiceComicLibrary(root, { enrich: async () => ({ created_at: "2099-01-01" }) });
      const scannedAt = "2026-10-04T00:00:00.000Z";
      const changed = { ...next.works[0]!, sourceCreatedAt: "2026-10-03T10:00:00.000Z" };
      const moved = { ...next.works[2]!, sourceCreatedAt: "2019-01-01T00:00:00.000Z" };
      store.saveIndex({ ...next, scannedAt, works: [changed, newer, moved] });
      expect(store.getWork(old.id)?.files).toHaveLength(2);
      expect(store.listWorks().items.map((work) => work.metadataJson?.created_at)).toEqual([old.sourceCreatedAt, newer.sourceCreatedAt, scannedAt]);
    } finally { store.close(); }
  });

  it("旧数据库重启即按视频时间估算，首次重扫用可信的来源时间校准并持久化", async () => {
    const movie = await write("RJ123456/movie.mp4");
    const extra = await write("RJ123456/extra.mp4");
    const cover = await write("RJ123456/cover.jpg");
    await fs.utimes(movie, 1_600_000_000, 1_600_000_000);
    await fs.utimes(extra, 1_700_000_000, 1_700_000_000);
    await fs.utimes(cover, 1_500_000_000, 1_500_000_000);
    const index = await scanVoiceComicLibrary(root);
    const dbPath = path.join(root, "index.sqlite");
    const seed = new IndexStore(dbPath);
    try { seed.saveIndex(index); } finally { seed.close(); }
    // Reproduce the schema that shipped before per-work dates and file versions were recorded.
    const legacy = new DatabaseSync(dbPath);
    try { legacy.exec("ALTER TABLE works DROP COLUMN added_at; ALTER TABLE media_files DROP COLUMN media_version"); }
    finally { legacy.close(); }

    const work = index.works[0]!;
    const migrated = new IndexStore(dbPath);
    try {
      expect(migrated.getWork(work.id)?.metadataJson?.created_at).toBe(new Date(1_600_000_000_000).toISOString());
      expect(migrated.getFile(work.files[0].id)).not.toHaveProperty("mediaVersion");
      migrated.saveIndex(index);
    } finally { migrated.close(); }
    const reopened = new IndexStore(dbPath);
    try {
      expect(reopened.getWork(work.id)?.metadataJson?.created_at).toBe(work.sourceCreatedAt);
      expect(reopened.getFile(work.files[0].id)?.mediaVersion).toBe(work.files[0].mediaVersion);
    } finally { reopened.close(); }
  });
});
