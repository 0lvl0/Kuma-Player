import fs from "node:fs/promises";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNasServer } from "../../../server/app";
import { scanVoiceComicLibrary } from "../../../server/voiceComics/catalog";
import { assertSeparateVoiceComicData, persistentVoiceComicToken, readVoiceComicToken, standardApiToken } from "../../../server/voiceComics/config";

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
async function scan(url: string) {
  expect((await fetch(`${url}/api/admin/scan`, { method: "POST", headers })).status).toBe(202);
  for (let i = 0; i < 100; i++) {
    const status = await (await fetch(`${url}/api/admin/scan/status`, { headers })).json();
    if (!status.running) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Scan did not finish");
}

describe("isolated voice comic service", () => {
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
