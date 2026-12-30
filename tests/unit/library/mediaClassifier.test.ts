import { describe, expect, it } from "vitest";
import { classifyMediaFile } from "../../../src/main/library/mediaClassifier";

describe("classifyMediaFile", () => {
  it("classifies supported audio files", () => {
    expect(classifyMediaFile("/library/RJ01000001/track.WAV")).toBe("audio");
    expect(classifyMediaFile("/library/RJ01000001/track.mp3")).toBe("audio");
  });

  it("classifies supported video, image, and subtitle files", () => {
    expect(classifyMediaFile("/library/RJ01000001/movie.MP4")).toBe("video");
    expect(classifyMediaFile("/library/RJ01000001/cover.PNG")).toBe("image");
    expect(classifyMediaFile("/library/RJ01000001/subtitles.ass")).toBe("subtitle");
  });

  it("returns null for unsupported extensions", () => {
    expect(classifyMediaFile("/library/RJ01000001/readme.txt")).toBeNull();
  });
});
