import { describe, expect, it } from "vitest";
import { getWorkDisplayCode } from "../../../src/renderer/components/workMetadata";
import type { WorkSummary } from "../../../src/renderer/components/types";

describe("work display codes", () => {
  it.each([
    { externalId: "1716841", expected: "RJ01716841" },
    { externalId: "12345", expected: "RJ012345" },
    { externalId: "12345678", expected: "RJ12345678" },
    { externalId: "1716841", rjCode: "rj012345", expected: "RJ012345" },
    { externalId: "1716841", metadataJson: { product_id: "BJ012345" }, expected: "BJ012345" },
    { externalId: "1716841", metadataJson: { source_type: "Custom" }, expected: "1716841" },
    { externalId: "1716841", metadataJson: { source_id: "custom-work" }, expected: "1716841" },
    { externalId: "1716841", sourceType: "manual", expected: "1716841" },
    { externalId: "123456789", expected: "123456789" },
    { externalId: "-1", expected: "-1" },
    { externalId: "0", expected: "0" },
    { externalId: null, expected: null },
  ])("formats $externalId as $expected without changing identity", ({ expected, ...fields }) => {
    const work = { sourceType: "kikoeru", rjCode: null, metadataJson: null, ...fields } as WorkSummary;
    const original = structuredClone(work);
    expect(getWorkDisplayCode(work)).toBe(expected);
    expect(work).toEqual(original);
  });
});
