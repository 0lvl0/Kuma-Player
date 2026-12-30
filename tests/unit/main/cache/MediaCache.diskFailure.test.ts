// @vitest-environment node
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaCache } from "../../../../src/main/cache/MediaCache";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    readFile: vi.fn(original.readFile),
    writeFile: vi.fn(original.writeFile),
    rename: vi.fn(original.rename),
    rm: vi.fn(original.rm),
  };
});

const originalFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const source = { key: "disk-failure-fixture", url: "https://nas.test/media" };
const request = () => new Request("media-cache://stream/disk-failure");
const fileError = (code: string) => Object.assign(new Error(code), { code });
const isDataFile = (path: unknown) => /\.\d+\.(?:tmp|bin)$/.test(String(path));

describe("MediaCache disk failures", () => {
  let directory: string;
  let cache: MediaCache;
  let remote: ReturnType<typeof vi.fn<typeof fetch>>;

  const restoreFilesystem = () => {
    vi.mocked(fs.readFile).mockImplementation(originalFs.readFile);
    vi.mocked(fs.writeFile).mockImplementation(originalFs.writeFile);
    vi.mocked(fs.rename).mockImplementation(originalFs.rename);
    vi.mocked(fs.rm).mockImplementation(originalFs.rm);
  };

  beforeEach(async () => {
    restoreFilesystem();
    directory = await originalFs.mkdtemp(join(tmpdir(), "kuma-cache-disk-failure-"));
    remote = vi.fn<typeof fetch>(async () => new Response("data", {
      status: 206,
      headers: { "Content-Range": "bytes 0-3/4", "Content-Length": "4", ETag: '"v1"' },
    }));
    cache = new MediaCache({ directory, maxBytes: 4, blockSize: 4, fetchImpl: remote });
    await cache.initialize();
  });
  afterEach(async () => {
    restoreFilesystem();
    await cache.close();
    await originalFs.rm(directory, { recursive: true, force: true });
  });

  it.each(["data-write", "data-rename", "index-write", "index-rename"])(
    "still plays downloaded bytes when %s fails and retries caching after recovery",
    async (stage) => {
      vi.mocked(fs.writeFile).mockImplementation(async (...args) => {
        const index = String(args[0]).endsWith(".json.tmp");
        if (stage === (index ? "index-write" : "data-write")) throw fileError("ENOSPC");
        return originalFs.writeFile(...args);
      });
      vi.mocked(fs.rename).mockImplementation(async (...args) => {
        const index = String(args[0]).endsWith(".json.tmp");
        if (stage === (index ? "index-rename" : "data-rename")) throw fileError("EPERM");
        return originalFs.rename(...args);
      });
      expect(await (await cache.respond(source, request())).text()).toBe("data");
      expect(await cache.stats()).toMatchObject({ usedBytes: 0, entryCount: 0 });
      restoreFilesystem();
      expect(await (await cache.respond(source, request())).text()).toBe("data");
      expect(await cache.stats()).toMatchObject({ usedBytes: 4, entryCount: 1 });
      expect(remote).toHaveBeenCalledTimes(2);
    },
  );

  it("counts an undeletable partial write against the quota while preserving playback", async () => {
    vi.mocked(fs.writeFile).mockImplementation(async (...args) => {
      if (isDataFile(args[0])) {
        await originalFs.writeFile(args[0], "da", args[2]);
        throw fileError("ENOSPC");
      }
      return originalFs.writeFile(...args);
    });
    vi.mocked(fs.rm).mockImplementation(async (...args) => {
      if (isDataFile(args[0])) throw fileError("EPERM");
      return originalFs.rm(...args);
    });
    expect(await (await cache.respond(source, request())).text()).toBe("data");
    expect(await cache.stats()).toEqual({ usedBytes: 2, maxBytes: 4, entryCount: 0 });
    expect(await (await cache.respond({ ...source, key: "another-file" }, request())).text()).toBe("data");
    const dataFiles = (await originalFs.readdir(directory)).filter(isDataFile);
    expect(dataFiles).toHaveLength(1);
    expect((await originalFs.stat(join(directory, dataFiles[0]))).size).toBe(2);
    await expect(cache.setMaxBytes(1)).rejects.toThrow("release enough disk space");
    expect(await cache.stats()).toMatchObject({ usedBytes: 2, maxBytes: 4 });

    restoreFilesystem();
    await cache.clear();
    expect(await cache.stats()).toMatchObject({ usedBytes: 0 });
    expect(await (await cache.respond(source, request())).text()).toBe("data");
    expect(await cache.stats()).toMatchObject({ usedBytes: 4, entryCount: 1 });
  });

  it("counts a complete but unpublished block when index commit and cleanup both fail", async () => {
    vi.mocked(fs.rename).mockImplementation(async (...args) => {
      if (String(args[0]).endsWith(".json.tmp")) throw fileError("EPERM");
      return originalFs.rename(...args);
    });
    vi.mocked(fs.rm).mockImplementation(async (...args) => {
      if (String(args[0]).endsWith(".bin")) throw fileError("EPERM");
      return originalFs.rm(...args);
    });
    expect(await (await cache.respond(source, request())).text()).toBe("data");
    expect(await cache.stats()).toEqual({ usedBytes: 4, maxBytes: 4, entryCount: 0 });
    expect(await (await cache.respond({ ...source, key: "another-file" }, request())).text()).toBe("data");
    expect((await originalFs.readdir(directory)).filter((name) => name.endsWith(".bin"))).toHaveLength(1);
  });

  it("falls back to the source when a cached file cannot be read or removed", async () => {
    await (await cache.respond(source, request())).text();
    vi.mocked(fs.readFile).mockImplementation((...args) => {
      if (isDataFile(args[0])) return Promise.reject(fileError("EACCES"));
      return originalFs.readFile(...args);
    });
    vi.mocked(fs.rm).mockImplementation(async (...args) => {
      if (isDataFile(args[0])) throw fileError("EPERM");
      return originalFs.rm(...args);
    });
    expect(await (await cache.respond(source, request())).text()).toBe("data");
    expect(remote).toHaveBeenCalledTimes(2);
    expect(await cache.stats()).toMatchObject({ usedBytes: 4 });
    restoreFilesystem();
    expect(await (await cache.respond(source, request())).text()).toBe("data");
    expect(remote).toHaveBeenCalledTimes(2);
  });

  it("replaces a leftover block after recovery without counting or deleting it twice", async () => {
    vi.mocked(fs.rename).mockImplementation(async (...args) => {
      if (String(args[0]).endsWith(".json.tmp")) throw fileError("EPERM");
      return originalFs.rename(...args);
    });
    vi.mocked(fs.rm).mockImplementation(async (...args) => {
      if (String(args[0]).endsWith(".bin")) throw fileError("EPERM");
      return originalFs.rm(...args);
    });
    await (await cache.respond(source, request())).text();
    expect(await cache.stats()).toMatchObject({ usedBytes: 4, entryCount: 0 });
    vi.mocked(fs.rename).mockImplementation(originalFs.rename);
    await cache.setMaxBytes(8);
    await (await cache.respond(source, request())).text();
    expect(await cache.stats()).toMatchObject({ usedBytes: 4, entryCount: 1 });
    await (await cache.respond({ ...source, key: "another-file" }, request())).text();
    expect(await cache.stats()).toMatchObject({ usedBytes: 8, entryCount: 2 });
    await (await cache.respond(source, request())).text();
    expect(remote).toHaveBeenCalledTimes(3);
  });
});
