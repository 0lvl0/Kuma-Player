// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceComicClient, type SavedVoiceComicConfig, type VoiceComicConfigStore } from "../../../../src/main/library/voiceComicClient";
import { VoiceComicCoverCache, VoiceComicCoverPassthroughError } from "../../../../src/main/library/voiceComicCoverCache";

const token = "fixture-voice-comic-token-12345678901234567890";
const serviceUrl = "http://127.0.0.1:8090";
const originalId = `voice-comic-file-${"a".repeat(64)}`;
const translatedId = `voice-comic-file-${"b".repeat(64)}`;
const encryption = {
  isEncryptionAvailable: vi.fn(() => true), getSelectedStorageBackend: vi.fn(() => "keychain"),
  encryptString: vi.fn((value: string) => createHash("sha256").update(value).digest()),
  decryptString: vi.fn((_value: Buffer) => token),
};
function rawWork() {
  return {
    id: "voice-comic:RJ01234567", externalId: "RJ01234567", rjCode: "RJ01234567", title: "RJ01234567", circle: "潮汐社",
    workKind: "folder", coverPath: "/api/voice-comic/covers/RJ01234567", rootPaths: ["/private/source"],
    mediaFiles: [originalId, translatedId].map((id, index) => ({
      id, type: "video", relativePath: `RJ01234567/${index === 0 ? "original" : "translated"}.mp4`, url: `/api/media/${id}`,
      streamUrl: `/api/stream/${id}/master.m3u8`,
    })),
    metadataJson: { work_name: "作品の原題", tags: ["日常"], created_at: "2026-11-07T12:34:56.000Z", debug: token,
      voiceComicEditions: { [originalId]: "original", [translatedId]: "translated" },
      voiceComicDurationsMs: { [originalId]: 100_000, [translatedId]: 100_000 } },
  };
}

function configStore() {
  let active: SavedVoiceComicConfig | null = null;
  const profiles = new Map<string, SavedVoiceComicConfig>();
  return {
    getConfig: () => active,
    getSaved: (url: string) => profiles.get(url) ?? null,
    otherServiceUrls: () => [...profiles.keys()].filter(url => url !== active?.serviceUrl),
    saveConfig(config: SavedVoiceComicConfig) {
      active = config;
      profiles.set(config.serviceUrl, config);
      return true;
    },
  } satisfies VoiceComicConfigStore;
}

let storage: ReturnType<typeof configStore>;
let folder: string;
let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;
let client: VoiceComicClient;
beforeEach(async () => {
  storage = configStore();
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "comic-client-"));
  encryption.isEncryptionAvailable.mockReturnValue(true); encryption.getSelectedStorageBackend.mockReturnValue("keychain");
  fetcher = vi.fn<typeof fetch>(async (input) => String(input).includes("/api/library/summary")
    ? Response.json({ libraryKind: "voice-comic-test" }) : Response.json({ items: [rawWork()], nextCursor: null }));
  client = new VoiceComicClient(storage, encryption, fetcher);
});
afterEach(async () => { vi.useRealTimers(); await fs.rm(folder, { recursive: true, force: true }); vi.restoreAllMocks(); });

async function configured() { await client.configureFromSettings({ serviceUrl, token }); return client.listWorks(); }
function jpeg(label: string) { return Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(label), Buffer.from([0xff, 0xd9])]); }
function coverCache() { return new VoiceComicCoverCache({ rootDir: path.join(folder, "covers"), validateImage: () => true }); }

