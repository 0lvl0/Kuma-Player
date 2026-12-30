import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

export interface VoiceComicCoverImage { bytes: Uint8Array; contentType: string }
/** 本地无法解码 GIF/WebP，但下载与格式边界完整；可由浏览器显示原图，不能写入缓存。 */
export class VoiceComicCoverPassthroughError extends Error {
  constructor(readonly image: VoiceComicCoverImage) { super("漫画封面需由浏览器解码。"); }
}
export interface VoiceComicCoverCacheOptions {
  rootDir: string;
  validateImage: (bytes: Uint8Array) => boolean;
  transformImage?: (bytes: Uint8Array, contentType: string) => VoiceComicCoverImage | null;
  maxImageBytes?: number;
  maxTotalBytes?: number;
  maxConcurrentDownloads?: number;
  downloadIdleMs?: number;
  downloadTimeoutMs?: number;
  ttlMs?: number;
  now?: () => number;
}
interface Entry { size: number; createdAt: number }
interface Pending { controller: AbortController; readers: number; settled: boolean; promise: Promise<VoiceComicCoverImage> }
interface DownloadWaiter { signal: AbortSignal; abort: () => void; resolve: (release: () => void) => void; reject: (reason: unknown) => void }
const ownedFile = /^([a-f0-9]{64})\.cover$/;
const temporaryFile = /^[a-f0-9]{64}\.[a-f0-9-]{36}\.tmp$/;
const imageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const headerLimit = 256;

function hash(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function failure(): Error { return new Error("漫画封面读取失败，请稍后重试。"); }
function decodingFailure(original: VoiceComicCoverImage): Error {
  return ["image/gif", "image/webp"].includes(original.contentType) ? new VoiceComicCoverPassthroughError(original) : failure();
}
function limit(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("漫画封面缓存限制必须为正整数。");
  return value;
}
function completeImage(bytes: Uint8Array, type: string): boolean {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === "image/jpeg") return data.length >= 4 && data[0] === 0xff && data[1] === 0xd8
    && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9;
  if (type === "image/png") return data.length >= 20 && data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    && data.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"));
  if (type === "image/gif") return data.length >= 14 && ["GIF87a", "GIF89a"].includes(data.toString("ascii", 0, 6))
    && data.readUInt16LE(6) > 0 && data.readUInt16LE(8) > 0 && data[data.length - 1] === 0x3b;
  return type === "image/webp" && data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF"
    && data.toString("ascii", 8, 12) === "WEBP" && data.readUInt32LE(4) + 8 === data.length;
}

/** 只用于完整封面图片。资源和认证范围都摘要为文件名，凭据及 URL 不落盘。 */
export class VoiceComicCoverCache {
  private readonly root: string;
  private readonly maxImageBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxConcurrentDownloads: number;
  private readonly downloadIdleMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Pending>();
  private initialized?: Promise<void>;
  private mutations: Promise<unknown> = Promise.resolve();
  private activeDownloads = 0;
  private readonly downloadWaiters: DownloadWaiter[] = [];

  constructor(private readonly options: VoiceComicCoverCacheOptions) {
    if (!path.isAbsolute(options.rootDir) || options.rootDir.includes("\0")) throw new Error("漫画封面缓存目录无效。");
    this.root = path.resolve(options.rootDir);
    this.maxImageBytes = limit(options.maxImageBytes ?? 12 * 1024 ** 2);
    this.maxTotalBytes = limit(options.maxTotalBytes ?? 256 * 1024 ** 2);
    this.maxConcurrentDownloads = limit(options.maxConcurrentDownloads ?? 4);
    this.downloadIdleMs = limit(options.downloadIdleMs ?? 30_000);
    this.downloadTimeoutMs = limit(options.downloadTimeoutMs ?? 120_000);
    this.ttlMs = limit(options.ttlMs ?? 24 * 60 * 60 * 1000);
    this.now = options.now ?? Date.now;
  }

