import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface MediaCacheOptions {
  directory: string;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  blockSize?: number;
  onCompletenessChange?: () => void;
}

export interface MediaCacheSource {
  key: string;
  url: string;
}

interface MediaInfo {
  size: number;
  contentType: string;
  etag: string | null;
  lastModified: string | null;
}

interface CachedBlock {
  index: number;
  size: number;
  accessedAt: number;
}

interface CacheEntry {
  info: MediaInfo;
  blocks: Map<number, CachedBlock>;
}

interface Chunk {
  bytes: Uint8Array;
  info: MediaInfo;
}

interface Reservation {
  bytes: number;
  active: boolean;
}

interface PendingChunk {
  promise: Promise<Chunk>;
  controller: AbortController;
  readers: number;
  settled: boolean;
}

type ByteRange = { start: number; end: number | null } | { suffix: number };

const DEFAULT_MAX_BYTES = 5 * 1024 ** 3;
const DEFAULT_BLOCK_SIZE = 2 * 1024 ** 2;
const ownedFile = /^[a-f0-9]{64}\.(?:json(?:\.tmp)?|\d+\.(?:bin|tmp))$/;
const blockFile = /^([a-f0-9]{64})\.(\d+)\.bin$/;

function cacheId(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** The upstream response cannot safely be split into reusable byte ranges. */
class UncacheableResponse extends Error {}

/**
 * Disk quota counts media bytes, including reservations for in-flight writes.
 * URLs and credentials stay in memory. The caller owns source authorization and
 * must change the opaque key when the source or authenticated identity changes.
 */
export class MediaCache {
  private readonly directory: string;
  private readonly fetchImpl: typeof fetch;
  private readonly blockSize: number;
  private readonly onCompletenessChange?: () => void;
  private maxBytes: number;
  private usedBytes = 0;
  private reservedBytes = 0;
  private generation = 0;
  private closed = false;
  private initialized?: Promise<void>;
  private mutations: Promise<unknown> = Promise.resolve();
  private readonly entries = new Map<string, CacheEntry>();
  private readonly orphanedFiles = new Map<string, number>();
  private readonly versions = new Map<string, number>();
  private readonly pending = new Map<string, PendingChunk>();
  private readonly reservations = new Set<Reservation>();
  private readonly responses = new Set<AbortController>();

  constructor(options: MediaCacheOptions) {
    this.directory = options.directory;
    this.maxBytes = byteCount(options.maxBytes ?? DEFAULT_MAX_BYTES, "maxBytes");
    const requestedBlockSize = byteCount(options.blockSize ?? DEFAULT_BLOCK_SIZE, "blockSize");
    if (!requestedBlockSize || requestedBlockSize > 32 * 1024 ** 2) {
      throw new Error("blockSize must be between 1 byte and 32 MiB.");
    }
    this.blockSize = Math.min(requestedBlockSize, this.maxBytes || requestedBlockSize);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onCompletenessChange = options.onCompletenessChange;
  }

  initialize(): Promise<void> {
    this.initialized ??= this.lock(async () => {
      this.assertOpen();
      await mkdir(this.directory, { recursive: true });
      const names = await readdir(this.directory);
      const retained = new Set<string>();
      for (const name of names.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))) {
        const id = name.slice(0, -5);
        try {
          const data: unknown = JSON.parse(await readFile(join(this.directory, name), "utf8"));
          const entry = this.parseEntry(data);
          if (!entry) continue;
          for (const [index, block] of entry.blocks) {
            const filename = this.blockName(id, index);
            const file = await stat(join(this.directory, filename)).catch(() => null);
            if (!file?.isFile() || file.size !== block.size) entry.blocks.delete(index);
            else {
              retained.add(filename);
              this.usedBytes += block.size;
            }
          }
          if (entry.blocks.size) {
            retained.add(name);
            this.entries.set(id, entry);
          }
        } catch {
          // Interrupted or invalid indexes are disposable; media remains on its server.
        }
      }
      for (const name of names) {
        if (ownedFile.test(name) && !retained.has(name)) await this.removeFile(name);
      }
      await this.evictUntil(0);
    });
    return this.initialized;
  }

  async respond(source: MediaCacheSource, request: Request): Promise<Response> {
    source = { key: source.key, url: source.url };
    await this.initialize();
    this.assertOpen();
    const controller = new AbortController();
    const abort = () => controller.abort(request.signal.reason);
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) abort();
    this.responses.add(controller);
    const finish = () => {
      request.signal.removeEventListener("abort", abort);
      this.responses.delete(controller);
    };
    try {
      controller.signal.throwIfAborted();
      if (request.method !== "GET" && request.method !== "HEAD") {
        finish();
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      const id = cacheId(source.key);
      const generation = this.generation;
      const version = this.version(id);
      const known = this.entries.get(id)?.info;
      const range = parseRange(request.headers.get("range"));
      if (range === false) {
        finish();
        return rangeNotSatisfiable(known?.size);
      }
      if (known && resolveRange(range, known.size) === null) {
        finish();
        return rangeNotSatisfiable(known.size);
      }
      if (request.method === "HEAD" && known) {
        finish();
        return mediaResponse(null, known, range);
      }
      if (request.method === "HEAD" || this.maxBytes === 0) {
        return await this.passthrough(source, request, controller, finish);
      }
      const firstPosition = known ? resolveRange(range, known.size)!.start
        : range && "start" in range ? range.start : 0;
      const firstIndex = Math.floor(firstPosition / this.blockSize);
      let first: Chunk;
      try {
        first = await this.getChunk(source, id, firstIndex, generation, version, controller.signal, known);
      } catch (error) {
        if (!(error instanceof UncacheableResponse)) throw error;
        return await this.passthrough(source, request, controller, finish);
      }
      const info = first.info;
      const bounds = resolveRange(range, info.size);
      if (!bounds) {
        finish();
        return rangeNotSatisfiable(info.size);
      }
      let position = bounds.start;
      let initial: Chunk | undefined = first;
      const stream = new ReadableStream<Uint8Array>({
        pull: async (output) => {
          try {
            controller.signal.throwIfAborted();
            if (position > bounds.end) {
              finish();
              output.close();
              return;
            }
            const index = Math.floor(position / this.blockSize);
            const chunk = initial && index === firstIndex ? initial
              : await this.getChunk(source, id, index, generation, version, controller.signal, info);
            initial = undefined;
            const offset = position - index * this.blockSize;
            const count = Math.min(chunk.bytes.byteLength - offset, bounds.end - position + 1);
            if (count <= 0) throw new Error("Media response ended before the requested range.");
            output.enqueue(chunk.bytes.subarray(offset, offset + count));
            position += count;
            if (position > bounds.end) {
              finish();
              output.close();
            }
          } catch (error) {
            finish();
            controller.abort(error);
            output.error(error);
          }
        },
        cancel: (reason) => {
          controller.abort(reason);
          finish();
        },
      }, { highWaterMark: 0 });
      return mediaResponse(stream, info, range);
    } catch (error) {
      controller.abort(error);
      finish();
      throw error;
    }
  }

  async stats(): Promise<{ usedBytes: number; maxBytes: number; entryCount: number }> {
    await this.initialize();
    return this.lock(() => ({
      usedBytes: this.usedBytes,
      maxBytes: this.maxBytes,
      entryCount: this.entries.size,
    }));
  }

  async completeIndices(keys: ReadonlyArray<string | null>): Promise<number[]> {
    await this.initialize();
    return this.lock(() => {
      const indices: number[] = [];
      keys.forEach((key, index) => {
        const entry = key ? this.entries.get(cacheId(key)) : undefined;
        if (entry && this.isComplete(entry)) indices.push(index);
      });
      return indices;
    });
  }

  async setMaxBytes(value: number): Promise<void> {
    const next = byteCount(value, "maxBytes");
    await this.initialize();
    await this.lock(async () => {
      this.assertOpen();
      const previous = this.maxBytes;
      if (next < this.maxBytes) this.releaseAllReservations();
      this.maxBytes = next;
      try {
        await this.evictUntil(0);
        if (this.usedBytes > next) throw new Error("The cache could not release enough disk space.");
      } catch (error) {
        this.maxBytes = previous;
        throw error;
      }
    });
  }

  async clear(): Promise<void> {
    await this.initialize();
    await this.lock(async () => {
      this.assertOpen();
      this.generation += 1;
      this.releaseAllReservations();
      let completenessChanged = false;
      try {
        for (const name of await readdir(this.directory)) {
          if (!ownedFile.test(name)) continue;
          await this.removeFile(name);
          // Account for each removed block even if a later file cannot be removed.
          const match = blockFile.exec(name);
          if (match) {
            const [, id, index] = match;
            const entry = this.entries.get(id);
            const block = entry?.blocks.get(Number(index));
            if (entry && block) completenessChanged = this.forgetBlock(id, entry, block) || completenessChanged;
          }
          this.usedBytes -= this.orphanedFiles.get(name) ?? 0;
          this.orphanedFiles.delete(name);
        }
        completenessChanged ||= [...this.entries.values()].some((entry) => this.isComplete(entry));
        this.entries.clear();
        this.orphanedFiles.clear();
        this.usedBytes = 0;
      } finally {
        if (completenessChanged) this.onCompletenessChange?.();
      }
    });
  }

  async close(): Promise<void> {
    await this.initialize();
    await this.lock(async () => {
      if (this.closed) return;
      this.closed = true;
      this.generation += 1;
      this.releaseAllReservations();
      for (const controller of this.responses) controller.abort();
      for (const pending of this.pending.values()) pending.controller.abort();
      for (const [id, entry] of this.entries) await this.saveEntry(id, entry);
    });
  }

  private async getChunk(
    source: MediaCacheSource, id: string, index: number, generation: number, version: number,
    signal: AbortSignal, expected?: MediaInfo,
  ): Promise<Chunk> {
    signal.throwIfAborted();
    const cached = await this.lock(async () => {
      this.assertOpen();
      if (generation !== this.generation || version !== this.version(id)) return null;
      const entry = this.entries.get(id);
      const block = entry?.blocks.get(index);
      if (!entry || !block) return null;
      if (expected && !sameMedia(expected, entry.info)) throw new Error("The cached media has changed.");
      const bytes = await readFile(join(this.directory, this.blockName(id, index))).catch(() => null);
      if (!bytes || bytes.byteLength !== block.size) {
        await this.removeBlock(id, entry, block).catch(() => {});
        return null;
      }
      block.accessedAt = Date.now();
      return { bytes, info: entry.info };
    });
    signal.throwIfAborted();
    if (cached) return cached;
    const pendingKey = `${generation}:${version}:${id}:${index}`;
    let pending = this.pending.get(pendingKey);
    if (!pending || pending.controller.signal.aborted) {
      const controller = new AbortController();
      pending = {
        controller, readers: 0, settled: false,
        promise: this.download(source, id, index, generation, version, controller.signal, expected),
      };
      this.pending.set(pendingKey, pending);
      const complete = () => {
        pending!.settled = true;
        if (this.pending.get(pendingKey) === pending) this.pending.delete(pendingKey);
      };
      void pending.promise.then(complete, complete);
    }
    const chunk = await this.waitForChunk(pending, signal);
    if (expected && !sameMedia(expected, chunk.info)) {
      await this.invalidate(id, version, generation);
      throw new Error("The media changed while it was being downloaded.");
    }
    return chunk;
  }

  private async waitForChunk(pending: PendingChunk, signal: AbortSignal): Promise<Chunk> {
    pending.readers += 1;
    let onAbort: () => void = () => {};
    try {
      return await Promise.race([
        pending.promise,
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      pending.readers -= 1;
      if (!pending.readers && !pending.settled) pending.controller.abort();
    }
  }

  private async download(
    source: MediaCacheSource, id: string, index: number, generation: number, version: number,
    signal: AbortSignal, expected?: MediaInfo,
  ): Promise<Chunk> {
    const start = index * this.blockSize;
    const end = Math.min(start + this.blockSize - 1, expected ? expected.size - 1 : Number.MAX_SAFE_INTEGER);
    const reservation = await this.lock(async () => {
      if (this.closed || generation !== this.generation || version !== this.version(id)) return null;
      return this.reserve(end - start + 1).catch(() => null);
    });
    try {
      const headers = new Headers({ Range: `bytes=${start}-${end}`, "Accept-Encoding": "identity" });
      const validator = expected?.etag && !expected.etag.startsWith("W/") ? expected.etag : expected?.lastModified;
      if (validator) headers.set("If-Range", validator);
      signal.throwIfAborted();
      const response = await this.fetchImpl(source.url, { headers, signal, cache: "no-store" });
      const contentRange = parseContentRange(response.headers.get("content-range"));
      const encoding = response.headers.get("content-encoding");
      if (response.status !== 206 || !contentRange || contentRange.start !== start
        || contentRange.end !== Math.min(end, contentRange.size - 1)
        || (encoding && encoding !== "identity")) {
        await response.body?.cancel();
        if (expected) await this.invalidate(id, version, generation);
        throw new UncacheableResponse("The source does not support consistent byte ranges.");
      }
      const info: MediaInfo = {
        size: contentRange.size,
        contentType: response.headers.get("content-type") || "application/octet-stream",
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
      };
      if (expected && !sameMedia(expected, info)) {
        await response.body?.cancel();
        await this.invalidate(id, version, generation);
        throw new Error("The media changed while it was being downloaded.");
      }
      const length = contentRange.end - start + 1;
      const declaredLength = response.headers.get("content-length");
      if (declaredLength !== null && Number(declaredLength) !== length) {
        await response.body?.cancel();
        throw new Error("The media range length is inconsistent.");
      }
      const bytes = await readChunkBody(response, length, signal);
      await this.lock(async () => {
        if (!reservation?.active || this.closed || generation !== this.generation || version !== this.version(id)) return;
        const existing = this.entries.get(id);
        if (existing?.blocks.has(index)) return;
        if (existing && !sameMedia(existing.info, info)) return;
        const entry = existing ?? { info, blocks: new Map<number, CachedBlock>() };
        const block: CachedBlock = { index, size: length, accessedAt: Date.now() };
        const temporary = `${id}.${index}.tmp`;
        const destination = this.blockName(id, index);
        let dataFile = temporary;
        try {
          await writeFile(join(this.directory, temporary), bytes, { flag: "wx" });
          await rename(join(this.directory, temporary), join(this.directory, destination));
          dataFile = destination;
          entry.blocks.set(index, block);
          await this.saveEntry(id, entry);
          this.entries.set(id, entry);
          this.release(reservation);
          this.usedBytes += length - (this.orphanedFiles.get(destination) ?? 0);
          this.orphanedFiles.delete(destination);
        } catch {
          entry.blocks.delete(index);
          this.release(reservation);
          await this.discardFailedWrite(temporary, dataFile === temporary ? length : 0);
          await this.discardFailedWrite(destination, dataFile === destination ? length : 0);
          await this.removeFile(`${id}.json.tmp`).catch(() => {});
          // A full/unwritable disk must not prevent the already-downloaded media playing.
          return;
        }
        if (this.isComplete(entry)) this.onCompletenessChange?.();
      });
      return { bytes, info };
    } finally {
      await this.lock(() => this.release(reservation));
    }
  }

  private async passthrough(
    source: MediaCacheSource, request: Request, controller: AbortController, finish: () => void,
  ): Promise<Response> {
    const headers = new Headers({ "Accept-Encoding": "identity" });
    const range = request.headers.get("range");
    if (range) headers.set("Range", range);
    const upstream = await this.fetchImpl(source.url, {
      method: request.method, headers, signal: controller.signal, cache: "no-store",
    });
    const responseHeaders = new Headers(upstream.headers);
    for (const name of ["transfer-encoding", "connection", "keep-alive", "trailer"]) responseHeaders.delete(name);
    const encoding = responseHeaders.get("content-encoding");
    if (encoding && encoding !== "identity") {
      // Fetch exposes decoded bytes but can retain the original wire headers.
      responseHeaders.delete("content-encoding");
      responseHeaders.delete("content-length");
    }
    if (!upstream.body || request.method === "HEAD") {
      finish();
      return new Response(null, { status: upstream.status, headers: responseHeaders });
    }
    const reader = upstream.body.getReader();
    return new Response(new ReadableStream<Uint8Array>({
      pull: async (output) => {
        try {
          controller.signal.throwIfAborted();
          const item = await reader.read();
          if (item.done) {
            finish();
            output.close();
          } else output.enqueue(item.value);
        } catch (error) {
          finish();
          output.error(error);
        }
      },
      cancel: async (reason) => {
        controller.abort(reason);
        finish();
        await reader.cancel(reason);
      },
    }, { highWaterMark: 0 }), { status: upstream.status, headers: responseHeaders });
  }

  private async reserve(bytes: number): Promise<Reservation | null> {
    if (bytes <= 0 || bytes > this.maxBytes) return null;
    await this.evictUntil(bytes);
    if (this.usedBytes + this.reservedBytes + bytes > this.maxBytes) return null;
    const reservation = { bytes, active: true };
    this.reservations.add(reservation);
    this.reservedBytes += bytes;
    return reservation;
  }

  private release(reservation: Reservation | null): void {
    if (!reservation?.active) return;
    reservation.active = false;
    this.reservedBytes -= reservation.bytes;
    this.reservations.delete(reservation);
  }

  private releaseAllReservations(): void {
    for (const reservation of this.reservations) reservation.active = false;
    this.reservations.clear();
    this.reservedBytes = 0;
  }

  private async evictUntil(incoming: number): Promise<void> {
    for (const name of this.orphanedFiles.keys()) {
      await this.discardFailedWrite(name, this.orphanedFiles.get(name)!);
    }
    const blocks = [...this.entries].flatMap(([id, entry]) =>
      [...entry.blocks.values()].map((block) => ({ id, entry, block })));
    blocks.sort((left, right) => left.block.accessedAt - right.block.accessedAt);
    for (const { id, entry, block } of blocks) {
      if (this.usedBytes + this.reservedBytes + incoming <= this.maxBytes) break;
      await this.removeBlock(id, entry, block);
    }
  }

  private async discardFailedWrite(name: string, possibleBytes: number): Promise<void> {
    let remaining = 0;
    try {
      await this.removeFile(name);
    } catch {
      try {
        const file = await stat(join(this.directory, name));
        remaining = file.isFile() ? file.size : 0;
      } catch (error) {
        // If permissions prevent measuring a leftover, retain its reservation as
        // a conservative quota estimate until a later cleanup succeeds.
        remaining = (error as NodeJS.ErrnoException).code === "ENOENT"
          ? 0 : Math.max(possibleBytes, this.orphanedFiles.get(name) ?? 0);
      }
    }
    this.usedBytes += remaining - (this.orphanedFiles.get(name) ?? 0);
    if (remaining) this.orphanedFiles.set(name, remaining);
    else this.orphanedFiles.delete(name);
  }

  private async removeBlock(id: string, entry: CacheEntry, block: CachedBlock): Promise<void> {
    await this.removeFile(this.blockName(id, block.index));
    if (this.forgetBlock(id, entry, block)) this.onCompletenessChange?.();
    if (entry.blocks.size) await this.saveEntry(id, entry);
    else await this.removeFile(`${id}.json`);
  }

  private forgetBlock(id: string, entry: CacheEntry, block: CachedBlock): boolean {
    const wasComplete = this.isComplete(entry);
    this.usedBytes -= block.size;
    entry.blocks.delete(block.index);
    if (!entry.blocks.size) this.entries.delete(id);
    return wasComplete;
  }

  private isComplete(entry: CacheEntry): boolean {
    // Loaded and newly written blocks each have a validated index and exact length.
    return entry.blocks.size === Math.ceil(entry.info.size / this.blockSize);
  }

  private async removeEntry(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    for (const block of [...entry.blocks.values()]) await this.removeBlock(id, entry, block);
  }

  private invalidate(id: string, version: number, generation: number): Promise<void> {
    return this.lock(async () => {
      if (generation !== this.generation || version !== this.version(id)) return;
      this.versions.set(id, version + 1);
      await this.removeEntry(id);
    });
  }

  private async saveEntry(id: string, entry: CacheEntry): Promise<void> {
    const temporary = `${id}.json.tmp`;
    await writeFile(join(this.directory, temporary), JSON.stringify({
      version: 1, blockSize: this.blockSize, info: entry.info, blocks: [...entry.blocks.values()],
    }));
    await rename(join(this.directory, temporary), join(this.directory, `${id}.json`));
  }

  private parseEntry(value: unknown): CacheEntry | null {
    if (!value || typeof value !== "object") return null;
    const data = value as Record<string, unknown>;
    if (data.version !== 1 || data.blockSize !== this.blockSize || !data.info || typeof data.info !== "object"
      || !Array.isArray(data.blocks)) return null;
    const stored = data.info as MediaInfo;
    const info = { size: stored.size, contentType: stored.contentType, etag: stored.etag, lastModified: stored.lastModified };
    if (!Number.isSafeInteger(info.size) || info.size <= 0 || typeof info.contentType !== "string"
      || info.contentType.length > 512 || !nullableHeader(info.etag) || !nullableHeader(info.lastModified)) return null;
    const blocks = new Map<number, CachedBlock>();
    for (const block of data.blocks as CachedBlock[]) {
      if (!block || !Number.isSafeInteger(block.index) || block.index < 0
        || block.index * this.blockSize >= info.size
        || block.size !== Math.min(this.blockSize, info.size - block.index * this.blockSize)
        || !Number.isFinite(block.accessedAt)) return null;
      blocks.set(block.index, { index: block.index, size: block.size, accessedAt: block.accessedAt });
    }
    return { info, blocks };
  }

  private blockName(id: string, index: number): string { return `${id}.${index}.bin`; }
  private version(id: string): number { return this.versions.get(id) ?? 0; }
  private removeFile(name: string): Promise<void> { return rm(join(this.directory, name), { force: true }); }
  private assertOpen(): void { if (this.closed) throw new Error("Media cache is closed."); }
  private lock<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.mutations.then(operation);
    this.mutations = result.catch(() => {});
    return result;
  }
}

