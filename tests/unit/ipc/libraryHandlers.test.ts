import { describe, expect, it, vi } from "vitest";
import { createKikoeruLibrarySyncHandler, createLibraryScanHandler, createMetadataSyncAllHandler, createRemoteLibrarySyncHandler, createUpdateWorkHandler } from "../../../src/main/ipc/libraryHandlers";
import type { ScanLibraryOptions, ScanResult } from "../../../src/main/library/libraryScanner";

const scanResult: ScanResult = {
  complete: true,
  unclassifiedPaths: ["/library/readme.txt"],
  works: [
    {
      id: "generic_folder:中文音声",
      sourceType: "generic_folder",
      externalId: null,
      rjCode: null,
      workKind: "folder",
      language: "zh",
      creator: null,
      title: "中文音声",
      rootPaths: ["/library/中文音声"],
      coverPath: null,
      files: [
        {
          type: "audio",
          path: "/library/中文音声/track.mp3",
          relativePath: "track.mp3",
          sizeBytes: 1,
          modifiedAt: "2026-06-04T00:00:00.000Z",
        },
      ],
    },
  ],
};

describe("createLibraryScanHandler", () => {
  it("scans an explicit library root and returns renderer summaries", async () => {
    const scanLibrary = vi.fn().mockResolvedValue(scanResult);
    const onProgress = vi.fn();
    const onWorkFound = vi.fn();
    const selectDirectory = vi.fn();
    const persistRootPath = vi.fn();
    const persistWork = vi.fn();
    const reconcileRootIndex = vi.fn();
    const ensureRootAvailable = vi.fn().mockResolvedValue(undefined);
    const handler = createLibraryScanHandler({
      ensureRootAvailable,
      onProgress,
      onWorkFound,
      persistRootPath,
      persistWork,
      reconcileRootIndex,
      scanLibrary,
      selectDirectory,
    });

    const result = await handler({ rootPath: "/library", rootType: "dlsite", workDirectoryDepth: 0 });

    const scanOptions = scanLibrary.mock.calls[0]?.[1];
    expect(scanOptions).toEqual(expect.objectContaining({
      onProgress,
      workDirectoryDepth: 0,
    }));
    expect(persistWork).toHaveBeenCalledWith(scanResult.works[0]);
    expect(onWorkFound).toHaveBeenCalledWith(expect.objectContaining({ id: "generic_folder:中文音声" }));
    expect(persistRootPath).toHaveBeenCalledWith("/library", "dlsite", 0);
    expect(ensureRootAvailable).toHaveBeenCalledWith("/library", "dlsite");
    expect(reconcileRootIndex).toHaveBeenCalledWith(["generic_folder:中文音声"]);
    expect(selectDirectory).not.toHaveBeenCalled();
    expect(result).toEqual({
      rootPath: "/library",
      cancelled: false,
      unclassifiedPaths: ["/library/readme.txt"],
      works: [
        expect.objectContaining({
          id: "generic_folder:中文音声",
          title: "中文音声",
          audioCount: 1,
        }),
      ],
    });
  });

  it("lets the user cancel directory selection", async () => {
    const scanLibrary = vi.fn();
    const persistRootPath = vi.fn();
    const handler = createLibraryScanHandler({
      persistRootPath,
      scanLibrary,
      selectDirectory: vi.fn().mockResolvedValue(null),
    });

    await expect(handler()).resolves.toEqual({
      rootPath: null,
      cancelled: true,
      unclassifiedPaths: [],
      works: [],
    });
    expect(scanLibrary).not.toHaveBeenCalled();
    expect(persistRootPath).not.toHaveBeenCalled();
  });

  it("旧调用未传类型时保持主资料库规则", async () => {
    const scanLibrary = vi.fn().mockResolvedValue({ complete: true, works: [], unclassifiedPaths: [] });
    const persistRootPath = vi.fn();
    const handler = createLibraryScanHandler({
      persistRootPath,
      scanLibrary,
      selectDirectory: vi.fn(),
    });

    await handler({ rootPath: "/library" });

    expect(persistRootPath).toHaveBeenCalledWith("/library", "local", 1);
    expect(scanLibrary).toHaveBeenCalledWith(
      "/library",
      expect.objectContaining({ workDirectoryDepth: 1 }),
    );
  });

  it("不完整扫描不会覆盖或清理原有索引", async () => {
    const persistWork = vi.fn();
    const reconcileRootIndex = vi.fn();
    const markRootScanned = vi.fn();
    const markRootUnreachable = vi.fn();
    const handler = createLibraryScanHandler({
      persistWork,
      reconcileRootIndex,
      markRootScanned,
      markRootUnreachable,
      scanLibrary: vi.fn().mockResolvedValue({
        complete: false,
        works: scanResult.works,
        unclassifiedPaths: ["/library/暂时不可达"],
      }),
      selectDirectory: vi.fn(),
    });

    await expect(handler({ rootPath: "/library" })).rejects.toThrow(/扫描未完整完成/);
    expect(persistWork).not.toHaveBeenCalled();
    expect(reconcileRootIndex).not.toHaveBeenCalled();
    expect(markRootScanned).not.toHaveBeenCalled();
    expect(markRootUnreachable).toHaveBeenCalledWith("/library");
  });

  it("扫描器直接抛出磁盘错误时也标记离线且不改动索引", async () => {
    const persistWork = vi.fn();
    const reconcileRootIndex = vi.fn();
    const markRootUnreachable = vi.fn();
    const handler = createLibraryScanHandler({
      persistWork,
      reconcileRootIndex,
      markRootUnreachable,
      scanLibrary: vi.fn().mockRejectedValue(Object.assign(new Error("permission denied"), { code: "EACCES" })),
      selectDirectory: vi.fn(),
    });

    await expect(handler({ rootPath: "/Volumes/NAS/library" })).rejects.toThrow(/permission denied/);
    expect(markRootUnreachable).toHaveBeenCalledWith("/Volumes/NAS/library");
    expect(persistWork).not.toHaveBeenCalled();
    expect(reconcileRootIndex).not.toHaveBeenCalled();
  });

  it("NAS 自动重连失败时不会开始扫描或改动索引", async () => {
    const scanLibrary = vi.fn();
    const persistWork = vi.fn();
    const reconcileRootIndex = vi.fn();
    const handler = createLibraryScanHandler({
      ensureRootAvailable: vi.fn().mockRejectedValue(new Error("NAS 自动连接超时")),
      persistWork,
      reconcileRootIndex,
      scanLibrary,
      selectDirectory: vi.fn(),
    });

    await expect(handler({ rootPath: "/Volumes/NAS/library" })).rejects.toThrow(/自动连接超时/);
    expect(scanLibrary).not.toHaveBeenCalled();
    expect(persistWork).not.toHaveBeenCalled();
    expect(reconcileRootIndex).not.toHaveBeenCalled();
  });

  it("NAS 重连到新的实际挂载点后扫描新路径", async () => {
    const scanLibrary = vi.fn().mockResolvedValue({
      complete: true,
      works: [],
      unclassifiedPaths: [],
    });
    const markRootScanned = vi.fn();
    const handler = createLibraryScanHandler({
      ensureRootAvailable: vi.fn().mockResolvedValue("/Volumes/示例共享 1/音声漫画"),
      markRootScanned,
      scanLibrary,
      selectDirectory: vi.fn(),
    });

    await expect(handler({ rootPath: "/Volumes/示例共享/音声漫画" })).resolves.toEqual(
      expect.objectContaining({ rootPath: "/Volumes/示例共享 1/音声漫画" }),
    );
    expect(scanLibrary).toHaveBeenCalledWith(
      "/Volumes/示例共享 1/音声漫画",
      expect.objectContaining({ workDirectoryDepth: 1 }),
    );
    expect(markRootScanned).toHaveBeenCalledWith("/Volumes/示例共享 1/音声漫画");
  });

  it("使用持久层返回的跨来源作品 ID 对账", async () => {
    const scopedId = "generic_folder:中文音声:root:2";
    const reconcileRootIndex = vi.fn();
    const handler = createLibraryScanHandler({
      persistWork: vi.fn().mockReturnValue(scopedId),
      reconcileRootIndex,
      scanLibrary: vi.fn().mockResolvedValue(scanResult),
      selectDirectory: vi.fn(),
    });

    const result = await handler({ rootPath: "/library-b" });

    expect(reconcileRootIndex).toHaveBeenCalledWith([scopedId]);
    expect(result.works).toEqual([expect.objectContaining({ id: scopedId })]);
  });

  it("流式作品的持久化 ID 改变后不会在扫描结束时重复保存或推送", async () => {
    const scopedId = "local:root-2:folder:中文音声";
    const persistWork = vi.fn().mockReturnValue(scopedId);
    const onWorkFound = vi.fn();
    const reconcileRootIndex = vi.fn();
    const handler = createLibraryScanHandler({
      persistWork,
      onWorkFound,
      reconcileRootIndex,
      scanLibrary: vi.fn(async (_rootPath: string, options?: ScanLibraryOptions) => {
        options?.onWork?.(scanResult.works[0]);
        expect(onWorkFound).toHaveBeenCalledTimes(1);
        return scanResult;
      }),
      selectDirectory: vi.fn(),
    });

    const result = await handler({ rootPath: "/library-b" });

    expect(persistWork).toHaveBeenCalledTimes(1);
    expect(onWorkFound).toHaveBeenCalledTimes(1);
    expect(onWorkFound).toHaveBeenCalledWith(expect.objectContaining({ id: scopedId }));
    expect(result.works).toEqual([expect.objectContaining({ id: scopedId })]);
    expect(reconcileRootIndex).toHaveBeenCalledWith([scopedId]);
  });
});

