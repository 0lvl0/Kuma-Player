import { describe, expect, it, vi } from "vitest";
import { createSubtitleParseHandler } from "../../../src/main/ipc/subtitleHandlers";

describe("createSubtitleParseHandler", () => {
  it("reads and parses a subtitle file", async () => {
    const readFile = vi.fn().mockResolvedValue("1\n00:00:01,000 --> 00:00:02,000\nこんにちは");
    const handler = createSubtitleParseHandler({ readFile });

    await expect(handler({ path: "/library/track.srt" })).resolves.toEqual([
      {
        startMs: 1000,
        endMs: 2000,
        sourceText: "こんにちは",
        translatedText: null,
        editedText: null,
      },
    ]);
    expect(readFile).toHaveBeenCalledWith("/library/track.srt", "utf8");
  });

  it("fetches and parses a remote subtitle URL", async () => {
    const readFile = vi.fn();
    const fetchText = vi.fn().mockResolvedValue("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n远程字幕");
    const handler = createSubtitleParseHandler({ readFile, fetchText });

    await expect(handler({ path: "http://nas.local:8080/api/media/subtitle-1" })).resolves.toEqual([
      {
        startMs: 1000,
        endMs: 2000,
        sourceText: "远程字幕",
        translatedText: null,
        editedText: null,
      },
    ]);
    expect(fetchText).toHaveBeenCalledWith("http://nas.local:8080/api/media/subtitle-1");
    expect(readFile).not.toHaveBeenCalled();
  });

  it("rejects missing subtitle paths", async () => {
    const handler = createSubtitleParseHandler({ readFile: vi.fn() });

    await expect(handler({ path: "" })).rejects.toThrow(/Subtitle path is required/);
  });
});
