import { describe, expect, it } from "vitest";
import { selectCoverPath } from "../../../src/main/library/coverSelector";

describe("selectCoverPath", () => {
  it("prioritizes image names that look like covers", () => {
    const cover = selectCoverPath([
      { path: "/library/RJ01000001/images/large.png", relativePath: "images/large.png", sizeBytes: 5_000 },
      { path: "/library/RJ01000001/Cover.jpg", relativePath: "Cover.jpg", sizeBytes: 100 },
    ]);

    expect(cover).toBe("/library/RJ01000001/Cover.jpg");
  });

  it("uses a root-level image before a larger nested image", () => {
    const cover = selectCoverPath([
      { path: "/library/RJ01000001/images/huge.png", relativePath: "images/huge.png", sizeBytes: 9_000 },
      { path: "/library/RJ01000001/sample.jpg", relativePath: "sample.jpg", sizeBytes: 100 },
    ]);

    expect(cover).toBe("/library/RJ01000001/sample.jpg");
  });

  it("falls back to the largest image", () => {
    const cover = selectCoverPath([
      { path: "/library/RJ01000001/images/small.png", relativePath: "images/small.png", sizeBytes: 100 },
      { path: "/library/RJ01000001/images/big.jpg", relativePath: "images/big.jpg", sizeBytes: 900 },
    ]);

    expect(cover).toBe("/library/RJ01000001/images/big.jpg");
  });

  it("returns null when there are no images", () => {
    expect(selectCoverPath([])).toBeNull();
  });
});