describe("createRemoteLibrarySyncHandler", () => {
  it("loads remote works from a NAS server and records the remote root", async () => {
    const fetchJson = vi
      .fn()
      .mockResolvedValueOnce({ running: true, lastCompletedAt: null })
      .mockResolvedValueOnce({ running: false, lastCompletedAt: "2026-06-13T00:00:00.000Z" })
      .mockResolvedValueOnce({
        items: [
          {
            id: "dlsite:RJ01000001",
            sourceType: "dlsite",
            externalId: "RJ01000001",
            rjCode: "RJ01000001",
            workKind: "folder",
            language: "unknown",
            creator: null,
            title: "RJ01000001",
            circle: null,
            coverPath: "http://nas/api/assets/cover",
            rootPaths: ["/media/RJ01000001"],
            audioCount: 1,
            imageCount: 1,
            videoCount: 0,
            hasSubtitles: false,
            progress: 0,
            mediaFiles: [
              {
                id: "file-1",
                type: "audio",
                path: "RJ01000001/track.mp3",
                relativePath: "RJ01000001/track.mp3",
                url: "http://nas/api/media/file-1",
                streamUrl: "http://nas/api/stream/file-1/master.m3u8",
              },
            ],
            subtitleFiles: [],
            metadataJson: null,
          },
        ],
        nextCursor: null,
      });
    const postJson = vi.fn().mockResolvedValue({ accepted: true });
    const persistRoot = vi.fn().mockReturnValue(12);
    const markRootScanned = vi.fn();
    const handler = createRemoteLibrarySyncHandler({
      fetchJson,
      postJson,
      delay: vi.fn().mockResolvedValue(undefined),
      persistRoot,
      markRootScanned,
    });

    await expect(handler({ serverUrl: "http://nas/" })).resolves.toEqual({
      rootPath: "http://nas",
      cancelled: false,
      works: [expect.objectContaining({ id: "dlsite:RJ01000001" })],
      unclassifiedPaths: [],
    });
    expect(postJson).toHaveBeenCalledWith("http://nas/api/admin/scan");
    expect(fetchJson).toHaveBeenNthCalledWith(1, "http://nas/api/admin/scan/status");
    expect(fetchJson).toHaveBeenNthCalledWith(3, "http://nas/api/works?limit=200");
    expect(persistRoot).toHaveBeenCalledWith("http://nas", "remote");
    expect(markRootScanned).toHaveBeenCalledWith(12);
  });

  it("can load an existing remote index without starting a scan", async () => {
    const fetchJson = vi.fn().mockResolvedValue({
      items: [],
      nextCursor: null,
    });
    const postJson = vi.fn();
    const handler = createRemoteLibrarySyncHandler({
      fetchJson,
      postJson,
    });

    await expect(handler({ serverUrl: "http://nas/", scan: false })).resolves.toEqual({
      rootPath: "http://nas",
      cancelled: false,
      works: [],
      unclassifiedPaths: [],
    });
    expect(postJson).not.toHaveBeenCalled();
    expect(fetchJson).toHaveBeenCalledWith("http://nas/api/works?limit=200");
  });
});

