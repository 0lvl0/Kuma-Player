import { describe, expect, it, vi } from "vitest";
import { createVoiceComicTestClient, voiceComicTestPrefix, voiceComicTestResourceUrl } from "../../../src/renderer/voiceComicTestClient";

const idle = { running: false, lastStartedAt: null, lastCompletedAt: null, lastError: null };
const rawWork = (id = "work-1") => ({
  id, sourceType: "dlsite", externalId: "RJ01234567", rjCode: "RJ01234567", title: "RJ01234567",
  coverPath: "/api/voice-comic/covers/RJ01234567", creator: "测试社团",
  mediaFiles: [
    { id: `${id}-original`, type: "video", path: "a.mp4", relativePath: "日文原版/a.mp4", url: `/api/media/${id}-original`, streamUrl: "/api/stream/unused/master.m3u8" },
    { id: `${id}-translated`, type: "video", path: "b.mp4", relativePath: "汉化版/b_chn.mp4", url: `/api/media/${id}-translated` },
    { id: `${id}-unknown`, type: "video", path: "c.mp4", relativePath: "c_chn.mp4", url: `/api/media/${id}-unknown` },
  ],
  metadataJson: {
    created_at: "2026-11-07T12:34:56.000Z",
    work_name: "テスト作品の原名", voiceComicEditions: { [`${id}-original`]: "original", [`${id}-translated`]: "translated" },
    voiceComicDurationsMs: { [`${id}-translated`]: 180_000 },
  },
});

function mockBackend(route?: (path: string, init?: RequestInit) => unknown) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const path = String(input).slice(voiceComicTestPrefix.length);
    const override = route?.(path, init);
    const data = override ?? (path === "/api/library/summary" ? { libraryKind: "voice-comic" }
      : path === "/api/admin/scan/status" ? idle : { items: [rawWork()], nextCursor: null });
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  });
}

describe("voiceComicTestResourceUrl", () => {
  it.each(["/api/assets/cover-id", "/api/media/video-id", "/api/voice-comic/covers/RJ01234567"])("安全资源 %s 仅通过同源代理请求", (path) => {
    expect(voiceComicTestResourceUrl(path)).toBe(voiceComicTestPrefix + path);
  });
  it.each([
    "https://elsewhere.test/api/media/id", "//elsewhere.test/api/media/id", "data:video/mp4,secret", "javascript:alert(1)",
    "/api/media/id?token=secret", "/api/media/id#secret", "/api/media/%2e%2e", "/api/media/%2fetc", "/api/media/%252fetc",
    "/api/media/../private", "/api/media/a\\b", "/api/admin/scan", "/api/stream/id/master.m3u8", "/api/media/%00id",
  ])("拒绝外链、查询凭据及越界路径 %s", (path) => {
    expect(() => voiceComicTestResourceUrl(path)).toThrow(/媒体地址/);
  });
});

