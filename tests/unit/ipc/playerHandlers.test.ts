import { describe, expect, it, vi } from "vitest";
import { createPlayerHandlers } from "../../../src/main/ipc/playerHandlers";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../../src/shared/types";

const kikoeruRoot: LibraryRootSummary = {
  id: 7,
  type: "kikoeru",
  path: "http://192.0.2.20:8080",
  name: "Kikoeru",
  workDirectoryDepth: 1,
  status: "available",
  lastScannedAt: null,
  lastSeenAt: null,
  lastError: null,
  workCount: 0,
};

const kikoeruWork: LibraryWorkSummary = {
  id: "kikoeru:root-7:1234567",
  sourceType: "kikoeru",
  externalId: "1234567",
  rjCode: null,
  workKind: "folder",
  language: "ja",
  creator: "桜色ピアノ",
  title: "Kikoeru work",
  coverPath: "http://192.0.2.20:8080/api/cover/1234567",
  rootPaths: ["http://192.0.2.20:8080"],
  audioCount: 1,
  imageCount: 0,
  videoCount: 0,
  hasSubtitles: true,
  progress: 0,
  mediaFiles: [
    {
      id: "kikoeru:root-7:media:audio-hash",
      type: "audio",
      path: "http://192.0.2.20:8080/api/media/audio-hash",
      relativePath: "01_WAV/track.wav",
      url: "http://192.0.2.20:8080/api/media/audio-hash",
      durationMs: 120_000,
    },
  ],
  subtitleFiles: [
    {
      id: "kikoeru:root-7:subtitle:subtitle-hash",
      path: "http://192.0.2.20:8080/api/media/subtitle-hash",
      relativePath: "01_WAV/track.srt",
      url: "http://192.0.2.20:8080/api/media/subtitle-hash",
    },
  ],
  metadataJson: {
    provider: "kikoeru",
    kikoeruWorkId: "1234567",
    circle: "桜色ピアノ",
  },
};