describe("createKikoeruLibrarySyncHandler", () => {
  it("loads Kikoeru works and records the Kikoeru root", async () => {
    const fetchWorks = vi.fn().mockResolvedValue([
      {
        id: "kikoeru:100001",
        sourceType: "dlsite",
        externalId: "100001",
        rjCode: "RJ100001",
        workKind: "folder",
        language: "ja",
        creator: "サークルA",
        title: "DLsite 音声",
        circle: "サークルA",
        coverPath: "http://nas:8888/api/metadata/cover/100001",
        rootPaths: ["http://nas:8888"],
        audioCount: 1,
        imageCount: 0,
        videoCount: 0,
        hasSubtitles: false,
        progress: 0,
        mediaFiles: [],
        subtitleFiles: [],
        metadataJson: { provider: "kikoeru" },
      },
    ]);
    const persistRoot = vi.fn().mockReturnValue(21);
    const markRootScanned = vi.fn();
    const handler = createKikoeruLibrarySyncHandler({
      fetchWorks,
      persistRoot,
      markRootScanned,
    });

    await expect(handler({ serverUrl: "http://nas:8888/" })).resolves.toEqual({
      rootPath: "http://nas:8888",
      cancelled: false,
      works: [
        expect.objectContaining({
          id: "kikoeru:100001",
          rootPaths: ["kikoeru:http://nas:8888", "http://nas:8888"],
        }),
      ],
      unclassifiedPaths: [],
    });
    expect(fetchWorks).toHaveBeenCalledWith("http://nas:8888");
    expect(persistRoot).toHaveBeenCalledWith("http://nas:8888", "kikoeru");
    expect(markRootScanned).toHaveBeenCalledWith(21);
  });

  it("persists Kikoeru works to the database when persistWork is provided", async () => {
    const fetchWorks = vi.fn().mockResolvedValue([
      {
        id: "kikoeru:100001",
        sourceType: "dlsite",
        externalId: "100001",
        rjCode: "RJ100001",
        workKind: "folder",
        language: "ja",
        creator: "サークルA",
        title: "DLsite 音声",
        coverPath: "http://nas:8888/api/metadata/cover/100001",
        rootPaths: ["http://nas:8888"],
        audioCount: 1,
        imageCount: 0,
        videoCount: 0,
        hasSubtitles: false,
        progress: 0,
        mediaFiles: [
          {
            id: "100001/0",
            type: "audio",
            path: "http://nas:8888/api/media/stream/100001/0",
            relativePath: "track01.mp3",
            url: "http://nas:8888/api/media/stream/100001/0",
            streamUrl: null,
          },
        ],
        subtitleFiles: [],
        metadataJson: { provider: "kikoeru" },
      },
    ]);
    const persistRoot = vi.fn().mockReturnValue(21);
    const markRootScanned = vi.fn();
    const persistWork = vi.fn();
    const handler = createKikoeruLibrarySyncHandler({
      fetchWorks,
      persistRoot,
      markRootScanned,
      persistWork,
    });

    await handler({ serverUrl: "http://nas:8888/" });

    expect(persistWork).toHaveBeenCalledTimes(1);
    expect(persistWork).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "kikoeru:100001",
        sourceType: "dlsite",
        externalId: "100001",
        rjCode: "RJ100001",
        title: "DLsite 音声",
        coverPath: "http://nas:8888/api/metadata/cover/100001",
        rootPaths: ["kikoeru:http://nas:8888", "http://nas:8888"],
        files: [
          {
            type: "audio",
            path: "http://nas:8888/api/media/stream/100001/0",
            relativePath: "track01.mp3",
            sizeBytes: 0,
            modifiedAt: "",
          },
        ],
      }),
      21,
    );
  });
});