function byteCount(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative safe integer.`);
  return value;
}

function nullableHeader(value: unknown): boolean {
  return value === null || typeof value === "string" && value.length <= 2_048 && !/[\r\n]/.test(value);
}

function sameMedia(left: MediaInfo, right: MediaInfo): boolean {
  return left.size === right.size && (!left.etag || left.etag === right.etag)
    && (!left.lastModified || left.lastModified === right.lastModified);
}

function parseRange(header: string | null): ByteRange | null | false {
  if (header === null) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || !match[1] && !match[2]) return false;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return Number.isSafeInteger(suffix) && suffix > 0 ? { suffix } : false;
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : null;
  if (!Number.isSafeInteger(start) || end !== null && (!Number.isSafeInteger(end) || end < start)) return false;
  return { start, end };
}

function resolveRange(range: ByteRange | null, size: number): { start: number; end: number } | null {
  if (!range) return { start: 0, end: size - 1 };
  if ("suffix" in range) return { start: Math.max(0, size - range.suffix), end: size - 1 };
  if (range.start >= size) return null;
  return { start: range.start, end: Math.min(range.end ?? size - 1, size - 1) };
}

function parseContentRange(header: string | null): { start: number; end: number; size: number } | null {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header ?? "");
  if (!match) return null;
  const [start, end, size] = match.slice(1).map(Number);
  if (![start, end, size].every(Number.isSafeInteger) || start < 0 || end < start || size <= end) return null;
  return { start, end, size };
}

function mediaResponse(body: ReadableStream<Uint8Array> | null, info: MediaInfo, range: ByteRange | null): Response {
  const bounds = resolveRange(range, info.size)!;
  const headers = new Headers({
    "Content-Type": info.contentType,
    "Content-Length": String(bounds.end - bounds.start + 1),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  });
  if (range) headers.set("Content-Range", `bytes ${bounds.start}-${bounds.end}/${info.size}`);
  if (info.etag) headers.set("ETag", info.etag);
  if (info.lastModified) headers.set("Last-Modified", info.lastModified);
  return new Response(body, { status: range ? 206 : 200, headers });
}

function rangeNotSatisfiable(size?: number): Response {
  return new Response(null, {
    status: 416,
    headers: size === undefined ? {} : { "Content-Range": `bytes */${size}` },
  });
}

async function readChunkBody(response: Response, length: number, signal: AbortSignal): Promise<Uint8Array> {
  if (!response.body) throw new Error("The media range has no body.");
  const reader = response.body.getReader();
  const bytes = new Uint8Array(length);
  let offset = 0;
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const item = await reader.read();
      signal.throwIfAborted();
      if (item.done) break;
      if (offset + item.value.byteLength > length) throw new Error("The media range exceeds its declared length.");
      bytes.set(item.value, offset);
      offset += item.value.byteLength;
    }
    if (offset !== length) throw new Error("The media range was truncated.");
    return bytes;
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}