describe("createPlayerHandlers", () => {
  it("remembers ASMR CDN audio, subtitles and covers while rejecting unrelated destinations", () => {
    const serverUrl = "https://api.asmr-200.com";
    const mediaUrl = "https://raw.kiko-play-niptan.one/track.wav";
    const subtitleUrl = "https://raw.kiko-play-niptan.one/track.srt";
    const worksRepository = {
      rememberKikoeruWork: vi.fn().mockReturnValue("now"),
      updateMediaFileDuration: vi.fn(), updateLastPlayedAt: vi.fn(),
    };
    const handlers = createPlayerHandlers({
      repository: { get: vi.fn(), save: vi.fn() }, worksRepository,
      rootsRepository: { getById: vi.fn().mockReturnValue({ ...kikoeruRoot, path: serverUrl }) },
    });
    const work = {
      ...kikoeruWork, rootPaths: [serverUrl], coverPath: "https://api.asmr-300.com/api/cover/42",
      mediaFiles: [{ ...kikoeruWork.mediaFiles[0], path: mediaUrl, url: mediaUrl }],
      subtitleFiles: [{ ...kikoeruWork.subtitleFiles[0], path: subtitleUrl, url: subtitleUrl }],
    };
    expect(handlers.rememberKikoeruWork({ rootId: 7, work })).toEqual({ ok: true, lastPlayedAt: "now" });
    expect(worksRepository.rememberKikoeruWork).toHaveBeenCalledWith(expect.objectContaining({
      mediaFiles: [expect.objectContaining({ path: mediaUrl })],
      subtitleFiles: [expect.objectContaining({ path: subtitleUrl })],
    }), 7);
    expect(() => handlers.rememberKikoeruWork({ rootId: 7, work: {
      ...work, mediaFiles: [{ ...work.mediaFiles[0], path: "https://untrusted.example/track.wav" }],
    } })).toThrow("不属于指定的 Kikoeru 来源");
    expect(worksRepository.rememberKikoeruWork).toHaveBeenCalledTimes(1);
  });

  it("writes a late Kikoeru playback update to the current route using stable media identity", () => {
    const repository = { get: vi.fn(), save: vi.fn() };
    const currentPath = "https://new.example.test/api/media/audio-hash";
    const worksRepository = {
      rememberKikoeruWork: vi.fn(), updateMediaFileDuration: vi.fn(), updateLastPlayedAt: vi.fn(),
      resolveKikoeruPlaybackPath: vi.fn().mockReturnValue(currentPath),
      getPlaybackProgressMap: vi.fn().mockReturnValue(new Map([[kikoeruWork.id, 0.6]])),
    };
    const handlers = createPlayerHandlers({ repository, worksRepository });
    expect(handlers.savePlaybackState({
      workId: kikoeruWork.id, relativePath: "01_WAV/track.wav",
      filePath: kikoeruWork.mediaFiles[0].path, positionMs: 27400, durationMs: 120000,
    })).toEqual({ ok: true, progress: 0.6 });
    expect(worksRepository.getPlaybackProgressMap).toHaveBeenCalledWith(kikoeruWork.id);
    expect(worksRepository.resolveKikoeruPlaybackPath).toHaveBeenCalledWith(kikoeruWork.id, "01_WAV/track.wav");
    expect(repository.save).toHaveBeenCalledWith({ filePath: currentPath, positionMs: 27400, durationMs: 120000 });
    expect(worksRepository.updateLastPlayedAt).toHaveBeenCalledWith(currentPath);
    expect(worksRepository.updateMediaFileDuration).toHaveBeenCalledWith(currentPath, 120000);
  });

  it.each([undefined, "missing-track.wav"])("does not recreate an old URL for missing or removed Kikoeru media (%s)", (relativePath) => {
    const repository = { get: vi.fn(), save: vi.fn() };
    const worksRepository = {
      rememberKikoeruWork: vi.fn(), updateMediaFileDuration: vi.fn(), updateLastPlayedAt: vi.fn(),
      resolveKikoeruPlaybackPath: vi.fn().mockReturnValue(null),
    };
    const handlers = createPlayerHandlers({ repository, worksRepository });
    expect(handlers.savePlaybackState({
      workId: kikoeruWork.id, relativePath,
      filePath: kikoeruWork.mediaFiles[0].path, positionMs: 27400, durationMs: 120000,
    })).toEqual({ ok: false });
    expect(repository.save).not.toHaveBeenCalled();
    expect(worksRepository.updateLastPlayedAt).not.toHaveBeenCalled();
    expect(worksRepository.updateMediaFileDuration).not.toHaveBeenCalled();
  });

  it("gets and saves playback state through the repository", () => {
    const repository = {
      get: vi.fn().mockReturnValue({
        filePath: "/library/track.mp3",
        positionMs: 42000,
        durationMs: 120000,
        updatedAt: "2026-06-05T00:00:00.000Z",
      }),
      save: vi.fn().mockReturnValue({
        filePath: "/library/track.mp3",
        positionMs: 64000,
        durationMs: 120000,
        updatedAt: "2026-06-05T00:01:00.000Z",
      }),
    };
    const handlers = createPlayerHandlers({ repository });

    expect(handlers.getPlaybackState("/library/track.mp3")).toEqual(
      expect.objectContaining({ positionMs: 42000 }),
    );
    expect(
      handlers.savePlaybackState({
        filePath: "/library/track.mp3",
        positionMs: 64000,
        durationMs: 120000,
      }),
    ).toEqual({ ok: true });
    expect(repository.get).toHaveBeenCalledWith("/library/track.mp3");
    expect(repository.save).toHaveBeenCalledWith({
      filePath: "/library/track.mp3",
      positionMs: 64000,
      durationMs: 120000,
    });
  });

  it("validates and remembers a resolved Kikoeru work for its own root", () => {
    const rememberedAt = "2026-07-17T01:02:03.000Z";
    const worksRepository = {
      rememberKikoeruWork: vi.fn().mockReturnValue(rememberedAt),
      updateMediaFileDuration: vi.fn(),
      updateLastPlayedAt: vi.fn(),
    };
    const rootsRepository = { getById: vi.fn().mockReturnValue(kikoeruRoot) };
    const handlers = createPlayerHandlers({
      repository: { get: vi.fn(), save: vi.fn() },
      worksRepository,
      rootsRepository,
    });

    expect(handlers.rememberKikoeruWork({ rootId: 7, work: kikoeruWork })).toEqual({
      ok: true,
      lastPlayedAt: rememberedAt,
    });
    expect(rootsRepository.getById).toHaveBeenCalledWith(7);
    expect(worksRepository.rememberKikoeruWork).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "kikoeru:root-7:1234567",
        sourceType: "kikoeru",
        audioCount: 1,
        lastPlayedAt: null,
      }),
      7,
    );
  });

  it.each([
    {
      name: "an invalid root id type",
      payload: { rootId: "7", work: kikoeruWork },
      root: kikoeruRoot,
      message: "rootId 必须是正整数",
    },
    {
      name: "a non-Kikoeru work",
      payload: { rootId: 7, work: { ...kikoeruWork, sourceType: "dlsite" } },
      root: kikoeruRoot,
      message: "只能记录 Kikoeru",
    },
    {
      name: "a work scoped to another root",
      payload: { rootId: 7, work: { ...kikoeruWork, id: "kikoeru:root-8:1234567" } },
      root: kikoeruRoot,
      message: "不属于指定的资料来源",
    },
    {
      name: "a media URL from another origin",
      payload: {
        rootId: 7,
        work: {
          ...kikoeruWork,
          mediaFiles: [{ ...kikoeruWork.mediaFiles[0], path: "https://example.com/track.wav" }],
        },
      },
      root: kikoeruRoot,
      message: "不属于指定的 Kikoeru 来源",
    },
    {
      name: "a non-Kikoeru root",
      payload: { rootId: 7, work: kikoeruWork },
      root: { ...kikoeruRoot, type: "local" },
      message: "不是 Kikoeru",
    },
    {
      name: "a removed root",
      payload: { rootId: 7, work: kikoeruWork },
      root: { ...kikoeruRoot, status: "removed" },
      message: "不存在或已被移除",
    },
  ])("rejects $name", ({ payload, root, message }) => {
    const handlers = createPlayerHandlers({
      repository: { get: vi.fn(), save: vi.fn() },
      worksRepository: {
        rememberKikoeruWork: vi.fn(),
        updateMediaFileDuration: vi.fn(),
        updateLastPlayedAt: vi.fn(),
      },
      rootsRepository: { getById: vi.fn().mockReturnValue(root) },
    });

    expect(() => handlers.rememberKikoeruWork(payload)).toThrow(message);
  });
});