describe("createMetadataSyncAllHandler", () => {
  it("用 RJ 线索同步本地作品，并按稳定 ID 精确写回", async () => {
    const delay = vi.fn().mockResolvedValue(undefined);
    const listWorks = vi.fn().mockReturnValue([
      {
        id: "local:root-1:folder:work-a",
        sourceType: "local",
        rjCode: "RJ01000001",
        metadataJson: null,
      },
      {
        id: "local:root-1:folder:work-b",
        sourceType: "local",
        rjCode: "RJ01000002",
        metadataJson: { title: "cached" },
      },
      {
        id: "local:root-1:folder:work-c",
        sourceType: "local",
        rjCode: "RJ01000003",
        metadataJson: null,
      },
      {
        id: "generic_folder:local",
        sourceType: "generic_folder",
        rjCode: null,
        metadataJson: null,
      },
    ]);
    const fetchMetadata = vi.fn(async (rjCode: string) =>
      rjCode === "RJ01000003"
        ? null
        : {
            title: "同期済み作品",
            circle: "同期サークル",
            voiceActors: ["声優A"],
            genres: ["ASMR"],
            coverImageUrl: "https://example.com/cover.jpg",
          },
    );
    const downloadCoverImage = vi.fn().mockResolvedValue("/covers/RJ01000001.jpg");
    const updateMetadataByStableId = vi.fn();
    const handler = createMetadataSyncAllHandler({
      delay,
      downloadCoverImage,
      ensureCoverDirectory: vi.fn().mockResolvedValue("/covers"),
      fetchMetadata,
      listWorks,
      updateMetadataByStableId,
    });

    await expect(handler({ force: false })).resolves.toEqual({
      total: 3,
      updated: 1,
      skipped: 1,
      failed: 1,
      results: [
        { rjCode: "RJ01000001", status: "updated" },
        { rjCode: "RJ01000002", status: "skipped", reason: "already_cached" },
        { rjCode: "RJ01000003", status: "failed", reason: "fetch_failed" },
      ],
    });
    expect(fetchMetadata).toHaveBeenCalledTimes(2);
    expect(downloadCoverImage).toHaveBeenCalledWith("https://example.com/cover.jpg", "/covers", "RJ01000001");
    expect(updateMetadataByStableId).toHaveBeenCalledWith("local:root-1:folder:work-a", {
      metadata: {
        title: "同期済み作品",
        circle: "同期サークル",
        voiceActors: ["声優A"],
        genres: ["ASMR"],
        coverImageUrl: "https://example.com/cover.jpg",
      },
      title: "同期済み作品",
      circle: "同期サークル",
      coverPath: "/covers/RJ01000001.jpg",
    });
  });

  it("force syncs cached metadata", async () => {
    const delay = vi.fn().mockResolvedValue(undefined);
    const fetchMetadata = vi.fn().mockResolvedValue({
      title: "再同期作品",
      circle: null,
      voiceActors: [],
      genres: [],
      coverImageUrl: null,
    });
    const updateMetadataByStableId = vi.fn();
    const handler = createMetadataSyncAllHandler({
      delay,
      downloadCoverImage: vi.fn(),
      ensureCoverDirectory: vi.fn().mockResolvedValue("/covers"),
      fetchMetadata,
      listWorks: vi.fn().mockReturnValue([
        {
          id: "local:root-1:folder:work-b",
          sourceType: "local",
          rjCode: "RJ01000002",
          metadataJson: { title: "cached" },
        },
      ]),
      updateMetadataByStableId,
    });

    const result = await handler({ force: true });

    expect(result.updated).toBe(1);
    expect(result.skipped).toBe(0);
    expect(fetchMetadata).toHaveBeenCalledWith("RJ01000002");
    expect(updateMetadataByStableId).toHaveBeenCalledWith("local:root-1:folder:work-b", expect.objectContaining({
      title: "再同期作品",
    }));
  });
});