describe("VoiceComicClient", () => {
  it("only commits encrypted credentials after verifying the independent service", async () => {
    await client.configureFromSettings({ serviceUrl, token });
    const saved = storage.getConfig()!;
    expect(saved.sourceId).toMatch(/^[a-f0-9-]{36}$/);
    expect(JSON.stringify(saved)).not.toContain(token);
    expect(client.config()).toEqual({ configured: true, sourceId: saved.sourceId, serviceUrl, hasToken: true });
    const request = fetcher.mock.calls[0]!;
    expect(request[0]).toBe(`${serviceUrl}/api/library/summary`);
    expect(new Headers(request[1]?.headers).get("authorization")).toBe(`Bearer ${token}`);
    expect(request[1]?.redirect).toBe("error");
  });

  it.each(["ftp://localhost", "http://comics.example.org", "https://example.test/comics?token=fixture", "http://user:pass@localhost"])("rejects an unsafe endpoint %s without issuing a request", async (url) => {
    await expect(client.configureFromSettings({ serviceUrl: url, token })).rejects.toThrow(/HTTPS/);
    expect(fetcher).not.toHaveBeenCalled(); expect(storage.getConfig()).toBeNull();
  });

  it("does not commit invalid credentials, foreign service kinds or insecure key storage", async () => {
    fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(client.configureFromSettings({ serviceUrl, token })).rejects.toThrow(/密钥无效/);
    expect(storage.getConfig()).toBeNull();
    fetcher.mockResolvedValueOnce(Response.json({ libraryKind: "kikoeru" }));
    await expect(client.configureFromSettings({ serviceUrl, token })).rejects.toThrow(/不是音声漫画/);
    expect(storage.getConfig()).toBeNull();
    encryption.getSelectedStorageBackend.mockReturnValue("basic_text");
    await expect(client.configureFromSettings({ serviceUrl, token })).rejects.toThrow(/系统安全存储/);
    expect(storage.getConfig()).toBeNull();
  });

  it("maps real IDs and edition keys into one source namespace, exposes no token or host paths, and restores saved config", async () => {
    const works = await configured(); const sourceId = storage.getConfig()!.sourceId; const work = works[0]!;
    expect(work.id).toBe(`voice-comic:${sourceId}:work:voice-comic:RJ01234567`);
    expect(work.rjCode).toBe("RJ01234567"); expect(work.metadataJson?.work_name).toBe("作品の原題");
    expect(work.metadataJson?.created_at).toBe("2026-11-07T12:34:56.000Z");
    expect(work.rootPaths).toEqual([]);
    expect(work.mediaFiles.every((media) => media.path === media.id && media.path.startsWith(`voice-comic:${sourceId}:media:`))).toBe(true);
    expect(work.mediaFiles[0]!.url).toBe(`voice-comic://media/${sourceId}/${originalId}`);
    expect(work.coverPath).toBe(`voice-comic://cover/${sourceId}/RJ01234567`);
    expect(work.mediaFiles.every((media) => media.streamUrl === null)).toBe(true);
    expect(work.metadataJson?.voiceComicEditions).toEqual({ [work.mediaFiles[0]!.id!]: "original", [work.mediaFiles[1]!.id!]: "translated" });
    expect(JSON.stringify(works)).not.toContain(token); expect(JSON.stringify(works)).not.toContain("/private/source");
    const reopened = new VoiceComicClient(storage, encryption, fetcher);
    expect(await reopened.listWorks()).toEqual(works);
  });

  it("loads every catalog page without starting a scan", async () => {
    await client.configureFromSettings({ serviceUrl, token });
    const second = { ...rawWork(), id: "voice-comic:RJ01234568", rjCode: "RJ01234568" };
    fetcher.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("summary")) return Response.json({ libraryKind: "voice-comic-test" });
      return Response.json(url.searchParams.has("cursor") ? { items: [second], nextCursor: null }
        : { items: [rawWork()], nextCursor: "voice-comic:RJ01234567" });
    });
    expect(await client.listWorks()).toHaveLength(2);
    expect(fetcher.mock.calls.every(([url, options]) => !String(url).includes("/scan") && !options?.method)).toBe(true);
  });

  it.each(["https://elsewhere.test/api/media/id", "/api/media/id?token=secret", "/api/media/%2e%2e", "/api/media/%252fprivate"])("rejects an unsafe media reference %s", async (url) => {
    await client.configureFromSettings({ serviceUrl, token });
    const work = rawWork(); work.mediaFiles[0]!.url = url;
    fetcher.mockResolvedValueOnce(Response.json({ libraryKind: "voice-comic-test" })).mockResolvedValueOnce(Response.json({ items: [work], nextCursor: null }));
    await expect(client.listWorks()).rejects.toThrow(/数据格式/);
    expect(fetcher.mock.calls.every(([url]) => String(url).startsWith(serviceUrl))).toBe(true);
  });

  it("serves protected ranges through opaque URLs, forwarding only allowed headers", async () => {
    const work = (await configured())[0]!;
    fetcher.mockResolvedValueOnce(new Response("234", { status: 206, headers: {
      "content-type": "video/mp4", "content-length": "3", "content-range": "bytes 2-4/10", "accept-ranges": "bytes",
      "set-cookie": "private", authorization: token, "x-secret": token,
    } }));
    const response = await client.respond(new Request(work.mediaFiles[0]!.url, { headers: { range: "bytes=2-4", "if-range": "fixture", cookie: "do-not-forward", authorization: "evil" } }));
    expect(response.status).toBe(206); expect(response.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(await response.text()).toBe("234"); expect([...response.headers.values()].join(" ")).not.toContain(token);
    expect(response.headers.has("set-cookie")).toBe(false);
    const headers = new Headers(fetcher.mock.calls.at(-1)![1]?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${token}`); expect(headers.get("cookie")).toBeNull();
    expect(headers.get("range")).toBe("bytes=2-4"); expect(headers.get("if-range")).toBe("fixture");
  });

  it("does not buffer a media stream and cancels upstream when the browser aborts", async () => {
    const work = (await configured())[0]!; let pulls = 0; const cancel = vi.fn(); let upstreamSignal: AbortSignal | null = null;
    fetcher.mockImplementationOnce(async (_input, init) => {
      upstreamSignal = init!.signal!;
      return new Response(new ReadableStream({ pull(output) { pulls += 1; output.enqueue(new Uint8Array([1, 2, 3])); }, cancel }, { highWaterMark: 0 }));
    });
    const controller = new AbortController();
    const response = await client.respond(new Request(work.mediaFiles[0]!.url, { signal: controller.signal }));
    expect(pulls).toBe(0);
    const reader = response.body!.getReader(); expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3])); expect(pulls).toBe(1);
    controller.abort();
    await expect(reader.read()).rejects.toThrow(/媒体读取失败/);
    expect((upstreamSignal as AbortSignal | null)?.aborted).toBe(true); expect(cancel).toHaveBeenCalledOnce();
  });

  it("invalidates stale resource scopes without sending credentials to a new source", async () => {
    const work = (await configured())[0]!;
    fetcher.mockResolvedValueOnce(new Response(new ReadableStream({ pull(output) { output.enqueue(new Uint8Array([1])); } }, { highWaterMark: 0 })));
    const response = await client.respond(new Request(work.mediaFiles[0]!.url));
    storage.saveConfig({ ...storage.getConfig()!, sourceId: "another-source" });
    await expect(response.body!.getReader().read()).rejects.toThrow(/媒体读取失败/);
    const calls = fetcher.mock.calls.length;
    expect((await client.respond(new Request(work.mediaFiles[0]!.url))).status).toBe(404);
    expect(fetcher).toHaveBeenCalledTimes(calls);
  });

  it("switches to an explicitly supplied service and credential only after verification, preserving proxy prefixes", async () => {
    const [work] = await configured();
    const previous = storage.getConfig();
    const nextUrl = "https://comics.example.org/reader";
    const nextToken = "replacement-fixture-".repeat(3);
    fetcher.mockClear();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(client.configureFromSettings({ serviceUrl: nextUrl, token: nextToken })).rejects.toThrow(/密钥/);
    expect(storage.getConfig()).toEqual(previous);
    await client.configureFromSettings({ serviceUrl: nextUrl, token: nextToken });
    expect(storage.getConfig()?.sourceId).not.toBe(previous?.sourceId);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(nextUrl + "/api/library/summary"));
    expect(fetcher.mock.calls.every(([, opts]) => new Headers(opts?.headers).get("authorization") === "Bearer " + nextToken)).toBe(true);
    fetcher.mockClear();
    expect((await client.respond(new Request(work!.mediaFiles[0]!.url))).status).toBe(404);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("切回保存的漫画来源复用原密钥和来源编号，不向陌生地址发送凭据", async () => {
    await configured();
    const before = storage.getConfig();
    const second = "https://reader.example.test/library";
    const next = await client.configureFromSettings({ serviceUrl: second, token: "second-".repeat(6) });
    expect(next.otherServiceUrls).toEqual([serviceUrl]);
    fetcher.mockClear();
    const reopened = new VoiceComicClient(storage, encryption, fetcher);
    await expect(reopened.configureFromSettings({ serviceUrl: second + "-other" })).rejects.toThrow("密钥");
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(reopened.configureFromSettings({ serviceUrl })).rejects.toThrow("密钥");
    expect(reopened.connection()).toEqual(next);
    expect(await reopened.configureFromSettings({ serviceUrl: serviceUrl + "/" })).toEqual({
      configured: true, needsSetup: false, serviceUrl, otherServiceUrls: [second],
    });
    expect(storage.getConfig()).toEqual(before);
  });

  it("handles scan availability advertised by the configured backend", async () => {
    await configured();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await client.getScanStatus()).toBeNull();
    const status = { running: true, lastStartedAt: "2026-01-01T12:00:00.000Z", lastCompletedAt: null, lastError: null };
    fetcher.mockResolvedValueOnce(Response.json({ accepted: true, status }));
    expect(await client.startScan()).toEqual({ accepted: true, status });
    expect(fetcher.mock.calls.at(-1)?.[1]?.method).toBe("POST");
    const emptyScan = { id: "b".repeat(32), workCount: 12 };
    fetcher.mockResolvedValueOnce(Response.json({ ...status, running: false, lastError: "/private", emptyScan }));
    const blocked = await client.getScanStatus();
    expect(blocked?.emptyScan).toEqual(emptyScan);
    expect(blocked?.lastError).not.toContain("/private");
    fetcher.mockResolvedValueOnce(Response.json({ accepted: true, status }));
    await client.startScan(emptyScan.id);
    expect(new Headers(fetcher.mock.calls.at(-1)?.[1]?.headers).get("x-kuma-confirm-empty")).toBe(emptyScan.id);
  });

  it("uses file revisions in resource URLs while preserving identities and rejecting arbitrary queries", async () => {
    await configured();
    const raw = rawWork();
    const read = async (version: string) => {
      const mediaFiles = raw.mediaFiles.map((file, index) => index ? file : { ...file, sizeBytes: 10, mediaVersion: version });
      fetcher.mockResolvedValueOnce(Response.json({ libraryKind: "voice-comic" }))
        .mockResolvedValueOnce(Response.json({ items: [{ ...raw, mediaFiles, coverPath: `/api/assets/${originalId}`, coverVersion: "c".repeat(24) }] }));
      return (await client.listWorks())[0]!;
    };
    const before = await read("d".repeat(24));
    const after = await read("f".repeat(24));
    expect(after.id).toBe(before.id);
    expect(after.mediaFiles[0]).toMatchObject({ path: before.mediaFiles[0].path, sizeBytes: 10 });
    expect(after.mediaFiles[0].url).not.toBe(before.mediaFiles[0].url);
    expect(after.mediaFiles[1]).toEqual(before.mediaFiles[1]);
    expect(after.coverPath).toMatch(/\?v=c{24}$/);
    const url = after.mediaFiles[0].url!;
    fetcher.mockResolvedValueOnce(new Response("0123456789"));
    expect(await (await client.respond(new Request(url))).text()).toBe("0123456789");
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe(`${serviceUrl}/api/media/${originalId}?v=${"f".repeat(24)}`);
    expect((await client.respond(new Request(url + "&secret=x"))).status).toBe(400);
  });

  it("reads complete covers from disk after reopening without a network request, even when ciphertext changes", async () => {
    const work = (await configured())[0]!; const image = jpeg("cover-one");
    const cachedClient = new VoiceComicClient(storage, encryption, fetcher, coverCache());
    fetcher.mockReset(); fetcher.mockResolvedValueOnce(new Response(image, { headers: { "content-type": "image/jpeg", "content-length": String(image.length) } }));
    const first = await cachedClient.respond(new Request(work.coverPath!, { headers: { range: "bytes=0-3", cookie: "private" } }));
    expect(first.status).toBe(200); expect(Buffer.from(await first.arrayBuffer())).toEqual(image);
    const headers = new Headers(fetcher.mock.calls[0]![1]?.headers);
    expect(headers.get("range")).toBeNull(); expect(headers.get("cookie")).toBeNull();
    expect(headers.get("authorization")).toBe(`Bearer ${token}`);
    storage.saveConfig({ ...storage.getConfig()!, encryptedToken: Buffer.from("new-ciphertext-for-the-same-token").toString("base64") });
    fetcher.mockReset(); fetcher.mockRejectedValue(new Error("offline"));
    const reopened = new VoiceComicClient(storage, encryption, fetcher, coverCache());
    const warm = await reopened.respond(new Request(work.coverPath!));
    expect(warm.status).toBe(200); expect(Buffer.from(await warm.arrayBuffer())).toEqual(image);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("never reuses a cover across credential scopes, even for the same source and resource", async () => {
    const work = (await configured())[0]!;
    const cachedClient = new VoiceComicClient(storage, encryption, fetcher, coverCache());
    fetcher.mockReset(); fetcher.mockResolvedValueOnce(new Response(jpeg("old-token-cover"), { headers: { "content-type": "image/jpeg" } }));
    const first = await cachedClient.respond(new Request(work.coverPath!));
    expect(first.status).toBe(200); await first.arrayBuffer();
    storage.saveConfig({ ...storage.getConfig()!, encryptedToken: Buffer.from("changed-token").toString("base64") });
    encryption.decryptString.mockReturnValueOnce(`${token}-changed`);
    fetcher.mockReset(); const changed = jpeg("new-token-cover");
    fetcher.mockResolvedValueOnce(new Response(changed, { headers: { "content-type": "image/jpeg" } }));
    const response = await new VoiceComicClient(storage, encryption, fetcher, coverCache()).respond(new Request(work.coverPath!));
    expect(Buffer.from(await response.arrayBuffer())).toEqual(changed); expect(fetcher).toHaveBeenCalledOnce();
    expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get("authorization")).toBe(`Bearer ${token}-changed`);
  });

  it("caches catalog cover assets while keeping video ranges on the streaming path", async () => {
    await client.configureFromSettings({ serviceUrl, token });
    const raw = rawWork(); raw.coverPath = `/api/assets/voice-comic-file-${"c".repeat(64)}`;
    const cache = coverCache(); const cached = vi.spyOn(cache, "getOrFetch");
    const cachedClient = new VoiceComicClient(storage, encryption, fetcher, cache);
    fetcher.mockResolvedValueOnce(Response.json({ libraryKind: "voice-comic-test" }))
      .mockResolvedValueOnce(Response.json({ items: [raw], nextCursor: null }));
    const work = (await cachedClient.listWorks())[0]!;
    fetcher.mockResolvedValueOnce(new Response(jpeg("local-cover"), { headers: { "content-type": "image/jpeg" } }));
    const cover = await cachedClient.respond(new Request(work.coverPath!));
    expect(cover.status).toBe(200); await cover.arrayBuffer();
    expect(cached).toHaveBeenCalledOnce(); cached.mockClear();
    fetcher.mockResolvedValueOnce(new Response("234", { status: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 2-4/10" } }));
    const video = await cachedClient.respond(new Request(work.mediaFiles[0]!.url, { headers: { range: "bytes=2-4" } }));
    expect(video.status).toBe(206); expect(await video.text()).toBe("234"); expect(cached).not.toHaveBeenCalled();
    expect(new Headers(fetcher.mock.calls.at(-1)![1]?.headers).get("range")).toBe("bytes=2-4");
  });

  it.each(["changed-source", "cancelled"])("does not expose uncached original covers after %s", async (reason) => {
    const work = (await configured())[0]!; const controller = new AbortController();
    const cache = { getOrFetch: vi.fn(async () => {
      if (reason === "changed-source") storage.saveConfig({ ...storage.getConfig()!, sourceId: "another-source" });
      else controller.abort();
      throw new VoiceComicCoverPassthroughError({ bytes: Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"), contentType: "image/gif" });
    }) };
    const response = await new VoiceComicClient(storage, encryption, fetcher, cache)
      .respond(new Request(work.coverPath!, { signal: controller.signal }));
    expect(response.status).toBe(200); await expect(response.arrayBuffer()).rejects.toThrow(/封面读取失败/);
  });

  it("clears the connection deadline after cover headers arrive instead of aborting a body still making progress", async () => {
    const work = (await configured())[0]!; const image = jpeg("slow-progressing-cover");
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const deadline = new AbortController(); setTimeout(() => deadline.abort(), milliseconds); return deadline.signal;
    });
    let upstreamSignal: AbortSignal | undefined;
    fetcher.mockImplementationOnce(async (_url, init) => {
      upstreamSignal = init!.signal!;
      return new Response(image, { headers: { "content-type": "image/jpeg" } });
    });
    const cache = { getOrFetch: vi.fn(async (_scope: string, _resource: string, load: (signal: AbortSignal) => Promise<Response>, signal: AbortSignal) => {
      const response = await load(signal);
      await vi.advanceTimersByTimeAsync(31_000);
      if (upstreamSignal!.aborted) throw new Error("cover connection deadline leaked into body");
      return { bytes: new Uint8Array(await response.arrayBuffer()), contentType: "image/jpeg" };
    }) };
    const response = await new VoiceComicClient(storage, encryption, fetcher, cache).respond(new Request(work.coverPath!));
    expect(response.status).toBe(200); expect(Buffer.from(await response.arrayBuffer())).toEqual(image);
    expect(upstreamSignal!.aborted).toBe(false);
  });

  it("still aborts a cover connection that never supplies response headers after 30 seconds", async () => {
    const work = (await configured())[0]!; vi.useFakeTimers(); let called = false;
    fetcher.mockImplementationOnce(async (_url, init) => {
      called = true;
      return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    });
    const cache = { getOrFetch: vi.fn(async (_scope: string, _resource: string, load: (signal: AbortSignal) => Promise<Response>, signal: AbortSignal) => {
      const response = await load(signal);
      return { bytes: new Uint8Array(await response.arrayBuffer()), contentType: "image/jpeg" };
    }) };
    let settled = false;
    const response = await new VoiceComicClient(storage, encryption, fetcher, cache).respond(new Request(work.coverPath!));
    const pending = response.arrayBuffer().catch((error) => { settled = true; throw error; });
    const failedBody = expect(pending).rejects.toThrow(/封面读取失败/);
    expect(called).toBe(true);
    await vi.advanceTimersByTimeAsync(29_999); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1); await failedBody;
  });

  it("returns a cancellable cover response before download headers and aborts without Request.signal propagation", async () => {
    const work = (await configured())[0]!; let upstreamSignal: AbortSignal | undefined;
    fetcher.mockReset(); fetcher.mockImplementationOnce(async (_url, init) => {
      upstreamSignal = init!.signal!;
      return new Promise((_resolve, reject) => upstreamSignal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    });
    const request = new Request(work.coverPath!);
    const response = await new VoiceComicClient(storage, encryption, fetcher, coverCache()).respond(request);
    expect(response.status).toBe(200); expect(response.body).not.toBeNull();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    await response.body!.cancel();
    await vi.waitFor(() => expect(upstreamSignal!.aborted).toBe(true));
    expect(request.signal.aborted).toBe(false);
    expect(await fs.readdir(path.join(folder, "covers"))).toEqual([]);
  });

  it("emits a validated cover as one complete chunk, never exposing partially downloaded pixels", async () => {
    const work = (await configured())[0]!; const image = jpeg("complete-cover-image");
    let output!: ReadableStreamDefaultController<Uint8Array>;
    fetcher.mockReset(); fetcher.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start(controller) { output = controller; } }),
      { headers: { "content-type": "image/jpeg" } }));
    const response = await new VoiceComicClient(storage, encryption, fetcher, coverCache()).respond(new Request(work.coverPath!));
    const reader = response.body!.getReader(); let delivered = false;
    const first = reader.read().then((value) => { delivered = true; return value; });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    output.enqueue(image.subarray(0, 5)); await new Promise((resolve) => setImmediate(resolve));
    expect(delivered).toBe(false);
    output.enqueue(image.subarray(5)); output.close();
    expect(Buffer.from((await first).value!)).toEqual(image); expect((await reader.read()).done).toBe(true);
  });

  it("cancels an active cover body and its subscription without writing a cache entry", async () => {
    const work = (await configured())[0]!; const cancelled = vi.fn(); let upstreamSignal: AbortSignal | undefined;
    fetcher.mockReset(); fetcher.mockImplementationOnce(async (_url, init) => {
      upstreamSignal = init!.signal!;
      return new Response(new ReadableStream<Uint8Array>({ cancel: cancelled }), { headers: { "content-type": "image/jpeg" } });
    });
    const response = await new VoiceComicClient(storage, encryption, fetcher, coverCache()).respond(new Request(work.coverPath!));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    await response.body!.cancel();
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
    expect(upstreamSignal!.aborted).toBe(true); expect(await fs.readdir(path.join(folder, "covers"))).toEqual([]);
  });

  it("keeps a shared cover download alive when only the list response is cancelled", async () => {
    const work = (await configured())[0]!; const image = jpeg("shared-cover");
    let output!: ReadableStreamDefaultController<Uint8Array>; let upstreamSignal: AbortSignal | undefined;
    fetcher.mockReset(); fetcher.mockImplementationOnce(async (_url, init) => {
      upstreamSignal = init!.signal!;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { output = controller; } }), { headers: { "content-type": "image/jpeg" } });
    });
    const cachedClient = new VoiceComicClient(storage, encryption, fetcher, coverCache());
    const list = await cachedClient.respond(new Request(work.coverPath!));
    const detail = await cachedClient.respond(new Request(work.coverPath!));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    await list.body!.cancel(); expect(upstreamSignal!.aborted).toBe(false);
    output.enqueue(image); output.close();
    expect(Buffer.from(await detail.arrayBuffer())).toEqual(image); expect(fetcher).toHaveBeenCalledOnce();
  });

  it("removes a cancelled queued cover response before it starts a NAS request", async () => {
    const work = (await configured())[0]!; const image = jpeg("active-cover");
    let output!: ReadableStreamDefaultController<Uint8Array>;
    fetcher.mockReset(); fetcher.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start(controller) { output = controller; } }),
      { headers: { "content-type": "image/jpeg" } }));
    const cache = new VoiceComicCoverCache({ rootDir: path.join(folder, "covers"), validateImage: () => true, maxConcurrentDownloads: 1 });
    const cachedClient = new VoiceComicClient(storage, encryption, fetcher, cache);
    const active = await cachedClient.respond(new Request(work.coverPath!));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    const queued = await cachedClient.respond(new Request(work.coverPath!.replace("RJ01234567", "RJ01234568")));
    await queued.body!.cancel(); output.enqueue(image); output.close();
    expect(Buffer.from(await active.arrayBuffer())).toEqual(image); expect(fetcher).toHaveBeenCalledOnce();
  });

  it("retains an accurate HEAD response for a cached cover", async () => {
    const work = (await configured())[0]!; const image = jpeg("head-cover");
    fetcher.mockReset(); fetcher.mockResolvedValueOnce(new Response(image, { headers: { "content-type": "image/jpeg" } }));
    const cachedClient = new VoiceComicClient(storage, encryption, fetcher, coverCache());
    await (await cachedClient.respond(new Request(work.coverPath!))).arrayBuffer(); fetcher.mockClear();
    const head = await cachedClient.respond(new Request(work.coverPath!, { method: "HEAD" }));
    expect(head.status).toBe(200); expect(head.body).toBeNull(); expect(head.headers.get("content-type")).toBe("image/jpeg");
    expect(head.headers.get("content-length")).toBe(String(image.length)); expect(fetcher).not.toHaveBeenCalled();
  });
});
