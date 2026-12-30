import { describe, expect, it } from "vitest";
import {
  fitSubtitleWindowBounds,
  hasVisibleSubtitleText,
  initialSubtitleWindowBounds,
  parseSubtitleWindowSize,
} from "../../../src/main/windows/subtitleWindowLayout";

describe("subtitle window layout", () => {
  const workArea = { x: 0, y: 24, width: 1440, height: 876 };

  it("treats empty and whitespace-only cues as invisible", () => {
    expect(hasVisibleSubtitleText("")).toBe(false);
    expect(hasVisibleSubtitleText("  \n\t\r\n")).toBe(false);
    expect(hasVisibleSubtitleText("  こんにちは  ")).toBe(true);
  });

  it("accepts only finite positive renderer measurements", () => {
    expect(parseSubtitleWindowSize({ width: 351.4, height: 50.2 })).toEqual({ width: 352, height: 51 });
    expect(parseSubtitleWindowSize({ width: 0, height: 50 })).toBeNull();
    expect(parseSubtitleWindowSize({ width: Number.POSITIVE_INFINITY, height: 50 })).toBeNull();
    expect(parseSubtitleWindowSize({ width: "352", height: 51 })).toBeNull();
    expect(parseSubtitleWindowSize(null)).toBeNull();
  });

  it("starts hidden-sized at the expected desktop lyric anchor", () => {
    expect(initialSubtitleWindowBounds(workArea)).toEqual({
      x: 720,
      y: 839,
      width: 1,
      height: 1,
    });
  });

  it("fits measured content while preserving the centre and bottom anchor", () => {
    expect(
      fitSubtitleWindowBounds(
        { x: 270, y: 720, width: 900, height: 120 },
        { width: 420, height: 52 },
        workArea,
      ),
    ).toEqual({ x: 510, y: 788, width: 420, height: 52 });
  });

  it("clamps oversized content and edge positions to the display work area", () => {
    expect(
      fitSubtitleWindowBounds(
        { x: -30, y: 10, width: 300, height: 100 },
        { width: 3000, height: 2000 },
        workArea,
      ),
    ).toEqual({ x: 0, y: 24, width: 1360, height: 796 });
  });
});