  async getOrFetch(scopeKey: string, resourceKey: string, load: (signal: AbortSignal) => Promise<Response>, signal: AbortSignal): Promise<VoiceComicCoverImage> {
    signal.throwIfAborted();
    await (this.initialized ??= this.initialize());
    signal.throwIfAborted();
    const id = hash(JSON.stringify([scopeKey, resourceKey]));
    let pending = this.pending.get(id);
    if (!pending) {
      const controller = new AbortController();
      pending = { controller, readers: 0, settled: false, promise: Promise.resolve(null as never) };
      const current = pending;
      current.promise = this.readOrLoad(id, load, controller.signal).finally(() => {
        current.settled = true;
        if (this.pending.get(id) === current) this.pending.delete(id);
      });
      this.pending.set(id, current);
    }
    const current = pending;
    current.readers += 1;
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (error?: unknown, image?: VoiceComicCoverImage) => {
        if (done) return;
        done = true; signal.removeEventListener("abort", abort); current.readers -= 1;
        if (!current.readers && !current.settled) {
          current.controller.abort();
          if (this.pending.get(id) === current) this.pending.delete(id);
        }
        if (error) reject(error);
        else resolve({ bytes: Uint8Array.from(image!.bytes), contentType: image!.contentType });
      };
      const abort = () => finish(signal.reason ?? new DOMException("已取消", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      current.promise.then((image) => finish(undefined, image), (error) => finish(error));
    });
  }

