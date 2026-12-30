import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveValidationRoots } from "../../e2e/readOnlyLibraryValidation";

describe("resolveValidationRoots", () => {
  it("uses the library root when no sample paths are configured", () => {
    expect(resolveValidationRoots("/library/root", undefined)).toEqual([path.resolve("/library/root")]);
  });

  it("resolves comma-separated sample paths inside the library root", () => {
    expect(resolveValidationRoots("/library/root", "RJ01000154, nested/RJ01000155 ")).toEqual([
      path.resolve("/library/root/RJ01000154"),
      path.resolve("/library/root/nested/RJ01000155"),
    ]);
  });

  it("rejects sample paths outside the library root", () => {
    expect(() => resolveValidationRoots("/library/root", "../outside")).toThrow(/inside the library root/);
  });
});
