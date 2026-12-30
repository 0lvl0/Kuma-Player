import fs from "node:fs";
import fsp from "node:fs/promises";
import { Readable } from "node:stream";

export interface FileResponse {
  status: number;
  headers: Record<string, string>;
  stream: Readable;
}

export async function createRangeResponse(filePath: string, rangeHeader: string | null, head = false): Promise<FileResponse> {
  const stats = await fsp.stat(filePath);
  if (!stats.isFile()) throw Object.assign(new Error("Not a regular file"), { code: "ENOENT" });
  const size = stats.size;

  if (!rangeHeader) {
    return {
      status: 200,
      headers: {
        "accept-ranges": "bytes",
        "content-length": String(size),
      },
      stream: head || !size ? Readable.from([]) : fs.createReadStream(filePath, { end: size - 1 }),
    };
  }

  const range = parseRange(rangeHeader, size);
  if (!range) {
    return {
      status: 416,
      headers: {
        "content-range": `bytes */${size}`,
      },
      stream: Readable.from([]),
    };
  }

  return {
    status: 206,
    headers: {
      "accept-ranges": "bytes",
      "content-range": `bytes ${range.start}-${range.end}/${size}`,
      "content-length": String(range.end - range.start + 1),
    },
    stream: head ? Readable.from([]) : fs.createReadStream(filePath, { start: range.start, end: range.end }),
  };
}

function parseRange(rangeHeader: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;

  const startText = match[1] ?? "";
  const endText = match[2] ?? "";
  if (!startText && !endText) return null;

  let start: number;
  let end: number;
  if (!startText) {
    const suffixLength = Number(endText);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) return null;
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) : size - 1;
  }

  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= size) {
    return null;
  }

  return {
    start,
    end: Math.min(end, size - 1),
  };
}
