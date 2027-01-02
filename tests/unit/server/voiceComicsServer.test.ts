import fs from "node:fs/promises";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNasServer } from "../../../server/app";
import { scanVoiceComicLibrary } from "../../../server/voiceComics/catalog";
import { assertSeparateVoiceComicData, persistentVoiceComicToken, readVoiceComicToken, standardApiToken } from "../../../server/voiceComics/config";
import { requestHead } from "./requestHead";

let root: string;
let source: string;
let data: string;
const token = randomBytes(32).toString("hex");
const headers = { authorization: `Bearer ${token}` };
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-comic-server-"));
  source = path.join(root, "source"); data = path.join(root, "data");
  await fs.mkdir(source); await fs.mkdir(data);
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function start(options: Partial<Parameters<typeof createNasServer>[0]> = {}) {
  const server = createNasServer({ libraryRoot: source, dataDir: data, apiToken: token, libraryKind: "voice-comic", resourceBaseUrl: "", ...options });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, stop: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
async function scan(url: string, confirmEmpty?: string) {
  const scanHeaders = confirmEmpty ? { ...headers, "X-Kuma-Confirm-Empty": confirmEmpty } : headers;
  expect((await fetch(`${url}/api/admin/scan`, { method: "POST", headers: scanHeaders })).status).toBe(202);
  for (let i = 0; i < 100; i++) {
    const status = await (await fetch(`${url}/api/admin/scan/status`, { headers })).json();
    if (!status.running) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Scan did not finish");
}

describe("isolated voice comic service", () => {
  it("keeps the index on empty scans, rejects stale confirmations and scans again before clearing", async () => {
    const instance = await start({ scanMediaLibrary: scanVoiceComicLibrary });
    const list = async () => (await (await fetch(`${instance.url}/api/works`, { headers })).json()).items;
    const outside = path.join(root, "unmounted");
    try {
      expect((await scan(instance.url)).lastError).toBeNull();
      await fs.writeFile(path.join(source, "RJ01000001.mp4"), "video");
      const saved = await scan(instance.url);
      const works = await list();
      expect(works).toHaveLength(1);
      await fs.rename(source, outside);
      await fs.mkdir(source);
      const blocked = await scan(instance.url);
      expect(blocked).toMatchObject({ lastCompletedAt: saved.lastCompletedAt, emptyScan: { workCount: 1 } });
      expect(blocked.lastError).toContain("原索引已保留");
      const retry = await scan(instance.url);
      expect(retry.emptyScan.id).not.toBe(blocked.emptyScan.id);
      const stale = await fetch(`${instance.url}/api/admin/scan`, {
        method: "POST", headers: { ...headers, "X-Kuma-Confirm-Empty": blocked.emptyScan.id },
      });
      expect(stale.status).toBe(409);
      expect(await list()).toEqual(works);
      await fs.rmdir(source);
      await fs.rename(outside, source);
      const recovered = await scan(instance.url, retry.emptyScan.id);
      expect(recovered.lastError).toBeNull();
      expect(recovered.emptyScan).toBeUndefined();
      expect(await list()).toEqual(works);
      await fs.rename(source, outside);
      await fs.mkdir(source);
      const empty = await scan(instance.url);
      expect((await scan(instance.url, empty.emptyScan.id)).lastError).toBeNull();
      expect(await list()).toEqual([]);
      expect(await fs.readFile(path.join(outside, "RJ01000001.mp4"), "utf8")).toBe("video");
    } finally { await instance.stop(); }
  });

  it("changes only the replaced resource revision at the same path, size and modification time", async () => {
    const folder = path.join(source, "RJ01000001");
    const video = path.join(folder, "original.mp4");
    const poster = path.join(folder, "cover.jpg");
    const mtime = new Date("2026-10-22T02:04:00Z");
    await fs.mkdir(folder);
    await fs.writeFile(video, "first");
    await fs.writeFile(poster, "cover");
    await fs.utimes(video, mtime, mtime);
    const instance = await start({ scanMediaLibrary: scanVoiceComicLibrary });
    const read = async () => {
      expect((await scan(instance.url)).lastError).toBeNull();
      return (await (await fetch(`${instance.url}/api/works`, { headers })).json()).items[0];
    };
    try {
      const before = await read();
      expect(before.mediaFiles[0]).toMatchObject({ type: "video", sizeBytes: 5, mediaVersion: expect.stringMatching(/^[0-9a-f]{24}$/) });
      expect(before.coverVersion).toBe(before.mediaFiles[1].mediaVersion);
      expect(await read()).toEqual(before);
      await fs.rename(video, path.join(root, "old.mp4"));
      await fs.writeFile(video, "other");
      await fs.utimes(video, mtime, mtime);
      const after = await read();
      expect(after.id).toBe(before.id);
      expect(after.mediaFiles[0]).toMatchObject({ id: before.mediaFiles[0].id, sizeBytes: 5 });
      expect(after.mediaFiles[0].mediaVersion).not.toBe(before.mediaFiles[0].mediaVersion);
      expect(after.mediaFiles[1]).toEqual(before.mediaFiles[1]);
      expect(after.coverVersion).toBe(before.coverVersion);
      await fs.writeFile(poster, "new cover");
      const latest = await read();
      expect(latest.coverVersion).not.toBe(before.coverVersion);
      expect(latest.mediaFiles[0]).toEqual(after.mediaFiles[0]);
    } finally { await instance.stop(); }
  });

  it("never serves replacement bytes under stale media or artwork revisions", async () => {
    const folder = path.join(source, "RJ01000001");
    await fs.mkdir(folder);
    const video = path.join(folder, "movie.mp4");
    const cover = path.join(folder, "cover.jpg");
    await fs.writeFile(video, "first");
    await fs.writeFile(cover, "cover");
    const instance = await start({ scanMediaLibrary: scanVoiceComicLibrary });
    const read = async () => {
      expect((await scan(instance.url)).lastError).toBeNull();
      const { items } = await (await fetch(instance.url + "/api/works", { headers })).json();
      const work = items[0];
      const media = work.mediaFiles[0];
      return { media: media.url + "?v=" + media.mediaVersion, cover: work.coverPath + "?v=" + work.coverVersion };
    };
    const rangeHeaders = { ...headers, range: "bytes=1-3" };
    const get = (route: string) => fetch(instance.url + route, { headers: rangeHeaders });
    try {
      const before = await read();
      expect(await (await get(before.media)).text()).toBe("irs");
      expect(await (await get(before.cover)).text()).toBe("ove");
      await fs.rename(video, path.join(root, "old.mp4"));
      await fs.rename(cover, path.join(root, "old.jpg"));
      await fs.writeFile(video, "other");
      await fs.writeFile(cover, "photo");
      expect((await get(before.media)).status).toBe(404);
      expect(await requestHead(instance.url + before.cover, rangeHeaders)).toMatchObject({ status: 404, bytes: 0 });
      const after = await read();
      expect(await requestHead(instance.url + before.media, rangeHeaders)).toMatchObject({ status: 404, bytes: 0 });
      expect((await get(before.cover)).status).toBe(404);
      expect(await (await get(after.media)).text()).toBe("the");
      expect(await (await get(after.cover)).text()).toBe("hot");
      // Legacy clients request the latest file without specifying a revision.
      expect(await (await get(before.media.split("?")[0]!)).text()).toBe("the");
    } finally { await instance.stop(); }
  });

  it("checks versioned reads against the file even when an older index has no revision", async () => {
    const video = path.join(source, "RJ01000001.mp4");
    await fs.writeFile(video, "first");
    const index = await scanVoiceComicLibrary(source);
    const file = index.works[0]!.files[0]!;
    const route = "/api/media/" + file.id;
    const versioned = route + "?v=" + file.mediaVersion;
    delete file.mediaVersion;
    const instance = await start({ scanMediaLibrary: async () => index });
    const rangeHeaders = { ...headers, range: "bytes=0-1" };
    const get = (path: string) => fetch(instance.url + path, { headers: rangeHeaders });
    try {
      expect((await scan(instance.url)).lastError).toBeNull();
      expect(await (await get(versioned)).text()).toBe("fi");
      await fs.rename(video, path.join(root, "old.mp4"));
      await fs.writeFile(video, "other");
      expect((await get(versioned)).status).toBe(404);
      expect(await requestHead(instance.url + versioned, rangeHeaders)).toMatchObject({ status: 404, bytes: 0 });
      expect(await (await get(route)).text()).toBe("ot");
    } finally { await instance.stop(); }
  });

  it.skipIf(process.platform === "win32")("keeps control characters out of comic display paths without merging media", async () => {
    const folder = path.join(source, "RJ01000001");
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, "01\tintro.mp4"), "tab");
    await fs.writeFile(path.join(folder, "01 intro.mp4"), "space");
    const instance = await start({ scanMediaLibrary: scanVoiceComicLibrary });
    try {
      expect((await scan(instance.url)).lastError).toBeNull();
      const { items } = await (await fetch(instance.url + "/api/works", { headers })).json();
      const files = items[0].mediaFiles;
      const tab = files.find((file: { path: string }) => file.path.endsWith("01\tintro.mp4"));
      const space = files.find((file: { path: string }) => file.path.endsWith("01 intro.mp4"));
      expect(tab.relativePath).toBe("RJ01000001/01␉intro.mp4");
      expect(space.relativePath).toBe("RJ01000001/01 intro.mp4");
      expect(tab.id).not.toBe(space.id);
      expect(await (await fetch(instance.url + tab.url, { headers })).text()).toBe("tab");
    } finally { await instance.stop(); }
  });

  it("protects its index, scan, cached covers and video while keeping health public", async () => {
    const instance = await start();
    try {
      expect((await fetch(`${instance.url}/health`)).status).toBe(200);
      for (const [route, method] of [["/api/works", "GET"], ["/api/library/summary", "GET"], ["/api/admin/scan", "POST"], ["/api/media/id", "GET"], ["/api/voice-comic/covers/RJ01000001", "GET"]]) {
        expect((await fetch(instance.url + route, { method })).status).toBe(401);
      }
      expect((await fetch(`${instance.url}/api/works`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
      expect(await (await fetch(`${instance.url}/api/library/summary`, { headers })).json()).toMatchObject({ libraryKind: "voice-comic", workCount: 0 });
    } finally { await instance.stop(); }
  });

  it("serves merged versions with original titles, local cached covers and protected byte ranges", async () => {
    for (const folder of ["RJ01000001_汉化版", "RJ01000001_日本語原版", "RJ01000001_2up"]) {
      await fs.mkdir(path.join(source, folder));
      await fs.writeFile(path.join(source, folder, "01.mp4"), "0123456789");
    }
    const cover = path.join(data, "cover.jpg"); await fs.writeFile(cover, "cover");
    const instance = await start({
      scanMediaLibrary: (root) => scanVoiceComicLibrary(root, { enrich: async () => ({ work_name: "架空作品の原題", voiceComicCoverCode: "RJ01000001" }) }),
      getVoiceComicCoverPath: async () => cover,
    });
    try {
      expect((await scan(instance.url)).lastError).toBeNull();
      const result = await (await fetch(`${instance.url}/api/works?type=video`, { headers })).json();
      expect(result.items).toHaveLength(1);
      const work = result.items[0];
      expect(work.title).toBe("架空作品の原題");
      expect(work.mediaFiles).toHaveLength(3);
      expect(work.rootPaths).toEqual([]);
      expect(new Set(Object.values(work.metadataJson.voiceComicEditions))).toEqual(new Set(["translated", "original"]));
      expect(Object.values(work.metadataJson.voiceComicEditions).filter((edition) => edition === "original")).toHaveLength(2);
      expect(work.coverPath).toBe("/api/voice-comic/covers/RJ01000001");
      expect(await (await fetch(instance.url + work.coverPath, { headers })).text()).toBe("cover");
      const response = await fetch(instance.url + work.mediaFiles[0].url, { headers: { ...headers, range: "bytes=2-4" } });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe("bytes 2-4/10");
      expect(await response.text()).toBe("234");
      // A symlink substituted after the scan cannot expose a file outside the source.
      const originalPath = path.join(source, work.mediaFiles[0].relativePath);
      await fs.unlink(originalPath);
      if (process.platform === "win32") {
        // A directory junction redirects the indexed path even without the
        // Windows privilege required for creating file symlinks.
        await fs.copyFile(cover, path.join(data, path.basename(originalPath)));
        await fs.rmdir(path.dirname(originalPath));
        await fs.symlink(data, path.dirname(originalPath), "junction");
      } else {
        await fs.symlink(cover, originalPath);
      }
      expect(await fs.readFile(originalPath, "utf8")).toBe("cover");
      expect((await fetch(instance.url + work.mediaFiles[0].url, { headers })).status).toBe(404);
    } finally { await instance.stop(); }
  });

  it("keeps the last committed index when a later scan fails and redacts source errors", async () => {
    await fs.mkdir(path.join(source, "RJ01000001"));
    await fs.writeFile(path.join(source, "RJ01000001", "01.mp4"), "video");
    let fail = false;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const instance = await start({ scanMediaLibrary: async (root) => {
      if (fail) throw new Error("private source path");
      return scanVoiceComicLibrary(root);
    } });
    try {
      await scan(instance.url); fail = true;
      const status = await scan(instance.url);
      expect(status.lastError).toContain("原索引已保留");
      expect(status.lastError).not.toContain("private source");
      expect(await (await fetch(`${instance.url}/api/library/summary`, { headers })).json()).toMatchObject({ workCount: 1 });
    } finally { await instance.stop(); log.mockRestore(); }
  });

  it("refuses cached covers outside the test data directory", async () => {
    const outside = path.join(source, "private.jpg"); await fs.writeFile(outside, "private");
    const instance = await start({ getVoiceComicCoverPath: async () => outside });
    try { expect((await fetch(`${instance.url}/api/voice-comic/covers/RJ01000001`, { headers })).status).toBe(404); }
    finally { await instance.stop(); }
  });
});

describe("voice comic startup configuration", () => {
  it("creates a private installation-specific token and keeps it across restarts", async () => {
    const token = persistentVoiceComicToken(data);
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(persistentVoiceComicToken(data)).toBe(token);
    expect(persistentVoiceComicToken(path.join(root, "other"))).not.toBe(token);
    if (process.platform !== "win32") expect((await fs.stat(path.join(data, "api-token"))).mode & 0o777).toBe(0o600);
  });

  it("requires a persistent token in standard mode except for explicit local development", async () => {
    const standard = standardApiToken(data, "0.0.0.0", {});
    expect(standard).toMatch(/^[a-f0-9]{64}$/);
    expect(standardApiToken(data, "127.0.0.1", {})).toBe(standard);
    const local = { NAS_ALLOW_UNAUTHENTICATED_LOOPBACK: "1" };
    expect(standardApiToken(data, "127.0.0.1", local)).toBeUndefined();
    expect(standardApiToken(data, "::1", local)).toBeUndefined();
    expect(() => standardApiToken(data, "0.0.0.0", local)).toThrow(/loopback/);
    expect(standardApiToken(data, "127.0.0.1", { ...local, NAS_API_TOKEN_FILE: path.join(data, "api-token") })).toBe(standard);
  });

  it("requires a strong token file and separate writable data, resolving symlink ancestors", async () => {
    expect(() => readVoiceComicToken(undefined)).toThrow();
    const tokenFile = path.join(data, "token"); await fs.writeFile(tokenFile, "short");
    expect(() => readVoiceComicToken(tokenFile)).toThrow();
    await fs.writeFile(tokenFile, token); expect(readVoiceComicToken(tokenFile)).toBe(token);
    expect(() => assertSeparateVoiceComicData(source, data)).not.toThrow();
    expect(() => assertSeparateVoiceComicData(source, path.join(source, "new-data"))).toThrow();
    expect(() => assertSeparateVoiceComicData(source, root)).toThrow();
    const link = path.join(data, "source-link");
    await fs.symlink(source, link, process.platform === "win32" ? "junction" : "dir");
    expect(() => assertSeparateVoiceComicData(source, path.join(link, "new-data"))).toThrow();
  });
});
