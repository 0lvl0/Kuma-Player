// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { NasDownloadClient, normalizeNasDownloadServiceUrl, type NasDownloadStorage, type SavedNasDownloadConfig } from "../../../src/main/library/nasDownloadClient";
import { createNasInventory } from "../../../src/main/library/nasInventory";
import type { NasDownloadJob, NasDownloadStatus, NasDownloadPreview } from "../../../src/shared/nasDownload";

const status: NasDownloadStatus = {
  version: "1.0.0", proxyConfigured: true, proxyOnline: true, sourceOnline: true,
  kikoeruOnline: true, libraryWritable: true, freeBytes: 1_000_000, message: null,
};
const job: NasDownloadJob = {
  id: "job-42", workId: "RJ01234567", title: "作品", sourceUrl: "https://api.asmr-200.com", state: "queued",
  totalFiles: 0, completedFiles: 0, totalBytes: 0, downloadedBytes: 0, currentFile: null, error: null,
  destination: null, createdAt: "2026-11-05T00:00:00.000Z", updatedAt: "2026-11-05T00:00:00.000Z",
};

function setup() {
  let saved: SavedNasDownloadConfig | null = null;
  const storage: NasDownloadStorage = {
    get: () => saved,
    save: (value) => { saved = value; },
    clear: () => { saved = null; },
  };
  const encryption = {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => "keychain"),
    encryptString: vi.fn((value: string) => Buffer.from(`encrypted:${value}`)),
    decryptString: vi.fn((value: Buffer) => value.toString().replace(/^encrypted:/, "")),
  };
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(status));
  const client = new NasDownloadClient(storage, encryption, fetchImpl);
  const configure = () => client.configure({ serviceUrl: "http://192.168.1.2:8787", token: "secret-token" });
  return { storage, encryption, fetchImpl, client, configure };
}

describe("NAS download URL boundaries", () => {
  it.each([
    "http://127.0.0.1:8787", "http://127.10.0.1:8787", "http://[::1]:8787", "http://10.1.2.3",
    "http://[fc00::1]:8092", "http://[fdff:1234::1]:41810/download", "https://[fd00::2]",
    "http://172.16.0.1", "http://172.31.255.254", "http://192.168.1.2", "http://100.64.0.1", "http://100.127.255.254",
    "https://nas.example.com/download",
  ])("allows an explicit trusted service endpoint: %s", (url) => {
    expect(normalizeNasDownloadServiceUrl(`${url}/`)).toBe(url);
  });

  it.each([
    "http://8.8.8.8", "http://100.63.255.255", "http://100.128.0.1", "http://172.15.0.1", "http://172.32.0.1",
    "http://nas.example.com", "http://nas.local", "http://localhost", "http://169.254.169.254", "http://[2001:db8::1]",
    "http://[fbff::1]", "http://[fe00::1]", "http://[fe80::1]", "http://[fc0::1]", "http://fd00.example.org",
    "https://user:secret@nas.example.com", "https://nas.example.com?token=secret", "https://nas.example.com/#secret", "file:///tmp/service",
  ])("rejects a potentially exposed or credential-bearing endpoint: %s", (url) => {
    expect(() => normalizeNasDownloadServiceUrl(url)).toThrow();
  });
});

