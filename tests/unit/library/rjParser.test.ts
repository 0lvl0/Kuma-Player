import { describe, expect, it } from "vitest";
import { extractRjCode } from "../../../src/main/library/rjParser";

describe("extractRjCode", () => {
  it("extracts an RJ code from a library path", () => {
    expect(extractRjCode("/Volumes/VoiceWork/RJ01000001/title")).toBe("RJ01000001");
  });

  it("normalizes lowercase RJ codes to uppercase", () => {
    expect(extractRjCode("/Volumes/VoiceWork/rj01000001/title")).toBe("RJ01000001");
  });

  it("returns null when no RJ code is present", () => {
    expect(extractRjCode("/Volumes/VoiceWork/no-code/title")).toBeNull();
  });
});