describe("voice comic test client", () => {
  it("按媒体版本刷新网页视频和本地封面，保留版本 ID 并忽略无效指纹", async () => {
    const raw = rawWork();
    const mediaFiles = raw.mediaFiles.map((file, index) => ({ ...file, mediaVersion: index === 0 ? "a".repeat(24) : "&secret=test" }));
    const fetcher = mockBackend((path) => path.startsWith("/api/works?")
      ? { items: [{ ...raw, mediaFiles, coverPath: "/api/assets/test", coverVersion: "b".repeat(24) }] } : undefined);
    const [work] = await createVoiceComicTestClient(fetcher).loadWorks();
    expect(work.coverUrl).toBe(`${voiceComicTestPrefix}/api/assets/test?v=${"b".repeat(24)}`);
    expect(work.versions[0]).toMatchObject({ id: raw.mediaFiles[0].id,
      mediaUrl: `${voiceComicTestPrefix}${raw.mediaFiles[0].url}?v=${"a".repeat(24)}` });
    expect(work.versions[1].mediaUrl).toBe(voiceComicTestPrefix + raw.mediaFiles[1].url);
  });

  it("旧服务未提供作品总数时仍可只读目录，不查询扫描状态", async () => {
    const fetcher = mockBackend();
    const works = await createVoiceComicTestClient(fetcher).loadWorks();
    expect(works.map((work) => work.id)).toEqual(["work-1"]);
    expect(works[0].addedAt).toBe("2026-11-07T12:34:56.000Z");
    expect(fetcher.mock.calls.map(([url, init]) => [String(url).slice(voiceComicTestPrefix.length), init?.method]))
      .toEqual([["/api/library/summary", "GET"], ["/api/works?limit=200", "GET"]]);
  });

  it("先验证测试资料库身份，读取全部分页并将未标汉化的版本归为日文原版", async () => {
    const fetcher = mockBackend((path) => {
      if (path === "/api/library/summary") return { libraryKind: "voice-comic-test", workCount: 2, fileCount: 6 };
      if (path.includes("cursor=")) return { items: [rawWork("work-2")], nextCursor: null };
      if (path.startsWith("/api/works?")) return { items: [rawWork()], nextCursor: "page 2/+" };
    });
    const result = await createVoiceComicTestClient(fetcher).loadLibrary();
    expect(String(fetcher.mock.calls[0][0])).toBe(`${voiceComicTestPrefix}/api/library/summary`);
    expect(fetcher.mock.calls.some(([url]) => String(url).includes("limit=200&cursor=page+2%2F%2B"))).toBe(true);
    expect(result.works).toHaveLength(2);
    expect(result.works[0]).toMatchObject({ title: "テスト作品の原名", code: "RJ01234567", coverUrl: `${voiceComicTestPrefix}/api/voice-comic/covers/RJ01234567` });
    expect(result.works[0].versions.map((version) => version.edition)).toEqual(["original", "translated", "original"]);
    expect(result.works[0].versions[1]).toMatchObject({ durationMs: 180_000, mediaUrl: `${voiceComicTestPrefix}/api/media/work-1-translated` });
    expect(fetcher.mock.calls.every(([, init]) => init?.credentials === "omit" && init.redirect === "error"
      && !(init.headers as Record<string, string>).Authorization)).toBe(true);
    expect(fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it.each([
    { name: "缺失", value: undefined, expected: "original" },
    { name: "旧 unknown", value: "unknown", expected: "original" },
    { name: "null", value: null, expected: "original" },
    { name: "非法文本", value: "invalid", expected: "original" },
    { name: "布尔值", value: true, expected: "original" },
    { name: "对象", value: {}, expected: "original" },
    { name: "明确原版", value: "original", expected: "original" },
    { name: "明确汉化", value: "translated", expected: "translated" },
  ])("$name 版本标记兼容为 $expected，不依赖重新扫描", async ({ value, expected }) => {
    const work = { ...rawWork(), metadataJson: { ...rawWork().metadataJson, voiceComicEditions: { "work-1-original": value } } };
    const fetcher = mockBackend((path) => path.startsWith("/api/works?") ? { items: [work], nextCursor: null } : undefined);
    const result = await createVoiceComicTestClient(fetcher).loadLibrary();
    expect(result.works[0].versions[0].edition).toBe(expected);
    expect(fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("错误服务身份阻止读取作品和发起扫描", async () => {
    const fetcher = mockBackend(() => ({ workCount: 20, libraryKind: "kikoeru" }));
    const client = createVoiceComicTestClient(fetcher);
    await expect(client.loadLibrary()).rejects.toThrow(/不是音声漫画/);
    await expect(client.startScan()).rejects.toThrow(/不是音声漫画/);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.every(([url]) => String(url).endsWith("/api/library/summary"))).toBe(true);
  });

  it("只有显式调用 startScan 才 POST，扫描错误文本不暴露服务端路径", async () => {
    const fetcher = mockBackend((path) => path === "/api/admin/scan"
      ? { accepted: true, status: { ...idle, running: true } }
      : path === "/api/admin/scan/status" ? { ...idle, lastError: "https://private.test/?token=secret /private/source" } : undefined);
    const client = createVoiceComicTestClient(fetcher);
    const library = await client.loadLibrary();
    expect(library.scanStatus.lastError).not.toMatch(/private|secret/);
    expect(fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    expect((await client.startScan()).status.running).toBe(true);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it.each([
    { name: "分页提前结束", workCount: 2, nextCursor: null },
    { name: "末页缺失游标", workCount: 2, nextCursor: undefined },
    { name: "空库在读取期间新增作品", workCount: 0, nextCursor: null },
  ])("$name 时作品总数与摘要不符，两个入口均拒绝替换整库", async ({ workCount, nextCursor }) => {
    const client = createVoiceComicTestClient(mockBackend((path) => {
      if (path === "/api/library/summary") return { libraryKind: "voice-comic", workCount };
      if (path.startsWith("/api/works?")) return { items: [rawWork()], nextCursor };
    }));
    await expect(client.loadWorks()).rejects.toThrow(/作品数量/);
    await expect(client.loadLibrary()).rejects.toThrow(/作品数量/);
  });

  it("清空索引后，摘要和分页都没有作品时可正常返回空库", async () => {
    const client = createVoiceComicTestClient(mockBackend((path) => path === "/api/library/summary"
      ? { libraryKind: "voice-comic", workCount: 0 } : { items: [], nextCursor: null }));
    await expect(client.loadWorks()).resolves.toEqual([]);
  });

  it("重复分页游标或作品编号会失败，不把部分目录当成完整资料库", async () => {
    const repeatedCursor = mockBackend((path) => path.startsWith("/api/works?")
      ? { items: [rawWork(path.includes("cursor=") ? "work-2" : "work-1")], nextCursor: "same" } : undefined);
    await expect(createVoiceComicTestClient(repeatedCursor).loadLibrary()).rejects.toThrow(/分页信息异常/);
    const repeatedWork = mockBackend((path) => path.startsWith("/api/works?") ? { items: [rawWork()], nextCursor: "next" } : undefined);
    await expect(createVoiceComicTestClient(repeatedWork).loadLibrary()).rejects.toThrow(/分页结果重复/);
  });

  it("拒绝后端提供的外站封面或视频地址，且不会请求外站", async () => {
    const unsafe = { ...rawWork(), coverPath: "https://external.test/api/assets/id" };
    const fetcher = mockBackend((path) => path.startsWith("/api/works?") ? { items: [unsafe], nextCursor: null } : undefined);
    await expect(createVoiceComicTestClient(fetcher).loadLibrary()).rejects.toThrow(/媒体地址/);
    expect(fetcher.mock.calls.every(([url]) => String(url).startsWith(voiceComicTestPrefix))).toBe(true);
  });

  it("未配置或网络失败仅展示可理解的错误，不回显服务端信息", async () => {
    const unconfigured = vi.fn<typeof fetch>(async () => new Response('{"error":"test_backend_not_configured"}', { status: 503 }));
    await expect(createVoiceComicTestClient(unconfigured).loadLibrary()).rejects.toThrow(/尚未配置/);
    const failed = vi.fn<typeof fetch>(async () => { throw new Error("https://private.test/?token=secret"); });
    await expect(createVoiceComicTestClient(failed).loadLibrary()).rejects.toThrow("无法连接漫画服务，请确认服务已启动后重试。");
  });

  it("取消请求后保留 AbortError，不继续加载作品", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.signal?.aborted) throw new DOMException("cancelled", "AbortError");
      return new Response("{}");
    });
    await expect(createVoiceComicTestClient(fetcher).loadLibrary(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
