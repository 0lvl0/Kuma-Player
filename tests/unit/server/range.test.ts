import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRangeResponse } from "../../../server/range";

let tempDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "nas-range-"));
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe("createRangeResponse", () => {
  it("rejects directories and handles empty files, suffix ranges and HEAD without opening a body", async () => {
    await expect(createRangeResponse(tempDir, null)).rejects.toMatchObject({ code: "ENOENT" });
    const file = path.join(tempDir, "empty.bin");
    await fs.writeFile(file, "");
    expect((await createRangeResponse(file, "bytes=-1")).status).toBe(416);
    const empty = await createRangeResponse(file, null);
    expect(empty.headers["content-length"]).toBe("0");
    expect(await streamToString(empty.stream)).toBe("");
    await fs.writeFile(file, "12345");
    const head = await createRangeResponse(file, " Bytes=-2 ", true);
    expect(head.headers["content-range"]).toBe("bytes 3-4/5");
    expect(await streamToString(head.stream)).toBe("");
  });

  it("returns a 206 response with the requested byte slice", async () => {
    const filePath = path.join(tempDir, "sample.bin");
    await fs.writeFile(filePath, "0123456789");

    const response = await createRangeResponse(filePath, "bytes=2-5");

    expect(response.status).toBe(206);
    expect(response.headers["content-range"]).toBe("bytes 2-5/10");
    expect(response.headers["content-length"]).toBe("4");
    await expect(streamToString(response.stream)).resolves.toBe("2345");
  });

  it("rejects invalid ranges", async () => {
    const filePath = path.join(tempDir, "sample.bin");
    await fs.writeFile(filePath, "0123456789");

    const response = await createRangeResponse(filePath, "bytes=20-30");

    expect(response.status).toBe(416);
    expect(response.headers["content-range"]).toBe("bytes */10");
  });
});

async function streamToString(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