describe("NAS download credential boundaries", () => {
  it("returns only public config and persists encrypted credentials", () => {
    const { client, configure, encryption, storage } = setup();
    expect(client.config()).toEqual({ serviceUrl: "", hasToken: false });
    expect(configure()).toEqual({ serviceUrl: "http://192.168.1.2:8787", hasToken: true });
    expect(storage.get()?.encryptedToken).toBe(Buffer.from("encrypted:secret-token").toString("base64"));
    expect(encryption.decryptString).not.toHaveBeenCalled();
    expect(JSON.stringify(client.config())).not.toContain("secret-token");
  });

  it("keeps an existing token only for the identical normalized endpoint", async () => {
    const { client, configure, storage, fetchImpl } = setup();
    configure();
    const encryptedToken = storage.get()?.encryptedToken;
    client.configure({ serviceUrl: "http://192.168.1.2:8787/", token: "" });
    expect(storage.get()?.encryptedToken).toBe(encryptedToken);
    expect(client.configure({ serviceUrl: "https://other.example.com" }).hasToken).toBe(false);
    await expect(client.status()).rejects.toThrow("API 令牌");
    expect(fetchImpl).not.toHaveBeenCalled();
    client.configure({ serviceUrl: "" });
    expect(storage.get()).toBeNull();
  });

  it("fails closed when OS encryption is unavailable or insecure", async () => {
    const { client, encryption, configure, storage, fetchImpl } = setup();
    encryption.isEncryptionAvailable.mockReturnValue(false);
    expect(configure).toThrow("安全存储");
    expect(storage.get()).toBeNull();
    encryption.isEncryptionAvailable.mockReturnValue(true);
    encryption.getSelectedStorageBackend.mockReturnValue("basic_text");
    expect(configure).toThrow("安全存储");
    encryption.getSelectedStorageBackend.mockReturnValue("keychain");
    configure();
    encryption.decryptString.mockImplementation(() => { throw new Error("private OS diagnostics"); });
    await expect(client.status()).rejects.toThrow("请重新填写");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("preserves the previous installation until a replacement credential is verified, including races with disconnect", async () => {
    const { client, configure, storage, fetchImpl } = setup();
    configure();
    const previous = storage.get();
    const next = { serviceUrl: "https://download.example.org/proxy", token: "replacement-test" };
    await expect(client.configureVerified({ serviceUrl: next.serviceUrl })).rejects.toThrow(/API 令牌/);
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(client.configureVerified(next)).rejects.toThrow(/令牌无效/);
    expect(storage.get()).toEqual(previous);
    let finish!: (response: Response) => void;
    fetchImpl.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = client.configureVerified(next);
    await client.configureVerified({ serviceUrl: "" });
    finish(Response.json(status));
    await expect(pending).rejects.toThrow(/变更/);
    expect(storage.get()).toBeNull();
    expect(await client.configureVerified(next)).toMatchObject({ serviceUrl: next.serviceUrl, hasToken: true, status });
    expect(fetchImpl.mock.calls.at(-1)?.[0]).toBe(next.serviceUrl + "/api/status");
  });

  it("does not modify a saved configuration after malformed or unencryptable input", () => {
    const { client, configure, storage, encryption } = setup();
    configure();
    const before = storage.get();
    expect(() => client.configure({ serviceUrl: "https://other.example.com", token: "bad\r\ntoken" })).toThrow("格式无效");
    expect(storage.get()).toEqual(before);
    encryption.encryptString.mockImplementation(() => { throw new Error("secret-token native error"); });
    expect(() => client.configure({ serviceUrl: "https://other.example.com", token: "new-token" })).toThrow("无法加密");
    expect(storage.get()).toEqual(before);
  });
});

describe("NAS download requests", () => {
  it("uses a bounded authenticated request and strips fields outside the public schema", async () => {
    const { client, configure, fetchImpl } = setup();
    configure();
    fetchImpl.mockResolvedValue(Response.json({ ...status, token: "should-never-cross-ipc" }));
    expect(await client.status()).toEqual(status);
    expect(fetchImpl).toHaveBeenCalledWith("http://192.168.1.2:8787/api/status", expect.objectContaining({
      method: "GET", redirect: "error", signal: expect.any(AbortSignal),
      headers: expect.objectContaining({ Authorization: "Bearer secret-token" }),
    }));
  });

  it("validates enqueue input and never sends a work request to arbitrary source URLs", async () => {
    const { client, configure, fetchImpl } = setup();
    configure();
    expect(() => client.enqueue({ workId: "../../api/status", sourceUrl: "https://api.asmr-200.com" })).toThrow("RJ");
    expect(() => client.enqueue({ workId: job.workId, sourceUrl: "http://127.0.0.1" })).toThrow("来源");
    expect(() => client.retry({ jobId: "../status" })).toThrow("任务编号");
    expect(fetchImpl).not.toHaveBeenCalled();
    fetchImpl.mockResolvedValue(Response.json(job));
    expect(await client.enqueue({ workId: "rj01234567", sourceUrl: "https://asmr.one" })).toEqual(job);
    expect(fetchImpl).toHaveBeenCalledWith("http://192.168.1.2:8787/api/jobs", expect.objectContaining({
      method: "POST", body: JSON.stringify({ workId: job.workId, sourceUrl: "https://api.asmr-200.com" }),
    }));
  });

  it("accepts arrays for jobs and invokes the explicit pause/retry actions", async () => {
    const { client, configure, fetchImpl } = setup();
    configure();
    fetchImpl.mockResolvedValueOnce(Response.json([job]));
    expect(await client.jobs()).toEqual([job]);
    fetchImpl.mockResolvedValueOnce(Response.json({ ...job, state: "paused" }));
    expect((await client.pause({ jobId: job.id })).state).toBe("paused");
    expect(fetchImpl.mock.calls[1][0]).toBe("http://192.168.1.2:8787/api/jobs/job-42/pause");
    fetchImpl.mockResolvedValueOnce(Response.json(job));
    await client.retry({ jobId: job.id });
    expect(fetchImpl.mock.calls[2][0]).toBe("http://192.168.1.2:8787/api/jobs/job-42/retry");
  });

  it("preserves confirmed file counts while accepting legacy jobs and excluding private details", async () => {
    const { client, configure, fetchImpl } = setup();
    configure();
    const failed = { ...job, state: "failed", totalFiles: 3, completedFiles: 1, succeededFiles: 1, failedFiles: 1 };
    fetchImpl.mockResolvedValueOnce(Response.json([job, { ...failed, files: [{ path: "private" }] }]));
    expect(await client.jobs()).toEqual([job, failed]);
    for (const counts of [{ succeededFiles: -1 }, { failedFiles: 1.5 }, { failedFiles: "1" },
      { succeededFiles: null }, { succeededFiles: 3, failedFiles: 1 }]) {
      fetchImpl.mockResolvedValueOnce(Response.json([{ ...failed, ...counts }]));
      await expect(client.jobs()).rejects.toThrow("格式不兼容");
    }
  });

  it("rejects redirects without forwarding credentials or replaying writes", async () => {
    const { client, configure, fetchImpl } = setup();
    configure();
    fetchImpl.mockResolvedValue(new Response(null, { status: 302, headers: { Location: "https://other.example.com" } }));
    await expect(client.enqueue({ workId: job.workId, sourceUrl: job.sourceUrl })).rejects.toThrow("重定向");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("aborts a stalled request and reports uncertainty without retrying the write", async () => {
    const { storage, encryption, configure } = setup();
    configure();
    const fetchImpl = vi.fn<typeof fetch>((_url, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error("private transport detail")), { once: true });
    }));
    const client = new NasDownloadClient(storage, encryption, fetchImpl, 10);
    await expect(client.enqueue({ workId: job.workId, sourceUrl: job.sourceUrl })).rejects.toThrow("请求超时");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((fetchImpl.mock.calls[0][1]?.signal as AbortSignal).aborted).toBe(true);
  });

  it("rejects incompatible data and bounds the response body", async () => {
    const { client, configure, fetchImpl } = setup();
    configure();
    fetchImpl.mockResolvedValueOnce(Response.json({ ...status, freeBytes: -1 }));
    await expect(client.status()).rejects.toThrow("格式不兼容");
    fetchImpl.mockResolvedValueOnce(new Response("<html>unexpected server</html>"));
    await expect(client.status()).rejects.toThrow("有效 JSON");
    fetchImpl.mockResolvedValueOnce(new Response("x".repeat(8 * 1024 * 1024 + 1)));
    await expect(client.status()).rejects.toThrow("响应过大");
  });

  it("does not expose upstream error bodies, network errors, or diagnostic credentials", async () => {
    const { client, configure, fetchImpl } = setup();
    configure();
    fetchImpl.mockResolvedValueOnce(new Response("token=secret-token", { status: 401 }));
    await expect(client.status()).rejects.toThrow("API 令牌无效");
    fetchImpl.mockRejectedValueOnce(new Error("secret-token https://user:pass@proxy.test/?token=abc"));
    await expect(client.status()).rejects.toThrow("无法连接下载服务");
    fetchImpl.mockResolvedValueOnce(Response.json({ ...status, message: "secret-token Bearer upstream-secret https://user:pass@proxy.test/?token=abc" }));
    const result = await client.status();
    expect(result.message).toBe("[已隐藏] Bearer [已隐藏] https://proxy.test/");
  });
});

const preview: NasDownloadPreview = {
  workId: job.workId, title: "Neutral files", sourceUrl: job.sourceUrl, manifestId: "manifest-42",
  entries: [{ path: "Audio", type: "directory", size: null },
    { path: "Audio/track.wav", type: "file", size: 42 }, { path: "Cover.jpg", type: "file", size: 10 }],
  totalFiles: 2, totalBytes: 52, unknownSizeFiles: 0,
};

describe("NAS inventory and selected downloads", () => {
  const missing = { workId: job.workId, state: "missing", inLibrary: false, indexed: false, destination: null, job: null, message: null };
  const check = (download: Pick<NasDownloadClient, "inventory" | "config">) =>
    createNasInventory({ download, roots: { listNasInventoryRoots: () => [] }, fetchImpl: vi.fn() })({ workId: job.workId });

  it("recovers from one dropped inventory request without posting a job", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    fetchImpl.mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }))
      .mockResolvedValueOnce(Response.json(missing));
    expect(await check(client)).toEqual(missing);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(url).toBe("http://192.168.1.2:8787/api/inventory");
      expect(init?.body).toBe(JSON.stringify({ workId: job.workId }));
    }
  });

  it("stops after one retry, keeps inventory unknown and never replays a write", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    fetchImpl.mockImplementation(async () => new Response("secret-token", { status: 503 }));
    expect(await check(client)).toMatchObject({ state: "unknown", message: expect.stringContaining("503") });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(client.enqueue({ workId: job.workId, sourceUrl: job.sourceUrl })).rejects.toThrow("503");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("reports a read timeout without implying that a job was submitted", async () => {
    const { storage, encryption, configure } = setup(); configure();
    const fetchImpl = vi.fn<typeof fetch>((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("private")), { once: true });
    }));
    const result = await check(new NasDownloadClient(storage, encryption, fetchImpl, 10));
    expect(result.state).toBe("unknown");
    expect(result.message).toContain("超时");
    expect(result.message).not.toMatch(/提交|private/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][1]?.signal).not.toBe(fetchImpl.mock.calls[0][1]?.signal);
  });

  it.each([
    [401, "API 令牌"], [404, "下载服务不支持"], [200, "格式"], [503, "503"],
  ] as const)("does not retry HTTP %s with a permanent error or Retry-After", async (status, hint) => {
    const { client, configure, fetchImpl } = setup(); configure();
    fetchImpl.mockResolvedValue(Response.json({ error: "secret-token" }, {
      status, headers: status === 503 ? { "Retry-After": "120" } : {},
    }));
    const result = await check(client);
    expect(result.state).toBe("unknown");
    expect(result.message).toContain(hint);
    expect(result.message).not.toContain("secret-token");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([200, 502])("discards stale inventory and avoids retry after a configuration change (HTTP %s)", async (status) => {
    const { client, configure, fetchImpl } = setup(); configure();
    fetchImpl.mockImplementationOnce(async () => {
      client.configure({ serviceUrl: "http://192.168.1.3", token: "replacement" });
      return Response.json(missing, { status });
    });
    expect(await check(client)).toMatchObject({ state: "unknown", message: expect.stringContaining("变更") });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("hides raw exceptions from inventory adapters", async () => {
    const { client, configure } = setup(); configure();
    vi.spyOn(client, "inventory").mockRejectedValue(new Error("secret-token https://user:pass@test.invalid"));
    const result = await check(client);
    expect(result.state).toBe("unknown");
    expect(result.message).not.toMatch(/secret-token|user:pass/);
  });

  it.runIf(process.platform === "darwin")("points to local network settings on a macOS access denial", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    fetchImpl.mockRejectedValue(new TypeError("secret-token", { cause: { code: "EACCES" } }));
    const result = await check(client);
    expect(result.message).toContain("本地网络");
    expect(result.message).not.toContain("secret-token");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("normalizes inventory identifiers and strips private response fields including nested diagnostics", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    fetchImpl.mockResolvedValueOnce(Response.json({ workId: "rj1234567", state: "exists", inLibrary: true, indexed: false,
      destination: job.workId, job: { ...job, error: "secret-token Bearer hidden-value" }, message: null, private: "hidden" }));
    const result = await client.inventory({ workId: "RJ1234567" });
    expect(result.workId).toBe(job.workId);
    expect(result.job?.error).toBe("[已隐藏] Bearer [已隐藏]");
    expect(result).not.toHaveProperty("private");
    expect(fetchImpl.mock.calls[0][1]?.body).toBe(JSON.stringify({ workId: job.workId }));
  });

  it("rejects conflicting inventory evidence", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    fetchImpl.mockResolvedValueOnce(Response.json({ workId: job.workId, state: "missing", inLibrary: true, indexed: false,
      destination: null, job: null, message: null }));
    await expect(client.inventory({ workId: job.workId })).rejects.toThrow("不一致");
  });

  it("preserves occupied paths and rejects a missing result with a media warning", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    const occupied = { workId: job.workId, state: "unknown", inLibrary: null, indexed: false,
      destination: job.workId, mediaStatus: "placeholder", job: null, message: "请核对目录后重新检查。" };
    fetchImpl.mockResolvedValueOnce(Response.json(occupied));
    expect(await client.inventory({ workId: job.workId })).toEqual(occupied);
    fetchImpl.mockResolvedValueOnce(Response.json({ ...occupied, state: "missing", inLibrary: false, destination: null }));
    await expect(client.inventory({ workId: job.workId })).rejects.toThrow("不一致");
  });

  it("previews with a separate 60-second limit and forwards the exact selected file/directory paths", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      fetchImpl.mockResolvedValueOnce(Response.json(preview)).mockResolvedValueOnce(Response.json(job));
      expect(await client.preview({ workId: job.workId, sourceUrl: "https://asmr.one" })).toEqual(preview);
      expect(timeout).toHaveBeenCalledWith(60_000);
      await client.enqueue({ workId: "rj1234567", sourceUrl: job.sourceUrl, manifestId: preview.manifestId, selectedPaths: ["Audio", "Cover.jpg"] });
      expect(fetchImpl.mock.calls[1][1]?.body).toBe(JSON.stringify({ workId: job.workId, sourceUrl: job.sourceUrl,
        manifestId: preview.manifestId, selectedPaths: ["Audio", "Cover.jpg"] }));
    } finally { timeout.mockRestore(); }
  });

  it.each([10_001, 50_000])("accepts a preview and selection of %i entries", async (count) => {
    const { client, configure, fetchImpl } = setup(); configure();
    const source = { workId: job.workId, sourceUrl: job.sourceUrl };
    const entries = Array.from({ length: count }, (_, i) => ({ path: i + ".wav", type: "file", size: 1 }));
    fetchImpl.mockResolvedValueOnce(Response.json({ ...preview, entries, totalFiles: count, totalBytes: count }))
      .mockResolvedValueOnce(Response.json(job));
    const { manifestId } = await client.preview(source);
    const selectedPaths = entries.map((entry) => entry.path);
    await client.enqueue({ ...source, manifestId, selectedPaths });
    expect(JSON.parse(fetchImpl.mock.calls[1][1]?.body as string).selectedPaths).toHaveLength(count);
  });

  it("explains both client and server manifest limits without forwarding diagnostics or enqueuing", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    const source = { workId: job.workId, sourceUrl: job.sourceUrl };
    const entries = Array(50_001).fill(preview.entries[1]);
    fetchImpl.mockResolvedValueOnce(Response.json({ ...preview, entries }))
      .mockResolvedValueOnce(Response.json({ code: "manifest_limit", error: "irrelevant" }, { status: 400 }));
    await expect(client.preview(source)).rejects.toThrow("50000");
    await expect(client.preview(source)).rejects.toThrow("50000");
    expect(() => client.enqueue({ ...source, manifestId: preview.manifestId, selectedPaths: Array(50_001).fill("x") })).toThrow("50000");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("measures the selected path request as UTF-8 before sending a job", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    const source = { workId: job.workId, sourceUrl: job.sourceUrl };
    const entries = Array.from({ length: 10_000 }, (_, i) => ({ path: "音".repeat(40) + i, type: "file", size: 1 }));
    fetchImpl.mockResolvedValueOnce(Response.json({ ...preview, entries, totalFiles: entries.length }));
    const { manifestId } = await client.preview(source);
    await expect(client.enqueue({ ...source, manifestId, selectedPaths: entries.map((entry) => entry.path) })).rejects.toThrow("1 MiB");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([404, 405, 501])("reports upgrade for an old preview endpoint (HTTP %s) without creating a job", async (status) => {
    const { client, configure, fetchImpl } = setup(); configure();
    fetchImpl.mockResolvedValueOnce(new Response(null, { status }));
    await expect(client.preview({ workId: job.workId, sourceUrl: job.sourceUrl })).rejects.toThrow("升级");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][0])).toContain("/api/preview");
  });

  it("rejects unissued manifests, half selections and unsafe/unknown paths before submitting", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    const source = { workId: job.workId, sourceUrl: job.sourceUrl };
    expect(() => client.enqueue({ ...source, manifestId: "unknown", selectedPaths: ["Audio"] })).toThrow("预览已失效");
    expect(() => client.enqueue({ ...source, selectedPaths: ["Audio"] })).toThrow("同时");
    expect(() => client.enqueue({ ...source, manifestId: preview.manifestId })).toThrow("同时");
    expect(fetchImpl).not.toHaveBeenCalled();
    fetchImpl.mockResolvedValueOnce(Response.json(preview));
    await client.preview(source);
    for (const selectedPaths of [[], ["../outside"], ["C:\\private"], ["/absolute"], ["Audio", "Audio"], ["not-in-manifest"]]) {
      expect(() => client.enqueue({ ...source, manifestId: preview.manifestId, selectedPaths })).toThrow();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("invalidates previews when download configuration changes", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    fetchImpl.mockResolvedValueOnce(Response.json(preview));
    await client.preview({ workId: job.workId, sourceUrl: job.sourceUrl });
    client.configure({ serviceUrl: "http://192.168.1.3:8787", token: "new-token" });
    expect(() => client.enqueue({ workId: job.workId, sourceUrl: job.sourceUrl, manifestId: preview.manifestId, selectedPaths: ["Audio"] })).toThrow("预览已失效");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("accepts colons in Linux NAS filenames and preserves the selected path exactly", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    const colonPreview = { ...preview, entries: [
      { path: "Chapter 1: Intro", type: "directory", size: null },
      { path: "Chapter 1: Intro/01: Intro.mp3", type: "file", size: 42 },
    ], totalFiles: 1, totalBytes: 42, unknownSizeFiles: 0 };
    fetchImpl.mockResolvedValueOnce(Response.json(colonPreview)).mockResolvedValueOnce(Response.json(job));
    const source = { workId: job.workId, sourceUrl: job.sourceUrl };
    expect(await client.preview(source)).toEqual(colonPreview);
    await client.enqueue({ ...source, manifestId: preview.manifestId, selectedPaths: ["Chapter 1: Intro/01: Intro.mp3"] });
    expect(JSON.parse(fetchImpl.mock.calls[1][1]?.body as string)).toMatchObject({ selectedPaths: ["Chapter 1: Intro/01: Intro.mp3"] });
  });

  it("explains an existing-task scope conflict without retrying or broadening the request", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    fetchImpl.mockResolvedValueOnce(Response.json(preview)).mockResolvedValueOnce(new Response(null, { status: 409 }));
    const source = { workId: job.workId, sourceUrl: job.sourceUrl };
    await client.preview(source);
    await expect(client.enqueue({ ...source, manifestId: preview.manifestId, selectedPaths: ["Audio"] }))
      .rejects.toThrow("已有任务或下载范围发生冲突，请刷新任务并确认已有范围后重试");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchImpl.mock.calls[1][1]?.body as string).selectedPaths).toEqual(["Audio"]);
  });

  it("never trusts a preview for a different work or containing unsafe paths", async () => {
    const { client, configure, fetchImpl } = setup(); configure();
    fetchImpl.mockResolvedValueOnce(Response.json({ ...preview, workId: "RJ07654321" }))
      .mockResolvedValueOnce(Response.json({ ...preview, entries: [{ path: "../escape", type: "file", size: null }] }));
    const source = { workId: job.workId, sourceUrl: job.sourceUrl };
    await expect(client.preview(source)).rejects.toThrow("不一致");
    await expect(client.preview(source)).rejects.toThrow("不兼容");
    expect(() => client.enqueue({ ...source, manifestId: preview.manifestId, selectedPaths: ["Audio"] })).toThrow("预览已失效");
  });
});
