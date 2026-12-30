// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceComicCoverCache, VoiceComicCoverPassthroughError, type VoiceComicCoverCacheOptions } from "../../../../src/main/library/voiceComicCoverCache";

const diskHooks = vi.hoisted(() => ({ beforeRemove: undefined as undefined | ((filename: string) => Promise<void>) }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rm: async (...args: Parameters<typeof actual.rm>) => {
    await diskHooks.beforeRemove?.(String(args[0])); return actual.rm(...args);
  } };
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfH0AAAAASUVORK5CYII=", "base64");
const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
const webp = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
const signal = () => new AbortController().signal;
const response = () => new Response(png, { headers: { "content-type": "image/png", "content-length": String(png.length) } });
let folder: string;
beforeEach(async () => { folder = await fs.mkdtemp(path.join(os.tmpdir(), "comic-cover-cache-")); });
afterEach(async () => { diskHooks.beforeRemove = undefined; await fs.rm(folder, { recursive: true, force: true }); });
function cache(options: Partial<VoiceComicCoverCacheOptions> = {}) {
  return new VoiceComicCoverCache({ rootDir: path.join(folder, "covers"), validateImage: () => true, ...options });
}
async function files(): Promise<string[]> { return fs.readdir(path.join(folder, "covers")); }
async function cacheFiles(): Promise<string[]> { return (await files()).filter((name) => name.endsWith(".cover")); }

describe("VoiceComicCoverCache", () => {
  it("persists one validated complete image and reopens without a network request or plaintext resource names", async () => {
    const load = vi.fn(async () => response());
    const validate = vi.fn(() => true);
    const first = await cache({ validateImage: validate }).getOrFetch("private-credential-scope", "RJ01234567", load, signal());
    expect(Buffer.from(first.bytes)).toEqual(png); expect(first.contentType).toBe("image/png");
    const names = await files(); expect(names).toHaveLength(1); expect(names[0]).toMatch(/^[a-f0-9]{64}\.cover$/);
    const disk = await fs.readFile(path.join(folder, "covers", names[0]!));
    expect(disk.includes(Buffer.from("private-credential-scope"))).toBe(false);
    expect(disk.includes(Buffer.from("RJ01234567"))).toBe(false);
    const reopened = await cache({ validateImage: validate }).getOrFetch("private-credential-scope", "RJ01234567", load, signal());
    expect(Buffer.from(reopened.bytes)).toEqual(png); expect(load).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it("keeps identical resource IDs independent across authenticated source scopes", async () => {
    const load = vi.fn(async () => response()); const instance = cache();
    await instance.getOrFetch("source-A-token-A", "cover", load, signal());
    await instance.getOrFetch("source-A-token-B", "cover", load, signal());
    await instance.getOrFetch("source-B-token-A", "cover", load, signal());
    expect(load).toHaveBeenCalledTimes(3); expect(await cacheFiles()).toHaveLength(3);
  });

  it.each([
    ["partial response", () => new Response(png, { status: 206, headers: { "content-type": "image/png" } })],
    ["error response", () => new Response("not-an-image", { status: 500, headers: { "content-type": "image/png" } })],
    ["other media type", () => new Response(png, { headers: { "content-type": "video/mp4" } })],
    ["forged image type", () => new Response(png, { headers: { "content-type": "image/jpeg" } })],
    ["incorrect length", () => new Response(png, { headers: { "content-type": "image/png", "content-length": String(png.length + 1) } })],
    ["invalid length", () => new Response(png, { headers: { "content-type": "image/png", "content-length": "invalid" } })],
    ["truncated image", () => new Response(png.subarray(0, -8), { headers: { "content-type": "image/png" } })],
  ])("does not persist %s", async (_label, makeResponse) => {
    const result = cache().getOrFetch("scope", "cover", async () => makeResponse(), signal());
    await expect(result).rejects.toThrow(); await expect(result).rejects.not.toBeInstanceOf(VoiceComicCoverPassthroughError);
    expect(await files()).toEqual([]);
  });

  it("requires image decoding validation and validates the transformed image before persisting", async () => {
    await expect(cache({ validateImage: () => false }).getOrFetch("scope", "invalid", async () => response(), signal())).rejects.toThrow();
    const transform = vi.fn(() => ({ bytes: jpeg, contentType: "image/jpeg" }));
    const first = await cache({ transformImage: transform }).getOrFetch("scope", "valid", async () => response(), signal());
    expect(Buffer.from(first.bytes)).toEqual(jpeg); expect(first.contentType).toBe("image/jpeg");
    const load = vi.fn(async () => response());
    const reopened = await cache({ transformImage: transform }).getOrFetch("scope", "valid", load, signal());
    expect(Buffer.from(reopened.bytes)).toEqual(jpeg); expect(load).not.toHaveBeenCalled(); expect(transform).toHaveBeenCalledTimes(1);
    await expect(cache({ transformImage: () => ({ bytes: png.subarray(0, 4), contentType: "image/png" }) })
      .getOrFetch("scope", "bad-transform", async () => response(), signal())).rejects.toThrow();
    expect(await cacheFiles()).toHaveLength(1);
  });

  it.each(["GIF87a", "GIF89a"])("converts a complete %s cover to JPEG and reopens it without downloading", async (version) => {
    const bytes = Buffer.from(gif); bytes.write(version, 0, "ascii");
    const load = vi.fn(async () => new Response(bytes, { headers: { "content-type": "image/gif", "content-length": String(bytes.length) } }));
    const validate = vi.fn(() => true);
    const transform = vi.fn(() => ({ bytes: jpeg, contentType: "image/jpeg" }));
    const first = await cache({ validateImage: validate, transformImage: transform }).getOrFetch("scope", "gif-cover", load, signal());
    expect(first.contentType).toBe("image/jpeg"); expect(Buffer.from(first.bytes)).toEqual(jpeg);
    expect(transform).toHaveBeenCalledWith(expect.any(Uint8Array), "image/gif");
    const reopened = await cache({ validateImage: validate, transformImage: transform }).getOrFetch("scope", "gif-cover", load, signal());
    expect(Buffer.from(reopened.bytes)).toEqual(jpeg); expect(load).toHaveBeenCalledTimes(1); expect(transform).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledTimes(3);
  });

  it("rejects truncated GIF data and GIFs that fail decoding without caching", async () => {
    for (const bytes of [gif.subarray(0, -1), gif.subarray(0, 10)]) {
      await expect(cache().getOrFetch("scope", "truncated-gif", async () => new Response(bytes,
        { headers: { "content-type": "image/gif" } }), signal())).rejects.toThrow();
    }
    await expect(cache({ validateImage: () => false }).getOrFetch("scope", "bad-gif", async () => new Response(gif,
      { headers: { "content-type": "image/gif" } }), signal())).rejects.toThrow();
    expect(await files()).toEqual([]);
  });

  it.each([["image/gif", gif], ["image/webp", webp]])("returns a complete %s original for browser decoding when native decoding is unavailable, without caching", async (contentType, bytes) => {
    const load = vi.fn(async () => new Response(bytes, { headers: { "content-type": contentType, "content-length": String(bytes.length) } }));
    const instance = cache({ validateImage: () => false });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = instance.getOrFetch("scope", "native-empty", load, signal());
      await expect(result).rejects.toBeInstanceOf(VoiceComicCoverPassthroughError);
      try { await result; } catch (error) {
        expect((error as VoiceComicCoverPassthroughError).image.contentType).toBe(contentType);
        expect(Buffer.from((error as VoiceComicCoverPassthroughError).image.bytes)).toEqual(bytes);
      }
      expect(await files()).toEqual([]);
    }
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("passes only an unsupported GIF original when native validation throws or conversion is unavailable", async () => {
    for (const options of [{ validateImage: () => { throw new Error("native failure"); } }, { transformImage: () => null }]) {
      const result = cache(options).getOrFetch("scope", "native-failure", async () => new Response(gif,
        { headers: { "content-type": "image/gif" } }), signal());
      await expect(result).rejects.toBeInstanceOf(VoiceComicCoverPassthroughError);
      try { await result; } catch (error) { expect(Buffer.from((error as VoiceComicCoverPassthroughError).image.bytes)).toEqual(gif); }
      expect(await files()).toEqual([]);
    }
    const invalidTransform = cache({ transformImage: () => ({ bytes: jpeg.subarray(0, -1), contentType: "image/jpeg" }) })
      .getOrFetch("scope", "bad-transform", async () => response(), signal());
    await expect(invalidTransform).rejects.not.toBeInstanceOf(VoiceComicCoverPassthroughError);
  });

  it.each([["image/jpeg", jpeg], ["image/png", png]])("does not pass through a %s cover rejected by native validation or conversion", async (contentType, bytes) => {
    for (const options of [
      { validateImage: () => false },
      { validateImage: () => { throw new Error("native failure"); } },
      { transformImage: () => null },
      { validateImage: (input: Uint8Array) => Buffer.from(input).equals(bytes), transformImage: () => ({ bytes: webp, contentType: "image/webp" }) },
    ]) {
      const result = cache(options).getOrFetch("scope", "native-rejected", async () => new Response(bytes,
        { headers: { "content-type": contentType } }), signal());
      await expect(result).rejects.toThrow(); await expect(result).rejects.not.toBeInstanceOf(VoiceComicCoverPassthroughError);
      expect(await files()).toEqual([]);
    }
  });

  it.each([["image/png", png, false], ["image/gif", gif, true]])("deletes a %s entry that native decoding can no longer validate, then reloads before applying fallback rules", async (contentType, bytes, allowsFallback) => {
    const load = vi.fn(async () => new Response(bytes, { headers: { "content-type": contentType } }));
    await cache().getOrFetch("scope", "cover", load, signal()); expect(await cacheFiles()).toHaveLength(1);
    const result = cache({ validateImage: () => false }).getOrFetch("scope", "cover", load, signal());
    await expect(result).rejects.toThrow();
    if (allowsFallback) await expect(result).rejects.toBeInstanceOf(VoiceComicCoverPassthroughError);
    else await expect(result).rejects.not.toBeInstanceOf(VoiceComicCoverPassthroughError);
    expect(load).toHaveBeenCalledTimes(2); expect(await files()).toEqual([]);
  });

  it("deduplicates concurrent downloads while one reader's cancellation leaves the other download active", async () => {
    let output!: ReadableStreamDefaultController<Uint8Array>; let upstreamSignal!: AbortSignal;
    const load = vi.fn(async (abortSignal: AbortSignal) => {
      upstreamSignal = abortSignal;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { output = controller; } }), { headers: { "content-type": "image/png" } });
    });
    const instance = cache(); const cancelled = new AbortController();
    const first = instance.getOrFetch("scope", "cover", load, cancelled.signal);
    const firstResult = expect(first).rejects.toThrow();
    const second = instance.getOrFetch("scope", "cover", load, signal());
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    cancelled.abort(); await firstResult; expect(upstreamSignal.aborted).toBe(false);
    output.enqueue(png); output.close();
    expect(Buffer.from((await second).bytes)).toEqual(png); expect(await cacheFiles()).toHaveLength(1);
  });

  it("cancels the upstream and leaves no disk entry when every reader cancels, then permits retry", async () => {
    let upstreamSignal!: AbortSignal;
    const cancelBody = vi.fn();
    const load = vi.fn(async (abortSignal: AbortSignal) => {
      upstreamSignal = abortSignal;
      return new Response(new ReadableStream<Uint8Array>({ cancel: cancelBody }), { headers: { "content-type": "image/png" } });
    });
    const instance = cache(); const a = new AbortController(); const b = new AbortController();
    const first = expect(instance.getOrFetch("scope", "cover", load, a.signal)).rejects.toThrow();
    const second = expect(instance.getOrFetch("scope", "cover", load, b.signal)).rejects.toThrow();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    a.abort(); b.abort(); await Promise.all([first, second]);
    expect(upstreamSignal.aborted).toBe(true);
    await vi.waitFor(() => expect(cancelBody).toHaveBeenCalled()); expect(await files()).toEqual([]);
    expect(Buffer.from((await instance.getOrFetch("scope", "cover", async () => response(), signal())).bytes)).toEqual(png);
  });

  it("does not cache a stream failure or an oversized body", async () => {
    const instance = cache({ maxImageBytes: png.length });
    const broken = instance.getOrFetch("scope", "broken", async () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(png.subarray(0, 8)); controller.error(new Error("disconnected"));
    } }), { headers: { "content-type": "image/png" } }), signal());
    await expect(broken).rejects.toThrow(); await expect(broken).rejects.not.toBeInstanceOf(VoiceComicCoverPassthroughError);
    const large = instance.getOrFetch("scope", "large", async () => new Response(Buffer.concat([png, png]),
      { headers: { "content-type": "image/png" } }), signal());
    await expect(large).rejects.toThrow(); await expect(large).rejects.not.toBeInstanceOf(VoiceComicCoverPassthroughError);
    expect(await files()).toEqual([]);
  });

  it.each(["invalid MIME", "oversized body"])("settles %s failures even when cancellation hangs, releases all four slots, and retries the repaired URLs", async (kind) => {
    const instance = cache({ maxImageBytes: png.length });
    let active = 0; let peak = 0;
    const waiting: Array<() => void> = [];
    const cancel = vi.fn(() => { active -= 1; return new Promise<void>(() => {}); });
    const brokenLoad = vi.fn(() => new Promise<Response>((resolve) => {
      active += 1; peak = Math.max(peak, active);
      waiting.push(() => resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(kind === "oversized body" ? Buffer.concat([png, png]) : png); },
        cancel,
      }), { headers: { "content-type": kind === "invalid MIME" ? "text/plain" : "image/png" } })));
      if (waiting.length === 4) for (const respond of waiting.splice(0)) respond();
    }));
    const failures = Promise.all(Array.from({ length: 8 }, (_, index) =>
      instance.getOrFetch("scope", `broken-${index}`, brokenLoad, signal()).then(() => null, (error: unknown) => error)));
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const errors = await Promise.race([failures, new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("封面失败清理未及时结束")), 500);
      })]);
      expect(errors.every((error) => error instanceof Error && !(error instanceof VoiceComicCoverPassthroughError))).toBe(true);
    } finally { clearTimeout(deadline); }
    expect(brokenLoad).toHaveBeenCalledTimes(8); expect(cancel).toHaveBeenCalledTimes(8);
    expect(peak).toBe(4); expect(active).toBe(0); expect(await files()).toEqual([]);
    const repairedLoad = vi.fn(async () => response());
    const repaired = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      instance.getOrFetch("scope", `broken-${index}`, repairedLoad, signal())));
    expect(repaired.every((image) => Buffer.from(image.bytes).equals(png))).toBe(true);
    expect(repairedLoad).toHaveBeenCalledTimes(8); expect(await cacheFiles()).toHaveLength(8);
    expect((await files()).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("discards a corrupted cache entry instead of showing it and redownloads safely", async () => {
    const load = vi.fn(async () => response());
    await cache().getOrFetch("scope", "cover", load, signal());
    const filename = path.join(folder, "covers", (await cacheFiles())[0]!);
    const stored = await fs.readFile(filename); stored[stored.length - 15] ^= 1; await fs.writeFile(filename, stored);
    expect(Buffer.from((await cache().getOrFetch("scope", "cover", load, signal())).bytes)).toEqual(png);
    expect(load).toHaveBeenCalledTimes(2); expect(await cacheFiles()).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")("never follows a symbolic-link cache file or cache directory", async () => {
    await cache().getOrFetch("scope", "cover", async () => response(), signal());
    const filename = path.join(folder, "covers", (await cacheFiles())[0]!);
    const unrelated = path.join(folder, "unrelated"); await fs.writeFile(unrelated, "untouched");
    await fs.unlink(filename); await fs.symlink(unrelated, filename);
    const load = vi.fn(async () => response()); await cache().getOrFetch("scope", "cover", load, signal());
    expect(await fs.readFile(unrelated, "utf8")).toBe("untouched"); expect((await fs.lstat(filename)).isSymbolicLink()).toBe(false);
    const linked = path.join(folder, "linked"); await fs.symlink(path.join(folder, "covers"), linked);
    await expect(cache({ rootDir: linked }).getOrFetch("scope", "cover", load, signal())).rejects.toThrow();
  });

  it("rejects a hard-linked entry without modifying its other link", async () => {
    await cache().getOrFetch("scope", "cover", async () => response(), signal());
    const filename = path.join(folder, "covers", (await cacheFiles())[0]!);
    const otherLink = path.join(folder, "other-link"); await fs.link(filename, otherLink);
    const before = await fs.readFile(otherLink); const load = vi.fn(async () => response());
    await cache().getOrFetch("scope", "cover", load, signal());
    expect(load).toHaveBeenCalledTimes(1); expect(await fs.readFile(otherLink)).toEqual(before);
    expect((await fs.stat(filename)).nlink).toBe(1);
  });

  it("expires at the original write time even when repeatedly read, without requesting stale images in a new scope", async () => {
    let now = Date.now(); const load = vi.fn(async () => response()); const instance = cache({ now: () => now, ttlMs: 1000 });
    await instance.getOrFetch("scope", "cover", load, signal());
    const filename = path.join(folder, "covers", (await cacheFiles())[0]!); const before = await fs.stat(filename);
    now += 500; await instance.getOrFetch("scope", "cover", load, signal());
    expect((await fs.stat(filename)).mtimeMs).toBe(before.mtimeMs); expect(load).toHaveBeenCalledTimes(1);
    now += 600; await instance.getOrFetch("scope", "cover", load, signal()); expect(load).toHaveBeenCalledTimes(2);
    await instance.getOrFetch("new-scope", "cover", load, signal()); expect(load).toHaveBeenCalledTimes(3);
  });

  it("bounds disk usage and evicts the oldest complete entries, retaining unrelated files", async () => {
    const instance = cache({ maxTotalBytes: 400 }); const load = vi.fn(async () => response());
    await instance.getOrFetch("scope", "one", load, signal());
    await fs.writeFile(path.join(folder, "covers", "unrelated.txt"), "preserved");
    await instance.getOrFetch("scope", "two", load, signal());
    await instance.getOrFetch("scope", "three", load, signal());
    const diskFiles = await cacheFiles();
    const sizes = await Promise.all(diskFiles.map((name) => fs.stat(path.join(folder, "covers", name))));
    expect(sizes.reduce((total, file) => total + file.size, 0)).toBeLessThanOrEqual(400);
    await instance.getOrFetch("scope", "one", load, signal()); expect(load).toHaveBeenCalledTimes(4);
    expect(await fs.readFile(path.join(folder, "covers", "unrelated.txt"), "utf8")).toBe("preserved");
  });

  it("removes only owned interrupted temporary files after restart", async () => {
    await fs.mkdir(path.join(folder, "covers"));
    await fs.writeFile(path.join(folder, "covers", `${"a".repeat(64)}.00000000-0000-0000-0000-000000000000.tmp`), "partial");
    await fs.writeFile(path.join(folder, "covers", "unrelated.tmp"), "preserved");
    await cache().getOrFetch("scope", "cover", async () => response(), signal());
    expect((await files()).filter((name) => name.endsWith(".tmp"))).toEqual(["unrelated.tmp"]);
  });

  it("does not let a cancelled stale read remove the replacement request's complete cache entry", async () => {
    await cache().getOrFetch("scope", "cover", async () => response(), signal());
    const filename = path.join(folder, "covers", (await cacheFiles())[0]!);
    const corrupted = await fs.readFile(filename); corrupted[corrupted.length - 15] ^= 1; await fs.writeFile(filename, corrupted);
    let releaseRemoval!: () => void; let sawRemoval!: () => void;
    const removalStarted = new Promise<void>((resolve) => { sawRemoval = resolve; });
    const removalGate = new Promise<void>((resolve) => { releaseRemoval = resolve; });
    let paused = false; let removalFinished = false;
    diskHooks.beforeRemove = async (target) => {
      if (target === filename && !paused) { paused = true; sawRemoval(); await removalGate; removalFinished = true; }
    };
    const instance = cache(); const cancelled = new AbortController(); const load = vi.fn(async () => {
      expect(removalFinished).toBe(true); return response();
    });
    const first = expect(instance.getOrFetch("scope", "cover", load, cancelled.signal)).rejects.toThrow();
    await removalStarted; cancelled.abort(); await first;
    const replacement = instance.getOrFetch("scope", "cover", load, signal());
    try { await new Promise((resolve) => setTimeout(resolve, 15)); expect(load).not.toHaveBeenCalled(); }
    finally { releaseRemoval(); }
    expect(Buffer.from((await replacement).bytes)).toEqual(png); expect(load).toHaveBeenCalledTimes(1);
    await cache().getOrFetch("scope", "cover", load, signal()); expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps a new subscription alive when an older cancelled download finally settles", async () => {
    let finishOld!: (value: Response) => void; let output!: ReadableStreamDefaultController<Uint8Array>;
    const oldLoad = vi.fn(() => new Promise<Response>((resolve) => { finishOld = resolve; }));
    const newLoad = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { output = controller; } }),
      { headers: { "content-type": "image/png" } }));
    const instance = cache(); const cancelled = new AbortController();
    const first = expect(instance.getOrFetch("scope", "cover", oldLoad, cancelled.signal)).rejects.toThrow();
    await vi.waitFor(() => expect(oldLoad).toHaveBeenCalledTimes(1)); cancelled.abort(); await first;
    const replacement = instance.getOrFetch("scope", "cover", newLoad, signal());
    await vi.waitFor(() => expect(newLoad).toHaveBeenCalledTimes(1)); finishOld(response());
    const joined = instance.getOrFetch("scope", "cover", newLoad, signal());
    output.enqueue(png); output.close();
    for (const result of await Promise.all([replacement, joined])) expect(Buffer.from(result.bytes)).toEqual(png);
    expect(newLoad).toHaveBeenCalledTimes(1);
  });

  it("limits downloads to four, reads cached images without a slot, and removes a cancelled queued request", async () => {
    const instance = cache(); await instance.getOrFetch("scope", "cached", async () => response(), signal());
    const outputs = new Map<number, ReadableStreamDefaultController<Uint8Array>>();
    const loads: number[] = []; const cancelled = new AbortController();
    const requests = Array.from({ length: 6 }, (_, index) => instance.getOrFetch("scope", `cover-${index}`, async () => {
      loads.push(index);
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { outputs.set(index, controller); } }),
        { headers: { "content-type": "image/png" } });
    }, index === 4 ? cancelled.signal : signal()));
    const cancelledRequest = expect(requests[4]).rejects.toThrow();
    await vi.waitFor(() => expect(loads).toEqual([0, 1, 2, 3]));
    const noFetch = vi.fn(async () => response());
    expect(Buffer.from((await instance.getOrFetch("scope", "cached", noFetch, signal())).bytes)).toEqual(png);
    expect(noFetch).not.toHaveBeenCalled(); cancelled.abort(); await cancelledRequest;
    outputs.get(0)!.enqueue(png); outputs.get(0)!.close();
    await vi.waitFor(() => expect(loads).toEqual([0, 1, 2, 3, 5]));
    for (const index of [1, 2, 3, 5]) { outputs.get(index)!.enqueue(png); outputs.get(index)!.close(); }
    await Promise.all(requests.filter((_, index) => index !== 4));
    expect(await cacheFiles()).toHaveLength(6);
  });

  it("cancels a stalled body after its idle deadline and leaves no cache entry", async () => {
    // 底层 cancel 未完成也不能阻塞超时结果。
    const cancelled = vi.fn(() => new Promise<void>(() => {}));
    const result = cache({ downloadIdleMs: 25, downloadTimeoutMs: 200 }).getOrFetch("scope", "stalled", async () =>
      new Response(new ReadableStream({ cancel: cancelled }), { headers: { "content-type": "image/png" } }), signal());
    await expect(result).rejects.toThrow(); expect(cancelled).toHaveBeenCalledTimes(1); expect(await files()).toEqual([]);
  });

  it("starts body deadlines only after a queued request receives its download slot and response headers", async () => {
    let sendHeaders!: (response: Response) => void;
    const instance = cache({ maxConcurrentDownloads: 1, downloadIdleMs: 20, downloadTimeoutMs: 30 });
    const firstLoad = vi.fn(() => new Promise<Response>((resolve) => { sendHeaders = resolve; }));
    const first = instance.getOrFetch("scope", "first", firstLoad, signal());
    await vi.waitFor(() => expect(firstLoad).toHaveBeenCalledTimes(1));
    const secondLoad = vi.fn(async () => response());
    const second = instance.getOrFetch("scope", "second", secondLoad, signal());
    await new Promise((resolve) => setTimeout(resolve, 45)); expect(secondLoad).not.toHaveBeenCalled();
    sendHeaders(response());
    for (const image of await Promise.all([first, second])) expect(Buffer.from(image.bytes)).toEqual(png);
    expect(secondLoad).toHaveBeenCalledTimes(1); expect(await cacheFiles()).toHaveLength(2);
  });

  it("allows a progressing body to take longer than one idle interval", async () => {
    const result = cache({ downloadIdleMs: 60, downloadTimeoutMs: 500 }).getOrFetch("scope", "slow", async () =>
      new Response(new ReadableStream<Uint8Array>({ start(controller) {
        let offset = 0;
        const timer = setInterval(() => {
          controller.enqueue(png.subarray(offset, offset + 17)); offset += 17;
          if (offset >= png.length) { clearInterval(timer); controller.close(); }
        }, 20);
      } }), { headers: { "content-type": "image/png" } }), signal());
    expect(Buffer.from((await result).bytes)).toEqual(png); expect(await cacheFiles()).toHaveLength(1);
  });

  it("enforces a total body deadline despite continuing progress", async () => {
    let timer: ReturnType<typeof setInterval>; const cancelled = vi.fn(() => { clearInterval(timer); });
    const result = cache({ downloadIdleMs: 100, downloadTimeoutMs: 45 }).getOrFetch("scope", "too-slow", async () =>
      new Response(new ReadableStream<Uint8Array>({ start(controller) {
        timer = setInterval(() => controller.enqueue(png.subarray(0, 1)), 10);
      }, cancel: cancelled }), { headers: { "content-type": "image/png" } }), signal());
    await expect(result).rejects.toThrow(); expect(cancelled).toHaveBeenCalledTimes(1); expect(await files()).toEqual([]);
  });
});
