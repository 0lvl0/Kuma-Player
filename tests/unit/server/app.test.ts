import fs from "node:fs/promises";
import streams from "node:fs";
import { PassThrough } from "node:stream";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNasServer } from "../../../server/app";
import type { LibraryIndex } from "../../../server/types";

let tempDir: string;
let dataDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "nas-app-library-"));
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nas-app-data-"));
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe("createNasServer", () => {
  it("serves health, indexed works, assets, range media, and HLS manifests", async () => {
    const workDir = path.join(tempDir, "RJ01000001");
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, "track.mp3"), "0123456789");
    await fs.writeFile(path.join(workDir, "cover.jpg"), "image");

    const server = createNasServer({ libraryRoot: tempDir, dataDir, publicBaseUrl: "http://127.0.0.1" });
    await listen(server, 0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const scan = await fetch(`${baseUrl}/api/admin/scan`, { method: "POST" });
      expect(scan.status).toBe(202);
      await waitFor(async () => {
        const summary = await fetchJson<{ workCount: number }>(`${baseUrl}/api/library/summary`);
        expect(summary.workCount).toBe(1);
      });

      const works = await fetchJson<{ items: Array<{ id: string; coverPath: string | null; mediaFiles: Array<{ id: string; url: string }> }> }>(
        `${baseUrl}/api/works`,
      );
      expect(works.items).toHaveLength(1);
      expect(works.items[0]?.id).toBe("dlsite:RJ01000001");
      expect(works.items[0]?.coverPath).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/assets\//);

      const asset = await fetch(works.items[0]!.coverPath!);
      expect(asset.status).toBe(200);
      await expect(asset.text()).resolves.toBe("image");

      const media = await fetch(works.items[0]!.mediaFiles[0]!.url, { headers: { Range: "bytes=1-3" } });
      expect(media.status).toBe(206);
      expect(media.headers.get("content-range")).toBe("bytes 1-3/10");
      await expect(media.text()).resolves.toBe("123");
      const head = await fetch(works.items[0]!.mediaFiles[0]!.url, { method: "HEAD", headers: { Range: "bytes=1-3" } });
      expect(head.status).toBe(206);
      expect(head.headers.get("content-length")).toBe("3");
      expect(head.headers.get("content-range")).toBe("bytes 1-3/10");
      expect(await head.text()).toBe("");

      const stream = await fetch(`${baseUrl}/api/stream/${encodeURIComponent(works.items[0]!.mediaFiles[0]!.id)}/master.m3u8`);
      expect(stream.status).toBe(200);
      const playlist = await stream.text();
      expect(playlist).toContain("#EXTM3U");
      expect(playlist).toContain("\n/api/media/");
      expect(playlist).not.toContain("http:");

      const streamCacheDir = path.join(dataDir, "cache", "hls", works.items[0]!.mediaFiles[0]!.id);
      await fs.mkdir(streamCacheDir, { recursive: true });
      await fs.writeFile(path.join(streamCacheDir, "segment-000.ts"), "segment");
      const segment = await fetch(`${baseUrl}/api/stream/${encodeURIComponent(works.items[0]!.mediaFiles[0]!.id)}/segment-000.ts`);
      expect(segment.status).toBe(200);
      expect(segment.headers.get("content-type")).toBe("video/mp2t");
      await expect(segment.text()).resolves.toBe("segment");
      const damaged = path.join(streamCacheDir, "master.m3u8");
      await fs.writeFile(damaged, "#EXTM3U\nhttp://previous.invalid/api/media/old\n");
      const regen = await fetch(stream.url);
      expect(await regen.text()).toBe(playlist);
    } finally {
      await close(server);
    }
  });

  it("keeps media requests inside the configured library root", async () => {
    const outsideFile = path.join(dataDir, "secret.mp3");
    await fs.writeFile(outsideFile, "secret");

    const server = createNasServer({ libraryRoot: tempDir, dataDir, publicBaseUrl: "http://127.0.0.1" });
    await listen(server, 0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const response = await fetch(`${baseUrl}/api/media/${encodeURIComponent("../secret.mp3")}`);
      expect(response.status).toBe(404);
      expect((await fetch(baseUrl + "/api/media/%zz")).status).toBe(400);
      const malformed = await new Promise<number | undefined>((resolve, reject) => {
        http.get(baseUrl + "/api/works", { headers: { Host: "bad:port" } }, reply => {
          reply.resume();
          resolve(reply.statusCode);
        }).on("error", reject);
      });
      expect(malformed).toBe(400);
    } finally {
      await close(server);
    }
  });

  it("closes media on client abort and survives late disk errors on both file routes", async () => {
    await fs.writeFile(path.join(tempDir, "track.flac"), "0123456789");
    const cover = path.join(dataDir, "cover.jpg");
    await fs.writeFile(cover, "0123456789");
    const server = createNasServer({ libraryRoot: tempDir, dataDir, getVoiceComicCoverPath: async () => cover });
    await listen(server, 0);
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const create = vi.spyOn(streams, "createReadStream");
    try {
      await fetch(base + "/api/admin/scan", { method: "POST" });
      await waitFor(async () => expect((await fetchJson<{workCount: number}>(base + "/api/library/summary")).workCount).toBe(1));
      const works = await fetchJson<{items: {mediaFiles: {url: string}[]}[]}>(base + "/api/works");
      const media = works.items[0]!.mediaFiles[0]!.url;
      const cached = base + "/api/voice-comic/covers/RJ123456";
      const head = await fetch(media, { method: "HEAD" });
      expect(head.headers.get("content-type")).toBe("audio/flac");
      expect((await fetch(cached, { method: "HEAD" })).status).toBe(200);
      expect(create).not.toHaveBeenCalled();

      for (const url of [media, cached]) {
        for (const abort of [true, false]) {
          const input = new PassThrough();
          create.mockReturnValueOnce(input as unknown as streams.ReadStream);
          input.write("0");
          const response = await fetch(url);
          expect(response.status).toBe(200);
          if (abort) await response.body!.cancel();
          else {
            input.destroy(new Error("synthetic read failure"));
            await expect(response.text()).rejects.toThrow();
          }
          await waitFor(async () => expect(input.destroyed).toBe(true));
          expect((await fetch(base + "/health")).status).toBe(200);
        }
      }
      expect(await (await fetch(media)).text()).toBe("0123456789");
    } finally {
      create.mockRestore();
      await close(server);
    }
  });

  it("starts scans in the background and exposes scan status", async () => {
    let resolveScan: (index: LibraryIndex) => void = () => {};
    let markScanStarted: () => void = () => {};
    const scanStarted = new Promise<void>((resolve) => {
      markScanStarted = resolve;
    });
    const server = createNasServer({
      libraryRoot: tempDir,
      dataDir,
      publicBaseUrl: "http://127.0.0.1",
      scanMediaLibrary: async (rootPath) => {
        expect(rootPath).toBe(tempDir);
        markScanStarted();
        return new Promise<LibraryIndex>((scanResolve) => {
          resolveScan = scanResolve;
        });
      },
    });

    await listen(server, 0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const scan = await fetch(`${baseUrl}/api/admin/scan`, { method: "POST" });
      expect(scan.status).toBe(202);
      await expect(scan.json()).resolves.toMatchObject({ accepted: true });
      await scanStarted;

      const running = await fetchJson<{ running: boolean }>(`${baseUrl}/api/admin/scan/status`);
      expect(running.running).toBe(true);

      resolveScan({
        scannedAt: new Date().toISOString(),
        rootPath: tempDir,
        works: [],
      });

      await waitFor(async () => {
        const done = await fetchJson<{ running: boolean; lastCompletedAt: string | null }>(`${baseUrl}/api/admin/scan/status`);
        expect(done.running).toBe(false);
        expect(done.lastCompletedAt).toEqual(expect.any(String));
      });
    } finally {
      await close(server);
    }
  });
});

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  return (await response.json()) as T;
}

function listen(server: http.Server, port: number): Promise<void> {
  return new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

async function waitFor(assertion: () => Promise<void>): Promise<void> {
  const startedAt = Date.now();
  let lastError: unknown;
  while (Date.now() - startedAt < 1000) {
    try {
      await assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}
