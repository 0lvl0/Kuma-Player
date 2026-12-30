// @vitest-environment node
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaCache, type MediaCacheSource } from "../../../../src/main/cache/MediaCache";

const source: MediaCacheSource = { key: "opaque-media-id", url: "https://nas.test/api/media/secret-path?token=secret-token" };
const mediaRequest = (range?: string, signal?: AbortSignal, method = "GET") =>
  new Request("media-cache://stream/opaque", { method, headers: range ? { Range: range } : {}, signal });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function rangeResponse(data: string, init?: RequestInit, etag = '"media-v1"') {
  const range = new Headers(init?.headers).get("range");
  if (!range) return new Response(init?.method === "HEAD" ? null : data, {
    headers: { "Content-Length": String(data.length), "Content-Type": "audio/mpeg", ETag: etag },
  });
  const match = /^bytes=(\d+)-(\d+)$/.exec(range)!;
  const start = Number(match[1]);
  const end = Math.min(Number(match[2]), data.length - 1);
  if (start >= data.length) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${data.length}` } });
  return new Response(data.slice(start, end + 1), {
    status: 206,
    headers: {
      "Content-Range": `bytes ${start}-${end}/${data.length}`,
      "Content-Length": String(end - start + 1),
      "Content-Type": "audio/mpeg",
      ETag: etag,
    },
  });
}

describe("MediaCache", () => {
  let directory: string;
  const caches: MediaCache[] = [];
  const createCache = (fetchImpl: typeof fetch, maxBytes = 64, blockSize = 4) => {
    const cache = new MediaCache({ directory, fetchImpl, maxBytes, blockSize });
    caches.push(cache);
    return cache;
  };
  const storedMediaBytes = async () => {
    const names = (await readdir(directory)).filter((name) => /\.\d+\.(bin|tmp)$/.test(name));
    const sizes = await Promise.all(names.map(async (name) => (await stat(join(directory, name))).size));
    return sizes.reduce((sum, size) => sum + size, 0);
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "kuma-media-cache-test-"));
  });
  afterEach(async () => {
    for (const cache of caches.splice(0)) await cache.close();
    await rm(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("streams the full file and replays arbitrary, open, and suffix ranges without network traffic", async () => {
    const remote = vi.fn<typeof fetch>(async (_url, init) => rangeResponse("abcdefghijkl", init));
    const cache = createCache(remote);
    await cache.initialize();
    const first = await cache.respond(source, mediaRequest());
    expect(first.status).toBe(200);
    expect(first.headers.get("content-length")).toBe("12");
    expect(await first.text()).toBe("abcdefghijkl");
    expect(remote).toHaveBeenCalledTimes(3);

    for (const [range, expected, contentRange] of [
      ["bytes=2-8", "cdefghi", "bytes 2-8/12"],
      ["bytes=9-", "jkl", "bytes 9-11/12"],
      ["bytes=-5", "hijkl", "bytes 7-11/12"],
    ]) {
      const replay = await cache.respond(source, mediaRequest(range));
      expect(replay.status).toBe(206);
      expect(replay.headers.get("content-range")).toBe(contentRange);
      expect(await replay.text()).toBe(expected);
    }
    const head = await cache.respond(source, mediaRequest(undefined, undefined, "HEAD"));
    expect(head.headers.get("content-length")).toBe("12");
    expect(await head.text()).toBe("");
    expect(remote).toHaveBeenCalledTimes(3);
    expect(await cache.stats()).toEqual({ usedBytes: 12, maxBytes: 64, entryCount: 1 });
  });

  it("can start with a suffix seek and reuse just the downloaded tail on the next request", async () => {
    const remote = vi.fn<typeof fetch>(async (_url, init) => rangeResponse("abcdefghij", init));
    const cache = createCache(remote);
    expect(await (await cache.respond(source, mediaRequest("bytes=-2"))).text()).toBe("ij");
    expect(remote).toHaveBeenCalledTimes(2);
    expect(await cache.stats()).toMatchObject({ usedBytes: 6 });
    expect(await (await cache.respond(source, mediaRequest("bytes=8-"))).text()).toBe("ij");
    expect(remote).toHaveBeenCalledTimes(2);
  });

  it("reports only complete audio after a partial seek, restart, eviction, and clearing", async () => {
    const remote = vi.fn<typeof fetch>(async (_url, init) => rangeResponse("abcdefghij", init));
    const onCompletenessChange = vi.fn();
    const cache = new MediaCache({ directory, fetchImpl: remote, maxBytes: 64, blockSize: 4, onCompletenessChange });
    await (await cache.respond(source, mediaRequest("bytes=-2"))).text();
    expect(await cache.completeIndices([source.key, "unknown", null])).toEqual([]);
    expect(onCompletenessChange).not.toHaveBeenCalled();

    await (await cache.respond(source, mediaRequest())).text();
    expect(await cache.completeIndices([source.key, "unknown", null])).toEqual([0]);
    expect(onCompletenessChange).toHaveBeenCalledTimes(1);
    await cache.close();

    const reopened = new MediaCache({ directory, fetchImpl: remote, maxBytes: 64, blockSize: 4, onCompletenessChange });
    caches.push(reopened);
    expect(await reopened.completeIndices([source.key])).toEqual([0]);
    await reopened.setMaxBytes(8);
    expect(await reopened.completeIndices([source.key])).toEqual([]);
    expect(onCompletenessChange).toHaveBeenCalledTimes(2);

    await reopened.setMaxBytes(64);
    await (await reopened.respond(source, mediaRequest())).text();
    await reopened.clear();
    expect(await reopened.completeIndices([source.key])).toEqual([]);
    expect(onCompletenessChange).toHaveBeenCalledTimes(4);
  });

  it("delivers the first block while later bytes are still downloading", async () => {
    const secondStarted = deferred<void>();
    const gate = deferred<void>();
    const remote = vi.fn<typeof fetch>(async (_url, init) => {
      if (new Headers(init?.headers).get("range") === "bytes=4-7") {
        secondStarted.resolve();
        await gate.promise;
      }
      return rangeResponse("abcdefgh", init);
    });
    const cache = createCache(remote);
    const response = await cache.respond(source, mediaRequest());
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("abcd");
    expect(remote).toHaveBeenCalledTimes(1);
    const secondRead = reader.read();
    await secondStarted.promise;
    expect(await cache.stats()).toMatchObject({ usedBytes: 4 });
    gate.resolve();
    expect(new TextDecoder().decode((await secondRead).value)).toBe("efgh");
    expect((await reader.read()).done).toBe(true);
  });

  it("restores verified blocks after restart and stores no URL, token, or raw key", async () => {
    const remote = vi.fn<typeof fetch>(async (_url, init) => rangeResponse("abcdefgh", init));
    const cache = createCache(remote);
    await (await cache.respond(source, mediaRequest())).text();
    await cache.close();
    const files = await readdir(directory);
    for (const name of files.filter((name) => name.endsWith(".json"))) {
      const index = await readFile(join(directory, name), "utf8");
      expect(index).not.toMatch(/secret|https|opaque-media-id|nas\.test/);
    }

    const offline = vi.fn<typeof fetch>().mockRejectedValue(new Error("Must use disk"));
    const reopened = createCache(offline);
    await reopened.initialize();
    expect(await (await reopened.respond(source, mediaRequest("bytes=1-6"))).text()).toBe("bcdefg");
    expect(offline).not.toHaveBeenCalled();
  });

  it("evicts the least recently read block and obeys capacity reductions", async () => {
    let time = 1;
    vi.spyOn(Date, "now").mockImplementation(() => time++);
    const remote = vi.fn<typeof fetch>(async (_url, init) => rangeResponse("abcd", init));
    const cache = createCache(remote, 8);
    const a = { ...source, key: "a" };
    const b = { ...source, key: "b" };
    const c = { ...source, key: "c" };
    for (const item of [a, b, a, c]) await (await cache.respond(item, mediaRequest())).text();
    expect(remote).toHaveBeenCalledTimes(3);
    expect(await (await cache.respond(a, mediaRequest())).text()).toBe("abcd");
    expect(remote).toHaveBeenCalledTimes(3);
    await (await cache.respond(b, mediaRequest())).text();
    expect(remote).toHaveBeenCalledTimes(4);
    expect(await storedMediaBytes()).toBe(8);
    await cache.setMaxBytes(4);
    expect(await cache.stats()).toEqual({ usedBytes: 4, maxBytes: 4, entryCount: 1 });
    expect(await storedMediaBytes()).toBe(4);
  });

  it("deduplicates a concurrent block download while allowing one reader to cancel", async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    const remote = vi.fn<typeof fetch>(async (_url, init) => {
      started.resolve();
      await gate.promise;
      return rangeResponse("abcdefgh", init);
    });
    const cache = createCache(remote);
    const controller = new AbortController();
    const first = cache.respond(source, mediaRequest("bytes=1-2", controller.signal));
    const cancelled = expect(first).rejects.toMatchObject({ name: "AbortError" });
    const second = cache.respond(source, mediaRequest("bytes=1-2"));
    await started.promise;
    // Let both callers attach to the shared download before cancelling the first.
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    gate.resolve();
    await cancelled;
    expect(await (await second).text()).toBe("bc");
    expect(remote).toHaveBeenCalledTimes(1);
    expect(await cache.stats()).toMatchObject({ usedBytes: 4 });
  });

  it("reserves capacity before downloads so parallel writes cannot exceed the limit", async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    const remote = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/a")) {
        started.resolve();
        await gate.promise;
      }
      return rangeResponse("abcd", init);
    });
    const cache = createCache(remote, 4);
    const pending = cache.respond({ key: "a", url: "https://nas.test/a" }, mediaRequest());
    await started.promise;
    const other = await cache.respond({ key: "b", url: "https://nas.test/b" }, mediaRequest());
    expect(await other.text()).toBe("abcd");
    expect(await storedMediaBytes()).toBe(0);
    gate.resolve();
    expect(await (await pending).text()).toBe("abcd");
    expect(await storedMediaBytes()).toBe(4);
    expect(await cache.stats()).toMatchObject({ usedBytes: 4, maxBytes: 4 });
  });

  it("clears committed blocks and prevents an already-running response from writing them back", async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    let delay = false;
    const remote = vi.fn<typeof fetch>(async (_url, init) => {
      if (delay) {
        started.resolve();
        await gate.promise;
      }
      return rangeResponse("abcdefghijkl", init);
    });
    const cache = createCache(remote);
    await (await cache.respond(source, mediaRequest("bytes=0-3"))).text();
    delay = true;
    const active = cache.respond(source, mediaRequest("bytes=4-"));
    await started.promise;
    await cache.clear();
    expect(await cache.stats()).toMatchObject({ usedBytes: 0, entryCount: 0 });
    gate.resolve();
    expect(await (await active).text()).toBe("efghijkl");
    expect(await storedMediaBytes()).toBe(0);
    expect(await cache.stats()).toMatchObject({ usedBytes: 0, entryCount: 0 });

    await (await cache.respond(source, mediaRequest("bytes=4-"))).text();
    expect(await cache.stats()).toMatchObject({ usedBytes: 8 });
  });

  it("revokes pending reservations when the configured limit shrinks", async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    const remote = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/a")) {
        started.resolve();
        await gate.promise;
      }
      return rangeResponse("abcd", init);
    });
    const cache = createCache(remote, 8);
    const active = cache.respond({ key: "a", url: "https://nas.test/a" }, mediaRequest());
    await started.promise;
    await (await cache.respond({ key: "b", url: "https://nas.test/b" }, mediaRequest())).text();
    await cache.setMaxBytes(4);
    gate.resolve();
    await (await active).text();
    expect(await storedMediaBytes()).toBe(4);
    expect(await cache.stats()).toMatchObject({ usedBytes: 4, maxBytes: 4, entryCount: 1 });
  });

  it("does not let a stale response invalidate new cache entries after a clear", async () => {
    const oldRequestStarted = deferred<void>();
    const oldRequestGate = deferred<void>();
    let data = "abcdefgh";
    let etag = '"v1"';
    let delayNext = false;
    const remote = vi.fn<typeof fetch>(async (_url, init) => {
      if (delayNext) {
        delayNext = false;
        oldRequestStarted.resolve();
        await oldRequestGate.promise;
      }
      return rangeResponse(data, init, etag);
    });
    const cache = createCache(remote);
    await (await cache.respond(source, mediaRequest("bytes=0-3"))).text();
    delayNext = true;
    const stale = cache.respond(source, mediaRequest("bytes=4-7"));
    const failed = expect(stale).rejects.toThrow("changed");
    await oldRequestStarted.promise;
    await cache.clear();
    data = "ABCDEFGH";
    etag = '"v2"';
    await (await cache.respond(source, mediaRequest())).text();
    expect(await cache.stats()).toMatchObject({ usedBytes: 8 });
    oldRequestGate.resolve();
    await failed;
    const requestCount = remote.mock.calls.length;
    expect(await (await cache.respond(source, mediaRequest())).text()).toBe("ABCDEFGH");
    expect(remote).toHaveBeenCalledTimes(requestCount);
    expect(await cache.stats()).toMatchObject({ usedBytes: 8 });
  });

  it("never publishes a truncated range and can retry successfully", async () => {
    let truncated = true;
    const remote = vi.fn<typeof fetch>(async (_url, init) => truncated
      ? new Response("ab", { status: 206, headers: { "Content-Range": "bytes 0-3/8", "Content-Length": "4" } })
      : rangeResponse("abcdefgh", init));
    const cache = createCache(remote);
    await expect(cache.respond(source, mediaRequest())).rejects.toThrow("truncated");
    expect(await storedMediaBytes()).toBe(0);
    expect(await cache.stats()).toMatchObject({ usedBytes: 0 });
    truncated = false;
    expect(await (await cache.respond(source, mediaRequest())).text()).toBe("abcdefgh");
    expect(await cache.stats()).toMatchObject({ usedBytes: 8 });
  });

  it("passes through the original request when a server ignores ranges", async () => {
    const remote = vi.fn<typeof fetch>(async () => new Response("abcdefgh", {
      headers: { "Content-Type": "video/mp4", "Content-Length": "8" },
    }));
    const cache = createCache(remote);
    const response = await cache.respond(source, mediaRequest("bytes=2-3"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-range")).toBeNull();
    expect(response.headers.get("content-length")).toBe("8");
    expect(await response.text()).toBe("abcdefgh");
    expect(new Headers(remote.mock.calls.at(-1)?.[1]?.headers).get("range")).toBe("bytes=2-3");
    expect(await cache.stats()).toMatchObject({ usedBytes: 0 });
  });

  it("does not reapply compression headers to a decoded fetch body during passthrough", async () => {
    const remote = vi.fn<typeof fetch>(async () => new Response("decoded-media", {
      headers: { "Content-Encoding": "gzip", "Content-Length": "33", "Transfer-Encoding": "chunked" },
    }));
    const cache = createCache(remote);
    const response = await cache.respond(source, mediaRequest());
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("transfer-encoding")).toBeNull();
    expect(await response.text()).toBe("decoded-media");
    expect(await cache.stats()).toMatchObject({ usedBytes: 0 });
  });

  it("rejects invalid or out-of-bounds ranges and supports disabling the cache", async () => {
    const remote = vi.fn<typeof fetch>(async (_url, init) => rangeResponse("abcd", init));
    const cache = createCache(remote);
    await (await cache.respond(source, mediaRequest())).text();
    for (const range of ["bytes=8-", "bytes=3-2", "bytes=-0", "bytes=0-1,3-4", "other=0-1"]) {
      expect((await cache.respond(source, mediaRequest(range))).status).toBe(416);
    }
    expect(remote).toHaveBeenCalledTimes(1);
    await cache.setMaxBytes(0);
    expect(await (await cache.respond(source, mediaRequest())).text()).toBe("abcd");
    expect(await cache.stats()).toMatchObject({ usedBytes: 0, maxBytes: 0 });
  });

  it("stops a partially cached response when its upstream representation changes", async () => {
    let data = "abcdefgh";
    let etag = '"v1"';
    const remote = vi.fn<typeof fetch>(async (_url, init) => rangeResponse(data, init, etag));
    const cache = createCache(remote);
    await (await cache.respond(source, mediaRequest("bytes=0-3"))).text();
    data = "ABCDEFGH";
    etag = '"v2"';
    const changed = await cache.respond(source, mediaRequest());
    await expect(changed.text()).rejects.toThrow("changed");
    expect(await cache.stats()).toMatchObject({ usedBytes: 0 });
    expect(await (await cache.respond(source, mediaRequest())).text()).toBe("ABCDEFGH");
  });

  it("validates each reader's media version when sharing a concurrent range download", async () => {
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    const firstGate = deferred<void>();
    const secondGate = deferred<void>();
    const remote = vi.fn<typeof fetch>(async (_url, init) => {
      if (new Headers(init?.headers).get("range") === "bytes=0-3") {
        firstStarted.resolve();
        await firstGate.promise;
        return rangeResponse("AAAAAAAA", init, '"v1"');
      }
      secondStarted.resolve();
      await secondGate.promise;
      return rangeResponse("bbbbbbbb", init, '"v2"');
    });
    const cache = createCache(remote);
    const firstRequest = cache.respond(source, mediaRequest());
    await firstStarted.promise;
    const seekRequest = cache.respond(source, mediaRequest("bytes=4-7"));
    await secondStarted.promise;
    firstGate.resolve();
    const reader = (await firstRequest).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("AAAA");
    const next = reader.read();
    const changed = expect(next).rejects.toThrow("changed");
    await new Promise((resolve) => setImmediate(resolve));
    secondGate.resolve();
    await changed;
    expect(await (await seekRequest).text()).toBe("bbbb");
    expect(remote).toHaveBeenCalledTimes(2);
    expect(await cache.stats()).toMatchObject({ usedBytes: 0 });
  });

  it("cleans orphaned temporary files and excludes blocks truncated on disk after restart", async () => {
    const remote = vi.fn<typeof fetch>(async (_url, init) => rangeResponse("abcdefgh", init));
    const cache = createCache(remote);
    await (await cache.respond(source, mediaRequest())).text();
    await cache.close();
    const names = await readdir(directory);
    const firstBlock = names.find((name) => name.endsWith(".0.bin"))!;
    await writeFile(join(directory, firstBlock), "a");
    const orphan = `${"a".repeat(64)}.99.tmp`;
    await writeFile(join(directory, orphan), "temporary");
    const reopened = createCache(remote);
    await reopened.initialize();
    expect(await readdir(directory)).not.toContain(orphan);
    expect(await reopened.stats()).toMatchObject({ usedBytes: 4 });
    expect(await (await reopened.respond(source, mediaRequest())).text()).toBe("abcdefgh");
  });

  it("aborts active upstream work on close and rejects subsequent requests", async () => {
    const started = deferred<void>();
    const remote = vi.fn<typeof fetch>(async (_url, init) => new Promise((_resolve, reject) => {
      started.resolve();
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    }));
    const cache = createCache(remote);
    const pending = cache.respond(source, mediaRequest());
    const cancelled = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await started.promise;
    await cache.close();
    await cancelled;
    await expect(cache.respond(source, mediaRequest())).rejects.toThrow("closed");
  });
});