  private async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await this.assertDirectory();
    for (const name of await readdir(this.root)) {
      const match = ownedFile.exec(name);
      if (!match && !temporaryFile.test(name)) continue;
      const file = await lstat(path.join(this.root, name));
      if (!match || !file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || file.size > this.maxImageBytes + headerLimit
        || this.expired(file.mtimeMs)) await rm(path.join(this.root, name), { force: true });
      else this.entries.set(match[1]!, { size: file.size, createdAt: file.mtimeMs });
    }
    await this.evict(0);
  }

  private async assertDirectory(): Promise<void> {
    const directory = await lstat(this.root);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw failure();
  }

  private expired(createdAt: number): boolean { return this.now() - createdAt >= this.ttlMs || createdAt > this.now() + 60_000; }
  private validStructure(image: VoiceComicCoverImage): boolean {
    return image.bytes.length > 0 && image.bytes.length <= this.maxImageBytes && imageTypes.has(image.contentType)
      && completeImage(image.bytes, image.contentType);
  }
  private decoded(image: VoiceComicCoverImage): boolean {
    try { return this.options.validateImage(image.bytes); }
    catch { return false; }
  }

  private async readOrLoad(id: string, load: (signal: AbortSignal) => Promise<Response>, signal: AbortSignal): Promise<VoiceComicCoverImage> {
    // 判坏后的删除与写入共用短 IO 锁，旧取消请求不能迟到删除新请求刚写好的图片。
    const cached = await this.lock(() => { signal.throwIfAborted(); return this.read(id); });
    signal.throwIfAborted();
    if (cached) return cached;
    const release = await this.acquireDownload(signal);
    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let totalTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new AbortController();
    const bodySignal = AbortSignal.any([signal, timeout.signal]);
    const abort = () => { void reader?.cancel().catch(() => {}); };
    const stopTimers = () => { clearTimeout(idleTimer); clearTimeout(totalTimer); };
    const resetIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => timeout.abort(failure()), this.downloadIdleMs); };
    bodySignal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      response = await load(signal);
      bodySignal.throwIfAborted();
      resetIdle(); totalTimer = setTimeout(() => timeout.abort(failure()), this.downloadTimeoutMs);
      const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      const declared = response.headers.get("content-length");
      if (response.status !== 200 || !imageTypes.has(contentType) || !response.body
        || (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > this.maxImageBytes))) throw failure();
      reader = response.body.getReader();
      const chunks: Uint8Array[] = []; let length = 0;
      while (true) {
        bodySignal.throwIfAborted();
        const next = await reader.read();
        bodySignal.throwIfAborted();
        if (next.done) break;
        length += next.value.byteLength;
        if (length > this.maxImageBytes) throw failure();
        if (next.value.byteLength) resetIdle();
        chunks.push(next.value);
      }
      stopTimers(); release();
      if (declared !== null && length !== Number(declared)) throw failure();
      const original: VoiceComicCoverImage = { bytes: Buffer.concat(chunks), contentType };
      if (!this.validStructure(original)) throw failure();
      signal.throwIfAborted();
      if (!this.decoded(original)) throw decodingFailure(original);
      let image = original;
      if (this.options.transformImage) {
        const transformed = this.options.transformImage(image.bytes, image.contentType);
        signal.throwIfAborted();
        if (!transformed) throw decodingFailure(original);
        if (!this.validStructure(transformed)) throw failure();
        if (!this.decoded(transformed)) throw decodingFailure(original);
        image = transformed;
      }
      signal.throwIfAborted();
      await this.lock(() => this.write(id, image, signal));
      signal.throwIfAborted();
      return image;
    } finally {
      stopTimers(); release(); bodySignal.removeEventListener("abort", abort);
      if (reader) void reader.cancel().catch(() => {});
      else void response?.body?.cancel().catch(() => {});
    }
  }

  private async read(id: string): Promise<VoiceComicCoverImage | null> {
    await this.assertDirectory();
    const filename = path.join(this.root, `${id}.cover`);
    let handle;
    try {
      handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size > this.maxImageBytes + headerLimit || this.expired(before.mtimeMs)) throw failure();
      const buffer = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < buffer.length) {
        const chunk = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!chunk.bytesRead) throw failure();
        offset += chunk.bytesRead;
      }
      const after = await handle.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw failure();
      const newline = buffer.indexOf(10);
      if (newline < 0 || newline >= headerLimit) throw failure();
      const header = JSON.parse(buffer.toString("utf8", 0, newline)) as { type?: unknown; hash?: unknown };
      const image = { bytes: buffer.subarray(newline + 1), contentType: typeof header.type === "string" ? header.type : "" };
      if (hash(image.bytes) !== header.hash || !this.validStructure(image) || !this.decoded(image)) throw failure();
      return image;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") await rm(filename, { force: true });
      this.entries.delete(id); return null;
    } finally { await handle?.close(); }
  }

  private async write(id: string, image: VoiceComicCoverImage, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted(); await this.assertDirectory();
    const header = Buffer.from(`${JSON.stringify({ type: image.contentType, hash: hash(image.bytes) })}\n`);
    const bytes = Buffer.concat([header, image.bytes]);
    if (bytes.length > this.maxTotalBytes) return;
    await this.evict(bytes.length);
    signal.throwIfAborted();
    const temporary = path.join(this.root, `${id}.${randomUUID()}.tmp`);
    const filename = path.join(this.root, `${id}.cover`);
    let renamed = false;
    try {
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(bytes); } finally { await handle.close(); }
      signal.throwIfAborted();
      await rename(temporary, filename); renamed = true;
      signal.throwIfAborted();
      this.entries.set(id, { size: bytes.length, createdAt: this.now() });
    } catch (error) {
      if (renamed) await rm(filename, { force: true });
      throw error;
    } finally { await rm(temporary, { force: true }); }
  }

  private async evict(incoming: number): Promise<void> {
    let total = [...this.entries.values()].reduce((sum, entry) => sum + entry.size, 0);
    for (const [id, entry] of [...this.entries].sort((a, b) => a[1].createdAt - b[1].createdAt)) {
      if (total + incoming <= this.maxTotalBytes && !this.expired(entry.createdAt)) continue;
      await rm(path.join(this.root, `${id}.cover`), { force: true });
      this.entries.delete(id); total -= entry.size;
    }
  }

  private lock<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(operation, operation);
    this.mutations = result.catch(() => {}); return result;
  }

  private async acquireDownload(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.activeDownloads < this.maxConcurrentDownloads) {
      this.activeDownloads += 1; return this.downloadRelease();
    }
    return new Promise((resolve, reject) => {
      const waiter: DownloadWaiter = { signal, resolve, reject, abort: () => {
        const index = this.downloadWaiters.indexOf(waiter);
        if (index >= 0) this.downloadWaiters.splice(index, 1);
        signal.removeEventListener("abort", waiter.abort);
        reject(signal.reason ?? failure());
      } };
      this.downloadWaiters.push(waiter); signal.addEventListener("abort", waiter.abort, { once: true });
      if (signal.aborted) waiter.abort();
    });
  }

  private downloadRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true; this.activeDownloads -= 1;
      let waiter: DownloadWaiter | undefined;
      while ((waiter = this.downloadWaiters.shift())) {
        waiter.signal.removeEventListener("abort", waiter.abort);
        if (waiter.signal.aborted) { waiter.reject(waiter.signal.reason ?? failure()); continue; }
        this.activeDownloads += 1; waiter.resolve(this.downloadRelease()); break;
      }
    };
  }
}
