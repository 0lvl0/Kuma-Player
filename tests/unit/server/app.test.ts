import fs from "node:fs/promises";
import streams from "node:fs";
import { PassThrough } from "node:stream";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNasServer } from "../../../server/app";
import { scanMediaLibrary } from "../../../server/scanner";
import type { LibraryIndex } from "../../../server/types";
import { requestHead } from "./requestHead";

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
  it.each([undefined, "192.0.2.99"])("limits failures by socket for untrusted peers (configured proxy %s)", async trustedProxyIp => {
    const apiToken = "x".repeat(40);
    const server = createNasServer({ libraryRoot: tempDir, dataDir, apiToken, trustedProxyIp });
    await listen(server, 0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    const valid = () => fetch(base + "/api/works", { headers: { Authorization: `Bearer ${apiToken}` } });
    try {
      expect((await fetch(base + "/api/works")).status).toBe(401);
      expect((await valid()).status).toBe(200);
      for (let i = 0; i < 8; i++) {
        const response = await fetch(base + "/api/works", { headers: { "X-Forwarded-For": `192.0.2.${i + 1}` } });
        expect(response.status).toBe(401);
      }
      clock.mockReturnValue(11000);
      const blocked = await fetch(base + "/api/admin/scan", { method: "POST" });
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("retry-after")).toBe("50");
      expect((await valid()).status).toBe(429);
      expect((await fetch(base + "/health")).status).toBe(200);
      clock.mockReturnValue(61000);
      expect((await valid()).status).toBe(200);
    } finally {
      clock.mockRestore();
      await close(server);
    }
  });

  it("separates clients of a trusted proxy and shares the socket limit for ambiguous headers", async () => {
    const apiToken = "x".repeat(40);
    const server = createNasServer({ libraryRoot: tempDir, dataDir, apiToken, trustedProxyIp: "127.0.0.1" });
    await listen(server, 0);
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/works`;
    const get = (ip: string, valid = false) => fetch(url, { headers: {
      "X-Forwarded-For": ip, ...(valid && { Authorization: `Bearer ${apiToken}` }),
    } });
    try {
      for (let i = 0; i < 8; i++) expect((await get("2001:db8::1")).status).toBe(401);
      expect((await get("2001:db8:0:0::1", true)).status).toBe(429);
      expect((await get("192.0.2.2", true)).status).toBe(200);
      for (let i = 0; i < 8; i++) expect((await get(`192.0.2.${i + 1}, 192.0.2.3`)).status).toBe(401);
      expect((await fetch(url)).status).toBe(429);
      expect((await get("192.0.2.2", true)).status).toBe(200);
    } finally {
      await close(server);
    }
  });

  it("uses the configured public mount for resources and keeps scan paths on the server", async () => {
    await fs.writeFile(path.join(tempDir, "track.mp3"), "fixture");
    const publicBaseUrl = "https://media.example.org:8443/library/";
    let fail = false;
    const server = createNasServer({
      libraryRoot: tempDir, dataDir, publicBaseUrl,
      scanMediaLibrary: async root => {
        if (fail) throw new Error("cannot scan " + root);
        return scanMediaLibrary(root);
      },
    });
    await listen(server, 0);
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const scan = () => fetch(base + "/api/admin/scan", { method: "POST" });
      await scan();
      await waitFor(async () => {
        const summary = await fetchJson<{ workCount: number }>(base + "/api/library/summary");
        expect(summary.workCount).toBe(1);
      });
      const { items } = await fetchJson<{ items: { mediaFiles: { url: string; streamUrl: string }[] }[] }>(base + "/api/works");
      const track = items[0]!.mediaFiles[0]!;
      expect(track.url.startsWith(publicBaseUrl + "api/media/")).toBe(true);
      expect(track.streamUrl.startsWith(publicBaseUrl + "api/stream/")).toBe(true);
      // A reverse proxy strips /library/ before passing requests to the service.
      const upstream = (url: string) => url.replace(publicBaseUrl, base + "/");
      const playlist = await (await fetch(upstream(track.streamUrl))).text();
      expect(playlist).toContain("\n" + new URL(track.url).pathname + "\n");
      const range = await fetch(upstream(track.url), { headers: { Range: "bytes=1-3" } });
      expect(range.status).toBe(206);
      expect(await range.text()).toBe("ixt");
      fail = true;
      await scan();
      await waitFor(async () => {
        const status = await fetchJson<{ lastError: string }>(base + "/api/admin/scan/status");
        expect(status.lastError).toContain("原索引已保留");
        expect(status.lastError).not.toContain(tempDir);
      });
    } finally {
      log.mockRestore();
      await close(server);
    }
  });

  it.each([undefined, "http://127.0.0.1"])("serves relative assets, range media and HLS for the default or legacy base (%s)", async publicBaseUrl => {
    // A title beginning with an ellipsis is still an ordinary child of the library.
    const workDir = path.join(tempDir, "... RJ01000001");
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, "track.mp3"), "0123456789");
    await fs.writeFile(path.join(workDir, "cover.jpg"), "image");

    const server = createNasServer({ libraryRoot: tempDir, dataDir, publicBaseUrl });
    await listen(server, 0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const scan = await fetch(`${baseUrl}/api/admin/scan`, { method: "POST" });
      expect(scan.status).toBe(202);
      await waitFor(async () => {
        const summary = await fetchJson<{ workCount: number }>(`${baseUrl}/api/library/summary`);
        expect(summary.workCount).toBe(1);
      });

      const works = await fetchJson<{ items: Array<{ id: string; rootPaths: string[]; coverPath: string | null; mediaFiles: Array<{ id: string; url: string }> }> }>(
        `${baseUrl}/api/works`,
      );
      expect(works.items).toHaveLength(1);
      expect(works.items[0]?.id).toBe("dlsite:RJ01000001");
      expect(works.items[0]?.rootPaths).toEqual([]);
      expect(works.items[0]?.coverPath).toMatch(/^\/api\/assets\//);
      const detail = await fetchJson(`${baseUrl}/api/works/${encodeURIComponent(works.items[0]!.id)}`);
      expect(detail).toEqual(works.items[0]);

      const asset = await fetch(baseUrl + works.items[0]!.coverPath!);
      expect(asset.status).toBe(200);
      await expect(asset.text()).resolves.toBe("image");

      const mediaUrl = baseUrl + works.items[0]!.mediaFiles[0]!.url;
      const media = await fetch(mediaUrl, { headers: { Range: "bytes=1-3" } });
      expect(media.status).toBe(206);
      expect(media.headers.get("content-range")).toBe("bytes 1-3/10");
      await expect(media.text()).resolves.toBe("123");
      const head = await requestHead(mediaUrl, { Range: "bytes=1-3" });
      expect(head.status).toBe(206);
      expect(head.headers["content-length"]).toBe("3");
      expect(head.headers["content-range"]).toBe("bytes 1-3/10");
      expect(head.bytes).toBe(0);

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
      const media = base + works.items[0]!.mediaFiles[0]!.url;
      const cached = base + "/api/voice-comic/covers/RJ123456";
      const head = await requestHead(media);
      expect(head.headers["content-type"]).toBe("audio/flac");
      expect((await requestHead(cached)).status).toBe(200);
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
