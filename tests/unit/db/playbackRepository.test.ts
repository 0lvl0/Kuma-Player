import { describe, expect, it } from "vitest";
import { createInMemoryDatabase } from "../../../src/main/db/database";
import { PlaybackRepository } from "../../../src/main/db/repositories/playbackRepository";
import { migrate } from "../../../src/main/db/schema";

describe("PlaybackRepository", () => {
  it("persists playback state by file path", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const repo = new PlaybackRepository(db);

    repo.save({
      filePath: "/library/RJ01000001/track.mp3",
      positionMs: 42000,
      durationMs: 120000,
    });

    expect(repo.get("/library/RJ01000001/track.mp3")).toEqual(
      expect.objectContaining({
        filePath: "/library/RJ01000001/track.mp3",
        positionMs: 42000,
        durationMs: 120000,
        updatedAt: expect.any(String),
      }),
    );
  });

  it("updates existing playback state for the same file path", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const repo = new PlaybackRepository(db);

    repo.save({
      filePath: "/library/RJ01000001/track.mp3",
      positionMs: 42000,
      durationMs: 120000,
    });
    repo.save({
      filePath: "/library/RJ01000001/track.mp3",
      positionMs: 64000,
      durationMs: 120000,
    });

    expect(repo.get("/library/RJ01000001/track.mp3")).toEqual(
      expect.objectContaining({
        positionMs: 64000,
        durationMs: 120000,
      }),
    );
  });
});
