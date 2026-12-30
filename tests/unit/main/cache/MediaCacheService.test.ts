// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaCacheService, validateCacheLimit } from "../../../../src/main/cache/MediaCacheService";
import { MEDIA_CACHE_GIB, type ResolveMediaCachePayload } from "../../../../src/shared/mediaCache";

const input: ResolveMediaCachePayload = {
  workId: "kikoeru:root-1:42", mediaId: "track-7", type: "audio",
  url: "https://nas.test/api/media/track-7?token=private-token",
};
const request = (url: string, method = "GET") => new Request(url, { method });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function remoteResponse(data: string, init?: RequestInit) {
  const match = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get("range") ?? "")!;
  const start = Number(match[1]);
  const end = Math.min(Number(match[2]), data.length - 1);
  return new Response(data.slice(start, end + 1), {
    status: 206,
    headers: {
      "Content-Type": "audio/mpeg", "Content-Range": `bytes ${start}-${end}/${data.length}`,
      "Content-Length": String(end - start + 1), ETag: '"v1"',
    },
  });
}

describe("MediaCacheService", () => {
  let directory: string;
  let scope: string;
  const services: MediaCacheService[] = [];
  const createService = (remote: typeof fetch, maxBytes = 64) => {
    const service = new MediaCacheService({
      directory, maxBytes, fetchImpl: remote,
      scopeForWork: () => () => scope,
    });
    services.push(service);
    return service;
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "kuma-cache-service-"));
    scope = "nas:user-alice";
  });
  afterEach(async () => {
    for (const service of services.splice(0)) await service.cache.close();
    await rm(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("reuses the same cache across optional media IDs, unknown sizes and restart", async () => {
    const remote = vi.fn<typeof fetch>(async (_url, init) => remoteResponse("media-bytes", init));
    const service = createService(remote);
    const handle = await service.resolve(input);
    expect(handle).toMatch(/^media-cache:\/\/stream\/[a-f0-9-]{36}$/);
    expect(handle).not.toMatch(/nas\.test|private-token|track-7/);
    expect(await service.resolve(input)).toBe(handle);
    expect(await service.resolve({ ...input, sizeBytes: 0 })).toBe(handle);
    expect(await service.resolve({ ...input, url: `${input.url}#ignored-fragment` })).toBe(handle);
    expect(await (await service.respond(request(handle))).text()).toBe("media-bytes");
    expect(remote).toHaveBeenCalledTimes(1);
    const historyHandle = await service.resolve({ ...input, mediaId: undefined, sizeBytes: 0 });
    expect(historyHandle).toBe(handle);
    expect(await (await service.respond(request(historyHandle))).text()).toBe("media-bytes");
    expect(await service.resolve({ ...input, mediaId: "refreshed-track-id" })).toBe(handle);
    expect(remote).toHaveBeenCalledTimes(1);
    await service.cache.close();

    const offline = vi.fn<typeof fetch>().mockRejectedValue(new Error("Must not request the media again"));
    const restarted = createService(offline);
    const nextHandle = await restarted.resolve({ ...input, mediaId: undefined, sizeBytes: 0 });
    expect(nextHandle).not.toBe(handle);
    expect(await (await restarted.respond(request(nextHandle))).text()).toBe("media-bytes");
    expect(offline).not.toHaveBeenCalled();
    expect((await restarted.respond(request(handle))).status).toBe(404);
  });

  it("blocks stale handles even when every byte was cached and gives a new account its own entry", async () => {
    const remote = vi.fn<typeof fetch>(async (_url, init) => remoteResponse(scope.endsWith("alice") ? "alice" : "bob", init));
    const service = createService(remote);
    const alice = await service.resolve(input);
    expect(await (await service.respond(request(alice))).text()).toBe("alice");
    scope = "nas:user-bob";
    expect((await service.respond(request(alice))).status).toBe(502);
    const bob = await service.resolve(input);
    expect(bob).not.toBe(alice);
    expect(await (await service.respond(request(bob))).text()).toBe("bob");
    expect(remote).toHaveBeenCalledTimes(2);
  });

  it("blocks subsequent cached chunks of an already-open response after the account changes", async () => {
    const data = "a".repeat(2 * 1024 ** 2) + "tail";
    const remote = vi.fn<typeof fetch>(async (_url, init) => remoteResponse(data, init));
    const service = createService(remote, 4 * 1024 ** 2);
    const handle = await service.resolve(input);
    await (await service.respond(request(handle))).arrayBuffer();
    expect(remote).toHaveBeenCalledTimes(2);
    const response = await service.respond(request(handle));
    const reader = response.body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(2 * 1024 ** 2);
    scope = "nas:user-bob";
    await expect(reader.read()).rejects.toThrow("重新打开");
    expect(remote).toHaveBeenCalledTimes(2);
  });

  it("blocks subsequent uncached chunks without fetching them under another account", async () => {
    const data = "a".repeat(2 * 1024 ** 2) + "tail";
    const remote = vi.fn<typeof fetch>(async (_url, init) => remoteResponse(data, init));
    const service = createService(remote, 4 * 1024 ** 2);
    const handle = await service.resolve(input);
    const reader = (await service.respond(request(handle))).body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(2 * 1024 ** 2);
    scope = "nas:user-bob";
    await expect(reader.read()).rejects.toThrow("重新打开");
    expect(remote).toHaveBeenCalledTimes(1);
  });

  it("discards an upstream response if the account changes before its headers arrive", async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    const remote = vi.fn<typeof fetch>(async (_url, init) => {
      started.resolve();
      await gate.promise;
      return remoteResponse("alice", init);
    });
    const service = createService(remote);
    const handle = await service.resolve(input);
    const pending = service.respond(request(handle));
    await started.promise;
    scope = "nas:user-bob";
    gate.resolve();
    expect((await pending).status).toBe(502);
    expect(await service.cache.stats()).toMatchObject({ usedBytes: 0 });
  });

  it("checks scope after bodyless responses and after cache initialization", async () => {
    const service = createService(vi.fn<typeof fetch>());
    const handle = await service.resolve(input);
    const respond = vi.spyOn(service.cache, "respond").mockImplementationOnce(async () => {
      scope = "nas:user-bob";
      return new Response(null, { headers: { "Content-Length": "12" } });
    });
    expect((await service.respond(request(handle, "HEAD"))).status).toBe(502);
    respond.mockRestore();

    const initialize = vi.spyOn(service.cache, "initialize").mockImplementationOnce(async () => {
      scope = "nas:user-charlie";
    });
    await expect(service.resolve(input)).rejects.toThrow("已变更");
    initialize.mockRestore();
  });

  it("validates URL and metadata payloads before issuing any opaque handle", async () => {
    const remote = vi.fn<typeof fetch>();
    const service = createService(remote);
    for (const url of ["file:///etc/passwd", "data:audio/mpeg;base64,AAA", "https://user:pass@nas.test/media", "invalid"]) {
      await expect(service.resolve({ ...input, url })).rejects.toThrow();
    }
    for (const patch of [
      { workId: "" }, { type: "image" }, { mediaId: 17 }, { sizeBytes: -1 },
      { sizeBytes: Infinity }, { sizeBytes: 1.5 },
    ]) {
      await expect(service.resolve({ ...input, ...patch } as ResolveMediaCachePayload)).rejects.toThrow();
    }
    expect(remote).not.toHaveBeenCalled();
    expect((await service.respond(request("media-cache://stream/unknown"))).status).toBe(404);
  });

  it("checks the final upstream address with the same source permission rule", async () => {
    const remote = vi.fn<typeof fetch>(async (_url, init) => {
      const response = remoteResponse("forbidden", init);
      Object.defineProperty(response, "url", { value: "https://other.test/media" });
      return response;
    });
    const service = new MediaCacheService({
      directory, fetchImpl: remote, maxBytes: 64,
      scopeForWork: () => (url) => {
        if (new URL(url).origin !== "https://nas.test") throw new Error("来源不匹配");
        return scope;
      },
    });
    services.push(service);
    const handle = await service.resolve(input);
    expect((await service.respond(request(handle))).status).toBe(502);
    expect(await service.cache.stats()).toMatchObject({ usedBytes: 0 });
  });
});

describe("validateCacheLimit", () => {
  it("accepts only whole GiB values within the settings range", () => {
    for (const value of [1, 5, 100]) expect(validateCacheLimit(value * MEDIA_CACHE_GIB)).toBe(value * MEDIA_CACHE_GIB);
    for (const value of [undefined, null, "5", 0, -1, NaN, Infinity, 1.5 * MEDIA_CACHE_GIB, 101 * MEDIA_CACHE_GIB]) {
      expect(() => validateCacheLimit(value)).toThrow("GB 的整数");
    }
  });
});
