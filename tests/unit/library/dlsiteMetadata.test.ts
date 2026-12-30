import { describe, expect, it } from "vitest";
import { parseDlsiteApiResponse, buildDlsiteApiUrl } from "../../../src/main/library/dlsiteMetadata";

describe("buildDlsiteApiUrl", () => {
  it("builds URL with RJ code", () => {
    expect(buildDlsiteApiUrl("RJ01000001")).toBe(
      "https://www.dlsite.com/maniax/api/=/product.json?workno=RJ01000001",
    );
  });

  it("normalizes lowercase rj code", () => {
    expect(buildDlsiteApiUrl("rj01000001")).toBe(
      "https://www.dlsite.com/maniax/api/=/product.json?workno=RJ01000001",
    );
  });
});

describe("parseDlsiteApiResponse", () => {
  it("parses a valid API response", () => {
    const apiResponse = [
      {
        work_name: "テスト音声",
        maker: "テストサークル",
        voiceactors: ["声優A", "声優B"],
        genre: ["tag1", "tag2"],
        work_image: "img/ RJ01000001.jpg",
      },
    ];

    const result = parseDlsiteApiResponse(apiResponse, "RJ01000001");
    expect(result).toEqual({
      title: "テスト音声",
      circle: "テストサークル",
      voiceActors: ["声優A", "声優B"],
      genres: ["tag1", "tag2"],
      coverImageUrl: expect.stringContaining("RJ01000001"),
    });
  });

  it("returns null for empty response", () => {
    expect(parseDlsiteApiResponse([], "RJ01000001")).toBeNull();
  });

  it("handles missing optional fields", () => {
    const apiResponse = [{ work_name: "テスト音声" }];
    const result = parseDlsiteApiResponse(apiResponse, "RJ01000001");
    expect(result).toEqual({
      title: "テスト音声",
      circle: null,
      voiceActors: [],
      genres: [],
      coverImageUrl: null,
    });
  });
});
