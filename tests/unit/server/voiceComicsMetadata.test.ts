import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createVoiceComicMetadataProvider, VOICE_COMIC_COVER_MAX_BYTES, VOICE_COMIC_METADATA_MAX_BYTES,
  type VoiceComicResourceOptions,
} from "../../../server/voiceComics/metadata";

const { curlMock } = vi.hoisted(() => ({ curlMock: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: curlMock, default: { execFile: curlMock } }));

const code = "RJ01000001";
const coverUrl = "https://img.dlsite.jp/modpub/images2/work/doujin/RJ01001000/RJ01000001_img_main.jpg";
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
let root: string;
let dataDir: string;

function product(overrides: Record<string, unknown> = {}) {
  return {
    product_id: code, workno: code, work_name: "架空漫画 第一话", product_name: "架空漫画 第一话",
    maker_name: "示例社团", genres: [{ id: 1, name: "示例标签", search_val: "1", name_base: "示例标签" }],
    image_main: { workno: code, type: "main", url: coverUrl, relative_url: coverUrl.split("img.dlsite.jp/")[1] },
    ...overrides,
  };
}

function apiBytes(item = product()): Buffer { return Buffer.from(JSON.stringify([item])); }

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-comic-metadata-"));
  dataDir = path.join(root, "data");
  curlMock.mockReset();
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe("voice comic DLsite metadata", () => {
  it("identifies cached covers from a short header without reading the full image", async () => {
    const provider = createVoiceComicMetadataProvider({ dataDir });
    const dir = path.join(dataDir, "voice-comic", "covers");
    const file = path.join(dir, code + ".jpg");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, Buffer.concat([jpeg, Buffer.alloc(256 * 1024)]));
    const read = vi.spyOn(fs, "readFile");
    try {
      expect(await provider.coverPath(code)).toBe(file);
      expect(read).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it("parses the verified product-array shape and caches only inside the independent data directory", async () => {
    const source = path.join(root, "source.mp4");
    await fs.writeFile(source, "source-unchanged");
    const fetchResource = vi.fn(async (url: string) => url.startsWith("https://www.dlsite.com/") ? apiBytes() : jpeg);
    const provider = createVoiceComicMetadataProvider({ dataDir, fetchResource });
    expect(await provider.enrich(code)).toEqual({
      product_id: code, work_name: "架空漫画 第一话", title: "架空漫画 第一话", circle: "示例社团", maker_name: "示例社团",
      tags: ["示例标签"], voiceComicCoverCode: code,
    });
    expect(await provider.coverPath(code)).toBe(path.join(dataDir, "voice-comic", "covers", `${code}.jpg`));
    expect(await fs.readdir(dataDir)).toEqual(["voice-comic"]);
    expect(await fs.readdir(path.join(dataDir, "voice-comic", "metadata"))).toEqual([`${code}.json`]);
    expect(await fs.readFile(source, "utf8")).toBe("source-unchanged");
    expect(fetchResource).toHaveBeenNthCalledWith(1, `https://www.dlsite.com/maniax/api/=/product.json?workno=${code}`, {
      maxBytes: VOICE_COMIC_METADATA_MAX_BYTES, timeoutMs: 20_000, proxyUrl: "",
    });
    expect(await provider.enrich(code)).toMatchObject({ voiceComicCoverCode: code });
    expect(fetchResource).toHaveBeenCalledTimes(2);
  });

  it.each([
    { image_main: coverUrl },
    { image_main: { url: coverUrl } },
    { image_main: { relative_url: "modpub/images2/work/doujin/RJ01001000/RJ01000001_img_main.jpg" } },
    { image_main: { path_short: "doujin/RJ01001000/RJ01000001_img_main.jpg" } },
    { image_main: null, work_image: "//img.dlsite.net/modpub/images2/work/doujin/RJ01001000/RJ01000001_img_main.jpg" },
  ])("accepts a verified string or nested image path shape %#", async (image) => {
    const fetchResource = vi.fn(async (url: string) => url.includes("product.json") ? apiBytes(product(image)) : jpeg);
    const provider = createVoiceComicMetadataProvider({ dataDir, fetchResource });
    expect(await provider.enrich(code)).toMatchObject({ voiceComicCoverCode: code });
    expect(await provider.coverPath(code)).not.toBeNull();
  });

  it("does not associate a different or internally conflicting product code with the requested work", async () => {
    const fetchResource = vi.fn(async () => apiBytes(product({ product_id: "RJ01000002" })));
    const provider = createVoiceComicMetadataProvider({ dataDir, fetchResource });
    expect(await provider.enrich(code)).toBeNull();
    expect(await provider.coverPath(code)).toBeNull();
    expect(fetchResource).toHaveBeenCalledTimes(1);
    fetchResource.mockResolvedValueOnce(Buffer.from(JSON.stringify([product({ product_id: "RJ01000002", workno: "RJ01000002" }), product()])));
    fetchResource.mockResolvedValueOnce(jpeg);
    expect(await provider.enrich(code)).toMatchObject({ product_id: code, voiceComicCoverCode: code });
  });

  it("does not permanently cache network failures and retries a missing cover independently", async () => {
    let coverAttempts = 0;
    const fetchResource = vi.fn(async (url: string) => {
      if (url.includes("product.json")) return apiBytes();
      if (++coverAttempts === 1) throw new Error("simulated temporary outage");
      return jpeg;
    });
    const provider = createVoiceComicMetadataProvider({ dataDir, fetchResource });
    expect(await provider.enrich(code)).not.toHaveProperty("voiceComicCoverCode");
    expect(await provider.coverPath(code)).toBeNull();
    expect(await provider.enrich(code)).toHaveProperty("voiceComicCoverCode", code);
    expect(coverAttempts).toBe(2);
    expect(fetchResource.mock.calls.filter(([url]) => url.includes("product.json"))).toHaveLength(1);
  });

  it("returns null on an initial API outage and retains valid old metadata during later failures", async () => {
    const fetchResource = vi.fn(async (): Promise<Buffer> => { throw new Error("simulated unavailable service"); });
    const provider = createVoiceComicMetadataProvider({ dataDir, fetchResource });
    expect(await provider.enrich(code)).toBeNull();
    fetchResource.mockResolvedValueOnce(apiBytes(product({ image_main: null })));
    expect(await provider.enrich(code)).toMatchObject({ title: "架空漫画 第一话" });
    const offline = createVoiceComicMetadataProvider({ dataDir, fetchResource });
    expect(await offline.enrich(code)).toMatchObject({ title: "架空漫画 第一话" });
    expect(await offline.coverPath(code)).toBeNull();
  });

  it("refreshes stale metadata but retains both old metadata and the cached cover if the network is down", async () => {
    const online = createVoiceComicMetadataProvider({ dataDir, fetchResource: async (url) => url.includes("product.json") ? apiBytes() : jpeg });
    await online.enrich(code);
    const filePath = path.join(dataDir, "voice-comic", "metadata", `${code}.json`);
    const cached = JSON.parse(await fs.readFile(filePath, "utf8"));
    await fs.writeFile(filePath, JSON.stringify({ ...cached, fetchedAt: 0 }));
    const fetchResource = vi.fn(async (): Promise<Buffer> => { throw new Error("simulated unavailable service"); });
    const offline = createVoiceComicMetadataProvider({ dataDir, fetchResource });
    expect(await offline.enrich(code)).toMatchObject({ title: "架空漫画 第一话", voiceComicCoverCode: code });
    expect(fetchResource).toHaveBeenCalledTimes(1);
  });

  it("rejects metadata cached under the wrong code instead of returning another work's title", async () => {
    const metadataDir = path.join(dataDir, "voice-comic", "metadata");
    await fs.mkdir(metadataDir, { recursive: true });
    await fs.writeFile(path.join(metadataDir, `${code}.json`), JSON.stringify({
      code, fetchedAt: Date.now(), metadata: { product_id: "RJ01000002", work_name: "另一个架空作品" }, coverUrl,
    }));
    const provider = createVoiceComicMetadataProvider({ dataDir, fetchResource: async () => { throw new Error("offline"); } });
    expect(await provider.enrich(code)).toBeNull();
  });

  it.each([
    "https://img.dlsite.jp.evil.invalid/cover.jpg",
    "http://img.dlsite.jp/cover.jpg",
    "https://www.dlsite.com/cover.jpg",
    "https://img.dlsite.jp:8443/cover.jpg",
    "https://example.invalid/cover.jpg",
  ])("never requests an untrusted image address %#", async (url) => {
    const fetchResource = vi.fn(async () => apiBytes(product({ image_main: { url } })));
    const provider = createVoiceComicMetadataProvider({ dataDir, fetchResource });
    expect(await provider.enrich(code)).toMatchObject({ title: "架空漫画 第一话" });
    expect(await provider.coverPath(code)).toBeNull();
    expect(fetchResource).toHaveBeenCalledTimes(1);
  });

  it("bounds metadata and image bodies even when the injected transport ignores its limit", async () => {
    const fetchResource = vi.fn(async (url: string) => url.includes("product.json") ? apiBytes() : Buffer.alloc(VOICE_COMIC_COVER_MAX_BYTES + 1));
    const provider = createVoiceComicMetadataProvider({ dataDir, fetchResource });
    expect(await provider.enrich(code)).not.toHaveProperty("voiceComicCoverCode");
    expect(await provider.coverPath(code)).toBeNull();
    const oversized = createVoiceComicMetadataProvider({ dataDir: path.join(root, "oversized"), fetchResource: async () => Buffer.alloc(VOICE_COMIC_METADATA_MAX_BYTES + 1) });
    expect(await oversized.enrich(code)).toBeNull();
  });

  it("does not mark an HTML error body as a successfully cached image", async () => {
    const fetchResource = vi.fn(async (url: string) => url.includes("product.json") ? apiBytes() : Buffer.from("<html>temporary error</html>"));
    const provider = createVoiceComicMetadataProvider({ dataDir, fetchResource });
    expect(await provider.enrich(code)).not.toHaveProperty("voiceComicCoverCode");
    expect(await provider.coverPath(code)).toBeNull();
  });

  it("rejects non-product codes before any filesystem or transport activity", async () => {
    const fetchResource = vi.fn(async () => apiBytes());
    const provider = createVoiceComicMetadataProvider({ dataDir, fetchResource });
    for (const value of ["CC12345678", "../RJ01000001", "RJ1", "RJ01000001/cover", " RJ01000001", "RJ01000001?x=1"]) {
      expect(await provider.enrich(value)).toBeNull();
      expect(await provider.coverPath(value)).toBeNull();
    }
    expect(fetchResource).not.toHaveBeenCalled();
    await expect(fs.lstat(dataDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses curl with an explicit proxy, HTTPS only, timeout and bounded output without following redirects", async () => {
    let argsSeen: string[] = [];
    let optionsSeen: Record<string, unknown> = {};
    curlMock.mockImplementation((_binary: string, args: string[], options: Record<string, unknown>, callback: (error: Error | null, stdout: Buffer) => void) => {
      argsSeen = args;
      optionsSeen = options;
      callback(null, Buffer.concat([apiBytes(product({ image_main: null })), Buffer.from("\n200")]));
      return {};
    });
    const provider = createVoiceComicMetadataProvider({ dataDir, curlPath: "/test/curl" });
    expect(await provider.enrich(code)).toMatchObject({ title: "架空漫画 第一话" });
    expect(curlMock.mock.calls[0]?.[0]).toBe("/test/curl");
    expect(argsSeen[0]).toBe("--disable");
    expect(argsSeen).toEqual(expect.arrayContaining(["--proxy", "", "--noproxy", "", "--proto", "=https", "--max-redirs", "0"]));
    expect(argsSeen).not.toContain("--location");
    expect(optionsSeen).toMatchObject({ timeout: 21_000, maxBuffer: VOICE_COMIC_METADATA_MAX_BYTES + 4 });
  });

  it("rejects a curl redirect response instead of accepting its body", async () => {
    curlMock.mockImplementation((_binary: string, _args: string[], _options: VoiceComicResourceOptions, callback: (error: Error | null, stdout: Buffer) => void) => {
      callback(null, Buffer.concat([apiBytes(), Buffer.from("\n302")]));
      return {};
    });
    const provider = createVoiceComicMetadataProvider({ dataDir });
    expect(await provider.enrich(code)).toBeNull();
  });
});
