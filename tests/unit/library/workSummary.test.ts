import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { mapScannedWorksToSummaries } from "../../../src/main/library/workSummary";
import type { ScannedWork } from "../../../src/main/library/libraryScanner";

describe("mapScannedWorksToSummaries", () => {
  it("maps scanned works into renderer card summaries", () => {
    const works: ScannedWork[] = [
      {
        id: "dlsite:RJ01000001",
        sourceType: "dlsite",
        externalId: "RJ01000001",
        rjCode: "RJ01000001",
        workKind: "folder",
        language: "ja",
        creator: "サンプルサークル",
        title: "サンプル音声",
        rootPaths: ["/library/RJ01000001"],
        coverPath: "/library/RJ01000001/cover.jpg",
        files: [
          {
            type: "audio",
            path: "/library/RJ01000001/track.wav",
            relativePath: "track.wav",
            sizeBytes: 1,
            modifiedAt: "2026-06-04T00:00:00.000Z",
          },
          {
            type: "subtitle",
            path: "/library/RJ01000001/track.srt",
            relativePath: "track.srt",
            sizeBytes: 1,
            modifiedAt: "2026-06-04T00:00:00.000Z",
          },
          {
            type: "image",
            path: "/library/RJ01000001/cover.jpg",
            relativePath: "cover.jpg",
            sizeBytes: 1,
            modifiedAt: "2026-06-04T00:00:00.000Z",
          },
          {
            type: "video",
            path: "/library/RJ01000001/sample.mp4",
            relativePath: "sample.mp4",
            sizeBytes: 1,
            modifiedAt: "2026-06-04T00:00:00.000Z",
          },
        ],
      },
    ];

    expect(mapScannedWorksToSummaries(works)).toEqual([
      {
        id: "dlsite:RJ01000001",
        sourceType: "dlsite",
        externalId: "RJ01000001",
        rjCode: "RJ01000001",
        workKind: "folder",
        language: "ja",
        creator: "サンプルサークル",
        title: "サンプル音声",
        coverPath: pathToFileURL("/library/RJ01000001/cover.jpg").toString(),
        rootPaths: ["/library/RJ01000001"],
        audioCount: 1,
        imageCount: 1,
        videoCount: 1,
        hasSubtitles: true,
        progress: 0,
        lastPlayedAt: null,
        mediaFiles: [
          {
            type: "audio",
            path: "/library/RJ01000001/track.wav",
            relativePath: "track.wav",
            url: pathToFileURL("/library/RJ01000001/track.wav").toString(),
            durationMs: null,
            sizeBytes: 1,
            matchedSubtitle: {
              path: "/library/RJ01000001/track.srt",
              relativePath: "track.srt",
              url: pathToFileURL("/library/RJ01000001/track.srt").toString(),
            },
          },
          {
            type: "image",
            path: "/library/RJ01000001/cover.jpg",
            relativePath: "cover.jpg",
            url: pathToFileURL("/library/RJ01000001/cover.jpg").toString(),
            durationMs: null,
            sizeBytes: 1,
            matchedSubtitle: null,
          },
          {
            type: "video",
            path: "/library/RJ01000001/sample.mp4",
            relativePath: "sample.mp4",
            url: pathToFileURL("/library/RJ01000001/sample.mp4").toString(),
            durationMs: null,
            sizeBytes: 1,
            matchedSubtitle: null,
          },
        ],
        subtitleFiles: [
          {
            path: "/library/RJ01000001/track.srt",
            relativePath: "track.srt",
            url: pathToFileURL("/library/RJ01000001/track.srt").toString(),
          },
        ],
        metadataJson: null,
      },
    ]);
  });
});
