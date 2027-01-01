import fs from "node:fs";
import fsp from "node:fs/promises";
import { Readable } from "node:stream";
import { mediaVersion } from "./mediaVersion.js";

export interface FileResponse {
  status: number;
  headers: Record<string, string>;
  stream: Readable;
}

export async function createRangeResponse(
  filePath: string, rangeHeader: string | null, head = false, revision?: string,
): Promise<FileResponse> {
  // A source can be replaced between scans. Validate and stream the same open
  // file so a stale URL cannot fill part of an older cached video with new bytes.
  const handle = revision && !head ? await fsp.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK) : null;
  let streaming = false;
  try {
    const stats = handle ? await handle.stat({ bigint: true }) : await fsp.stat(filePath, { bigint: true });
    if (!stats.isFile() || (revision && mediaVersion(stats) !== revision)) {
      throw Object.assign(new Error("Media unavailable"), { code: "ENOENT" });
    }
    return rangeResponse(Number(stats.size), rangeHeader, (start, end) => {
      if (head || end < start) return Readable.from([]);
      if (!handle || !revision) return fs.createReadStream(filePath, { start, end });
      const stream = versionedStream(handle, revision, start, end);
      streaming = true;
      return stream;
    });
  } finally {
    if (handle && !streaming) await handle.close();
  }
}

function versionedStream(handle: fsp.FileHandle, revision: string, start: number, end: number): Readable {
  // An open descriptor survives renames, but writes in place can still reach
  // it. Check each bounded read before handing any of its bytes to the client.
  const chunkSize = 256 * 1024;
  let offset = start;
  return new Readable({
    highWaterMark: chunkSize,
    async read() {
      if (offset > end) { this.push(null); return; }
      try {
        const length = Math.min(chunkSize, end - offset + 1);
        const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(length), 0, length, offset);
        if (!bytesRead || mediaVersion(await handle.stat({ bigint: true })) !== revision) {
          throw new Error("Media changed during read");
        }
        offset += bytesRead;
        this.push(buffer.subarray(0, bytesRead));
      } catch (error) { this.destroy(error as Error); }
    },
    destroy(error, done) {
      void handle.close().then(() => done(error), done);
    },
  });
}

function rangeResponse(size: number, rangeHeader: string | null, read: (start: number, end: number) => Readable): FileResponse {
  if (!rangeHeader) {
    return {
      status: 200,
      headers: {
        "accept-ranges": "bytes",
        "content-length": String(size),
      },
      stream: read(0, size - 1),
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
    stream: read(range.start, range.end),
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
