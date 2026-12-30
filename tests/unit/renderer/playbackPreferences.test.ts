import { afterEach, describe, expect, it } from "vitest";
import {
  maximumPlaybackSeekSeconds,
  minimumPlaybackSeekSeconds,
  normalizePlaybackSeekSeconds,
  playbackSeekBackwardStorageKey,
  playbackSeekForwardStorageKey,
  readPlaybackSeekIntervals,
  savePlaybackSeekInterval,
} from "../../../src/renderer/playbackPreferences";

afterEach(() => {
  localStorage.clear();
});

describe("playbackPreferences", () => {
  it("存储不可读时沿用默认跳转时间", () => {
    expect(readPlaybackSeekIntervals({getItem:()=>{throw new Error("disabled");}}))
      .toEqual({backwardSeconds:15,forwardSeconds:15});
  });
  it("uses safe defaults for missing or malformed values", () => {
    expect(readPlaybackSeekIntervals()).toEqual({
      backwardSeconds: 15,
      forwardSeconds: 15,
    });

    localStorage.setItem(playbackSeekBackwardStorageKey, "not-a-number");
    localStorage.setItem(playbackSeekForwardStorageKey, "");
    expect(readPlaybackSeekIntervals()).toEqual({
      backwardSeconds: 15,
      forwardSeconds: 15,
    });
  });

  it("rounds and clamps seek intervals before persisting them", () => {
    expect(normalizePlaybackSeekSeconds(-20)).toBe(minimumPlaybackSeekSeconds);
    expect(normalizePlaybackSeekSeconds(12.6)).toBe(13);
    expect(normalizePlaybackSeekSeconds(999)).toBe(maximumPlaybackSeekSeconds);

    expect(savePlaybackSeekInterval("backwardSeconds", -20)).toBe(minimumPlaybackSeekSeconds);
    expect(localStorage.getItem(playbackSeekForwardStorageKey)).toBeNull();
    expect(savePlaybackSeekInterval("forwardSeconds", 999)).toBe(maximumPlaybackSeekSeconds);
    expect(localStorage.getItem(playbackSeekBackwardStorageKey)).toBe("1");
    expect(localStorage.getItem(playbackSeekForwardStorageKey)).toBe("300");
  });
});