describe("createUpdateWorkHandler", () => {
  it("补录作者时保留旧版本手工标题的保护标记，不把单独编辑作者当成改标题", () => {
    const updateWork = vi.fn();
    const handler = createUpdateWorkHandler({
      getMetadata: (id) => id === "old" ? { localMetadataOverride: true } : null,
      updateWork,
    });
    handler({ stableId: "old", creator: "作者" });
    handler({ stableId: "new", creator: "作者" });
    expect(updateWork.mock.calls[0][1].metadataJson).toMatchObject({ localTitleOverride: true, localCreatorOverride: true });
    expect(updateWork.mock.calls[1][1].metadataJson).not.toHaveProperty("localTitleOverride");
  });

  it("把本地标题修改标记为持久覆盖，避免重扫回退到文件夹名", () => {
    const updateWork = vi.fn();
    const handler = createUpdateWorkHandler({
      getMetadata: vi.fn().mockReturnValue({ genres: ["ASMR"] }),
      updateWork,
    });

    handler({ stableId: "local:root-1:folder:work", title: "我的本地标题" });

    expect(updateWork).toHaveBeenCalledWith("local:root-1:folder:work", {
      title: "我的本地标题",
      metadataJson: {
        genres: ["ASMR"],
        localMetadataOverride: true,
        localTitleOverride: true,
      },
    });
  });
});
