import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scanLibrary, type DirectoryCacheEntry } from "../../../src/main/library/libraryScanner";
import { assertOutputOutsideLibrary } from "../../../src/shared/pathSafety";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureRoot = path.resolve(__dirname, "../../fixtures/library");
const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { force: true, recursive: true })));
});

async function createTempLibrary(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "local-voice-library-test-"));
  tempRoots.push(root);
  return root;
}

async function listFixtureFiles(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(root, entry.name);
      if (entry.isDirectory()) {
        return listFixtureFiles(entryPath);
      }

      return [path.relative(fixtureRoot, entryPath)];
    }),
  );

  return nested.flat().sort();
}

describe("scanLibrary", () => {
  it("把带 RJ 的目录作为本地作品并选择封面", async () => {
    const result = await scanLibrary(fixtureRoot);
    const workOne = result.works.find((work) => work.rjCode === "RJ01000001");
    const workTwo = result.works.find((work) => work.rjCode === "RJ01000002");

    expect(result.works.filter((work) => work.workKind === "folder" && work.rjCode).map((work) => work.rjCode)).toEqual([
      "RJ01000001",
      "RJ01000002",
    ]);
    expect(workOne).toEqual(
      expect.objectContaining({
        sourceType: "local",
        externalId: null,
        workKind: "folder",
        language: "unknown",
      }),
    );
    expect(workOne?.rootPaths).toEqual([path.join(fixtureRoot, "RJ01000001")]);
    expect(workOne?.coverPath).toBe(path.join(fixtureRoot, "RJ01000001", "images", "folder.png"));
    expect(workOne?.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "audio",
          path: path.join(fixtureRoot, "RJ01000001", "disc1", "track01.wav"),
          relativePath: path.join("disc1", "track01.wav"),
          sizeBytes: expect.any(Number),
          modifiedAt: expect.any(String),
        }),
        expect.objectContaining({
          type: "subtitle",
          path: path.join(fixtureRoot, "RJ01000001", "disc1", "track01.srt"),
        }),
        expect.objectContaining({
          type: "image",
          path: path.join(fixtureRoot, "RJ01000001", "images", "folder.png"),
        }),
      ]),
    );
    expect(workTwo?.coverPath).toBe(path.join(fixtureRoot, "RJ01000002", "front.jpg"));
  });

  it("把非 RJ 目录也作为本地作品", async () => {
    const result = await scanLibrary(fixtureRoot);
    const work = result.works.find((item) => item.sourceType === "local" && item.title === "中文音声文件夹");

    expect(work).toEqual(
      expect.objectContaining({
        externalId: null,
        rjCode: null,
        workKind: "folder",
        language: "zh",
        coverPath: path.join(fixtureRoot, "中文音声文件夹", "cover.jpg"),
      }),
    );
    expect(work?.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "audio",
          relativePath: "track-cn.mp3",
        }),
      ]),
    );
  });

  it("可区分主资料库与单部作品文件夹", async () => {
    const root = await createTempLibrary();
    await fs.mkdir(path.join(root, "作品一", "disc"), { recursive: true });
    await fs.mkdir(path.join(root, "作品二"), { recursive: true });
    await fs.writeFile(path.join(root, "作品一", "disc", "track.mp3"), "");
    await fs.writeFile(path.join(root, "作品二", "track.mp3"), "");

    const libraryResult = await scanLibrary(root, { workDirectoryDepth: 1 });
    const singleWorkResult = await scanLibrary(root, { workDirectoryDepth: 0 });

    expect(libraryResult.works.map((work) => work.title).sort()).toEqual(["作品一", "作品二"]);
    const singleWorkFiles = singleWorkResult.works[0]?.files.map((file) => file.relativePath).sort();
    expect(singleWorkResult.works).toEqual([
      expect.objectContaining({
        title: path.basename(root),
        rootPaths: [root],
      }),
    ]);
    // localeCompare 在 zh-CN 下按拼音排序，断言与顺序无关，只比较集合
    expect(singleWorkFiles).toEqual([
      path.join("作品一", "disc", "track.mp3"),
      path.join("作品二", "track.mp3"),
    ].sort());
  });

  it("相同 RJ 号的不同作品文件夹不会合并", async () => {
    const root = await createTempLibrary();
    const chineseFolder = path.join(root, "RJ01000007-中文版");
    const japaneseFolder = path.join(root, "[RJ01000007]日文版");
    await fs.mkdir(chineseFolder, { recursive: true });
    await fs.mkdir(japaneseFolder, { recursive: true });
    await fs.writeFile(path.join(chineseFolder, "track.mp3"), "");
    await fs.writeFile(path.join(japaneseFolder, "track.mp3"), "");

    const result = await scanLibrary(root, { workDirectoryDepth: 1 });

    expect(result.works).toHaveLength(2);
    expect(new Set(result.works.map((work) => work.id)).size).toBe(2);
    expect(result.works.every((work) => work.rjCode === "RJ01000007")).toBe(true);
    expect(result.works.every((work) => work.sourceType === "local" && work.externalId === null)).toBe(true);
    expect(result.works.map((work) => work.id).sort()).toEqual([
      `local:folder:${encodeURIComponent("RJ01000007-中文版")}`,
      `local:folder:${encodeURIComponent("[RJ01000007]日文版")}`,
    ].sort());
    expect(result.works.map((work) => work.rootPaths).flat().sort()).toEqual([
      chineseFolder,
      japaneseFolder,
    ].sort());
  });

  it("groups root-level audio as single-file works", async () => {
    const result = await scanLibrary(fixtureRoot);
    const work = result.works.find((item) => item.sourceType === "local" && item.title === "english-single");

    expect(work).toEqual(
      expect.objectContaining({
        externalId: null,
        rjCode: null,
        workKind: "single_file",
        language: "en",
        rootPaths: [path.join(fixtureRoot, "english-single.mp3")],
      }),
    );
    expect(work?.files).toEqual([
      expect.objectContaining({
        type: "audio",
        relativePath: "english-single.mp3",
      }),
    ]);
  });

  it("把主资料库根目录中的独立视频作为单文件作品", async () => {
    const root = await createTempLibrary();
    const videoPath = path.join(root, "standalone.mp4");
    await fs.writeFile(videoPath, "video");

    const result = await scanLibrary(root, { workDirectoryDepth: 1 });

    expect(result.works).toEqual([
      expect.objectContaining({
        sourceType: "local",
        title: "standalone",
        rootPaths: [videoPath],
        files: [expect.objectContaining({ type: "video", path: videoPath })],
      }),
    ]);
  });

  it("网络盘文件属性短暂 EIO 时重试并完成扫描", async () => {
    const root = await createTempLibrary();
    const videoPath = path.join(root, "standalone.mp4");
    await fs.writeFile(videoPath, "video");
    const originalStat = fs.stat;
    let failures = 0;
    vi.spyOn(fs, "stat").mockImplementation((async (targetPath: Parameters<typeof fs.stat>[0]) => {
      if (path.resolve(String(targetPath)) === videoPath && failures === 0) {
        failures += 1;
        const error = new Error("temporary network error") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      }
      return originalStat(targetPath);
    }) as typeof fs.stat);

    const result = await scanLibrary(root, { workDirectoryDepth: 1 });

    expect(result.complete).toBe(true);
    expect(result.works).toEqual([
      expect.objectContaining({ sourceType: "local", title: "standalone" }),
    ]);
  });

  it("只从作品目录本身识别 RJ，不把内层目录当来源", async () => {
    const root = await createTempLibrary();
    await fs.mkdir(path.join(root, "普通合集", "RJ09999999"), { recursive: true });
    await fs.writeFile(path.join(root, "普通合集", "RJ09999999", "track.mp3"), "");

    const result = await scanLibrary(root);

    expect(result.works).toEqual([
      expect.objectContaining({
        sourceType: "local",
        title: "普通合集",
        rjCode: null,
      }),
    ]);
  });

  it("skips volatile directories that disappear while scanning", async () => {
    const root = await createTempLibrary();
    const volatileWorkRoot = path.join(root, "RJ09999998");
    await fs.mkdir(volatileWorkRoot, { recursive: true });
    const originalReaddir = fs.readdir;
    const readdir = vi.spyOn(fs, "readdir");
    readdir.mockImplementation((async (targetPath: Parameters<typeof fs.readdir>[0], options: unknown) => {
      if (path.resolve(String(targetPath)) === volatileWorkRoot) {
        const error = new Error("missing") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }

      return originalReaddir(targetPath, options as never) as never;
    }) as never);

    const result = await scanLibrary(root);

    expect(result.works).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.unclassifiedPaths).toContain(volatileWorkRoot);
  });

  it("所选资料库根目录不可达时标记扫描不完整", async () => {
    const root = await createTempLibrary();
    const missingRoot = path.join(root, "missing-root");

    const result = await scanLibrary(missingRoot);

    expect(result.complete).toBe(false);
    expect(result.works).toEqual([]);
    expect(result.unclassifiedPaths).toContain(missingRoot);
  });

  it("returns paths that cannot be classified into an RJ media file", async () => {
    const result = await scanLibrary(fixtureRoot);

    expect(result.unclassifiedPaths).toEqual(
      expect.arrayContaining([
        path.join(fixtureRoot, "RJ01000001", "notes.txt"),
        path.join(fixtureRoot, "loose-note.txt"),
      ]),
    );
  });

  it("does not create generated files in fixture roots while scanning", async () => {
    const before = await listFixtureFiles(fixtureRoot);

    await scanLibrary(fixtureRoot);

    await expect(listFixtureFiles(fixtureRoot)).resolves.toEqual(before);
  });

  it("reports progress while walking a library", async () => {
    const progressEvents: string[] = [];

    const result = await scanLibrary(fixtureRoot, {
      onProgress: (progress) => {
        progressEvents.push(`${progress.phase}:${progress.visitedDirectories}:${progress.visitedFiles}`);
      },
      progressIntervalMs: 0,
    });

    expect(result.works.length).toBeGreaterThan(0);
    expect(progressEvents[0]).toBe("started:0:0");
    expect(progressEvents.some((event) => event.startsWith("scanning:"))).toBe(true);
    expect(progressEvents.at(-1)?.startsWith("completed:")).toBe(true);
  });

  it("emits each work as soon as that work has been scanned", async () => {
    const emittedWorkIds: string[] = [];

    const result = await scanLibrary(fixtureRoot, {
      onWork: (work) => {
        emittedWorkIds.push(work.id);
      },
    });

    expect(emittedWorkIds).toEqual(result.works.map((work) => work.id));
    expect(emittedWorkIds).toContain("local:folder:RJ01000001");
    expect(emittedWorkIds).toContain(`local:folder:${encodeURIComponent("中文音声文件夹")}`);
  });

  it("命中缓存的目录会从缓存恢复文件而不是丢失作品", async () => {
    const root = await createTempLibrary();
    await fs.mkdir(path.join(root, "RJ01001234"), { recursive: true });
    await fs.writeFile(path.join(root, "RJ01001234", "track.mp3"), "audio");

    const firstCache = new Map<string, DirectoryCacheEntry>();
    const first = await scanLibrary(root, {
      directoryCache: firstCache,
      onDirectoryScanned: (dirPath, mtimeMs, fileCount, files) => {
        firstCache.set(dirPath, { mtimeMs, fileCount, files });
      },
    });
    expect(first.works).toHaveLength(1);
    expect(first.works[0]?.files).toHaveLength(1);

    // 第二次扫描：目录未变化，应命中缓存并恢复文件清单，作品不丢失
    const second = await scanLibrary(root, { directoryCache: firstCache });

    expect(second.works).toHaveLength(1);
    expect(second.works[0]?.files.map((file) => file.relativePath)).toEqual(
      first.works[0]?.files.map((file) => file.relativePath),
    );
  });

  it("重复扫描空目录和纯说明目录不产生作品，残缺缓存会自愈", async () => {
    const root = await createTempLibrary();
    for (const folder of ["empty", "notes", "album"]) await fs.mkdir(path.join(root, folder));
    await fs.writeFile(path.join(root, "notes", "notes.txt"), "test");
    await fs.writeFile(path.join(root, "album", "track.mp3"), "");
    await fs.writeFile(path.join(root, "album", "track.srt"), "");
    const cache = new Map<string, DirectoryCacheEntry>();
    const first = await scanLibrary(root, {
      onDirectoryScanned: (dirPath, mtimeMs, fileCount, files) => {
        cache.set(dirPath, { mtimeMs, fileCount, files });
      },
    });
    expect(first.works).toHaveLength(1);
    const onWork = vi.fn();
    expect(await scanLibrary(root, { directoryCache: cache, onWork })).toEqual(first);
    expect(onWork).toHaveBeenCalledOnce();
    cache.get(path.join(root, "album"))!.files = [];
    expect(await scanLibrary(root, { directoryCache: cache })).toEqual(first);
  });

  it("旧格式缓存行（无文件清单）不会被跳过", async () => {
    const root = await createTempLibrary();
    await fs.mkdir(path.join(root, "RJ01001234"), { recursive: true });
    await fs.writeFile(path.join(root, "RJ01001234", "track.mp3"), "audio");

    const legacyCache = new Map<string, DirectoryCacheEntry>();
    const probe = await scanLibrary(root, {
      onDirectoryScanned: (dirPath, mtimeMs, fileCount) => {
        legacyCache.set(dirPath, { mtimeMs, fileCount });
      },
    });
    expect(probe.works).toHaveLength(1);

    const result = await scanLibrary(root, { directoryCache: legacyCache });

    expect(result.works).toHaveLength(1);
    expect(result.works[0]?.files).toHaveLength(1);
  });

  it.each([0, 1] as const)("深度 %i 中断时不推送也不返回半部作品，完整重扫仍能移除音轨", async (depth) => {
    const root = await createTempLibrary();
    const folder = depth === 0 ? root : path.join(root, "album");
    await fs.mkdir(folder, { recursive: true });
    if (depth === 1) await fs.writeFile(path.join(root, "first.mp3"), "");
    for (const name of ["1", "2", "3"]) await fs.writeFile(path.join(folder, name + ".mp3"), "");
    const index = new Map<string, number>();
    const persist = (work: { id: string; files: unknown[] }) => index.set(work.id, work.files.length);
    const initial = await scanLibrary(root, { workDirectoryDepth: depth, onWork: persist });
    const album = initial.works.find((work) => work.files.length === 3)!;
    let stop = false;
    const onWork = vi.fn(persist);
    const result = await scanLibrary(root, {
      workDirectoryDepth: depth, progressIntervalMs: 0, onWork, shouldStop: () => stop,
      onProgress: (progress) => { if (progress.visitedFiles === depth + 1) stop = true; },
    });
    expect(result.stopped).toBe(true);
    expect(result.works.map((work) => work.title)).toEqual(depth ? ["first"] : []);
    expect(onWork).toHaveBeenCalledTimes(depth);
    expect(index.get(album.id)).toBe(3);
    await fs.unlink(path.join(folder, "2.mp3"));
    await scanLibrary(root, { workDirectoryDepth: depth, onWork: persist });
    expect(index.get(album.id)).toBe(2);
  });

  it("持续读取失败时不推送残缺作品或写入残缺目录缓存", async () => {
    const root = await createTempLibrary();
    const folder = path.join(root, "album");
    await fs.mkdir(folder);
    const broken = path.join(folder, "2.mp3");
    await fs.writeFile(path.join(folder, "1.mp3"), "");
    await fs.writeFile(broken, "");
    const originalStat = fs.stat;
    vi.spyOn(fs, "stat").mockImplementation((async (file: string) => {
      if (file === broken) throw Object.assign(new Error("unreadable"), { code: "EIO" });
      return originalStat(file);
    }) as typeof fs.stat);
    const onWork = vi.fn();
    const onDirectoryScanned = vi.fn();
    const result = await scanLibrary(root, { onWork, onDirectoryScanned });
    expect(result).toMatchObject({ complete: false, works: [], unclassifiedPaths: [broken] });
    expect(onWork).not.toHaveBeenCalled();
    expect(onDirectoryScanned).not.toHaveBeenCalled();
  });

  it.each([[0, false], [0, true], [1, false], [1, true]] as const)(
    "同一目录的文件之间可暂停（深度 %i，暂停期间停止 %s）", async (depth, stopWhenPaused) => {
      const root = await createTempLibrary();
      for (const name of ["1", "2", "3"]) await fs.writeFile(path.join(root, name + ".mp3"), "");
      const events: string[] = [];
      let paused = false, stopped = false;
      const result = await scanLibrary(root, {
        workDirectoryDepth: depth, progressIntervalMs: 0,
        shouldPause: () => paused, shouldStop: () => stopped,
        onProgress: (progress) => {
          events.push(`${progress.phase}:${progress.visitedFiles}`);
          if (progress.visitedFiles === 1 && progress.currentPath?.endsWith(".mp3")) paused = true;
        },
        waitIfPaused: async () => {
          expect(events.at(-1)).toBe("paused:1");
          paused = false;
          stopped = stopWhenPaused;
        },
      });
      expect(events).toContain("paused:1");
      expect(result.stopped).toBe(stopWhenPaused);
      expect(result.works.flatMap((work) => work.files)).toHaveLength(stopWhenPaused ? depth : 3);
      expect(events[events.indexOf("paused:1") + 1]).toBe(stopWhenPaused ? "completed:1" : "scanning:1");
    },
  );

  it("用户停止扫描时返回 stopped 标记并保留已扫到的作品", async () => {
    const root = await createTempLibrary();
    await fs.mkdir(path.join(root, "作品一"), { recursive: true });
    await fs.mkdir(path.join(root, "作品二"), { recursive: true });
    await fs.writeFile(path.join(root, "作品一", "track.mp3"), "audio");
    await fs.writeFile(path.join(root, "作品二", "track.mp3"), "audio");

    const result = await scanLibrary(root, {
      shouldStop: () => true,
      workDirectoryDepth: 1,
    });

    expect(result.stopped).toBe(true);
    expect(result.complete).toBe(false);
    // 停止发生在第一个目录检查点，已扫描到的部分应保留（这里可能为 0，但绝不能抛出）
    expect(Array.isArray(result.works)).toBe(true);
  });
});

describe("assertOutputOutsideLibrary", () => {
  it("throws when the output path is equal to or inside the library root", () => {
    expect(() => assertOutputOutsideLibrary(fixtureRoot, fixtureRoot)).toThrow(/read-only library root/);
    expect(() => assertOutputOutsideLibrary(fixtureRoot, path.join(fixtureRoot, ".scanner-cache"))).toThrow(
      /read-only library root/,
    );
  });

  it("allows output paths outside the library root", () => {
    expect(() => assertOutputOutsideLibrary(fixtureRoot, path.join(path.dirname(fixtureRoot), "scan-cache"))).not.toThrow();
  });
});
