import { describe, expect, it, vi } from "vitest";

import {
  fetchKikoeruTags,
  fetchKikoeruTracks,
  fetchKikoeruWork,
  fetchKikoeruWorks,
  fetchKikoeruWorksPage,
  KikoeruClientError,
  probeKikoeru,
} from "../../../../src/main/library/kikoeruClient";

describe("Kikoeru tag directory and combined search", () => {
  it("loads used tags across the library and keeps the proxy prefix", async () => {
    const fetchJson = vi.fn().mockResolvedValue([
      { id: "7", name: " 旅行 ", count: "8" }, { id: 8, name: "雨", count: 23 }, { id: 9, name: "空", count: 0 },
      { id: 7, name: "旅行" }, { id: 0, name: "无效" }, { id: 10, name: " " },
    ]);
    await expect(fetchKikoeruTags("http://192.168.0.2:8888/kikoeru", { fetchJson })).resolves.toEqual([
      { id: 8, name: "雨", count: 23 }, { id: 7, name: "旅行", count: 8 },
    ]);
    expect(fetchJson).toHaveBeenCalledExactlyOnceWith("http://192.168.0.2:8888/kikoeru/api/tags");
  });

  it("intersects exact tags before sorting, filtering subtitles and paginating", async () => {
    const fetchJson = vi.fn().mockResolvedValue({
      works: [{ id: 4 }], pagination: { currentPage: 2, pageSize: 12, totalCount: 13 },
    });
    const result = await fetchKikoeruWorksPage("http://192.168.0.2:8888", {
      tagIds: [7, 8], query: "雨 & 风", page: 2, sort: "rating", order: "desc", subtitle: "with",
    }, { fetchJson });
    const url = new URL(fetchJson.mock.calls[0][0]);
    expect(url.pathname).toBe("/api/search");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      page: "2", isAdvance: "1", lyric: "ai_local", order: "rate_average_2dp", sort: "desc",
    });
    expect(JSON.parse(url.searchParams.get("keyword")!)).toEqual([
      { t: 3, d: "7" }, { t: 3, d: "8" }, { t: 1, d: "雨 & 风" },
    ]);
    expect(result).toMatchObject({ currentPage: 2, totalCount: 13, totalPages: 2 });
  });
});

describe("ASMR.one compatibility", () => {
  const base = "https://api.asmr-200.com";
  const emptyPage = { works: [], pagination: { currentPage: 1, pageSize: 20, totalCount: 0 } };

  it("loads the public tag directory with its trailing slash and distinguishes translated names", async () => {
    const fetchJson = vi.fn().mockResolvedValue([
      { id: 56, name: "治愈", count: 500, i18n: { "zh-cn": { name: "治愈" }, "ja-jp": { name: "癒し" }, "en-us": { name: "Healing" } } },
      { id: 478, name: "短发", count: 40, i18n: { "ja-jp": { name: "短髪" } } },
      { id: 166, name: "短发", count: 274, i18n: { "ja-jp": { name: "ショートカット" } } },
    ]);
    await expect(fetchKikoeruTags("https://asmr.one", { fetchJson })).resolves.toEqual([
      { id: 56, name: "治愈", count: 500, aliases: ["癒し", "Healing"] },
      { id: 166, name: "短发 · ショートカット", originalName: "短发", searchName: "ショートカット", aliases: ["ショートカット"], count: 274 },
      { id: 478, name: "短发 · 短髪", originalName: "短发", searchName: "短髪", aliases: ["短髪"], count: 40 },
    ]);
    expect(fetchJson).toHaveBeenCalledExactlyOnceWith(`${base}/api/tags/`);
  });

  it("combines tag names with the search text in a single encoded path and preserves pagination", async () => {
    const fetchJson = vi.fn().mockResolvedValue(emptyPage);
    await fetchKikoeruWorksPage(base, {
      asmrTagNames: ["日常/生活", "ASMR"], query: " 雨 & 风 ", page: 2, sort: "rating", order: "desc", subtitle: "with",
    }, { fetchJson });
    const url = new URL(fetchJson.mock.calls[0][0]);
    expect(url.pathname).toBe(`/api/search/${encodeURIComponent("$tagw:日常/生活$ $tagw:ASMR$ 雨 & 风")}`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      page: "2", pageSize: "50", order: "rate_average_2dp", sort: "desc", subtitle: "1", includeTranslationWorks: "true",
    });
    await expect(fetchKikoeruWorksPage("http://192.168.0.2:8888", { asmrTagNames: ["ASMR"] }, { fetchJson })).rejects.toThrow();
    expect(fetchJson).toHaveBeenCalledOnce();
  });

  it("accepts directory, details and tracks that respond after ten seconds", async () => {
    vi.useFakeTimers();
    try {
      const delayed = (body: unknown) => ({
        fetchJson: () => new Promise((resolve) => { setTimeout(() => resolve(body), 11_000); }),
      });
      const requests = Promise.all([
        fetchKikoeruWorksPage(base, {}, delayed(emptyPage)),
        fetchKikoeruWork(base, 42, delayed({ id: 42, title: "测试作品" })),
        fetchKikoeruTracks(base, 42, "root-2", delayed([])),
      ]);
      await Promise.all([
        expect(requests).resolves.toMatchObject([{ items: [] }, { title: "测试作品" }, { mediaFiles: [] }]),
        vi.advanceTimersByTimeAsync(11_000),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["ASMR default", base, undefined, 25_000],
    ["NAS default", "http://192.168.0.2:8888", undefined, 10_000],
    ["explicit ASMR timeout", base, 4_000, 4_000],
  ] as const)("enforces the %s directory deadline", async (_label, serverUrl, timeoutMs, deadlineMs) => {
    vi.useFakeTimers();
    try {
      const rejected = vi.fn();
      void fetchKikoeruWorksPage(serverUrl, {}, { timeoutMs, fetchJson: () => new Promise(() => {}) }).catch(rejected);
      await vi.advanceTimersByTimeAsync(deadlineMs - 1);
      expect(rejected).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ name: "TimeoutError" }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("connects a website address to the API even when version requires login", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("OK"))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(probeKikoeru("https://asmr.one", { fetchImpl })).resolves.toMatchObject({ online: true });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([`${base}/api/health`, `${base}/api/version`]);
  });

  it("uses the site's search path, sort, subtitle filter and pagination", async () => {
    const fetchJson = vi.fn().mockResolvedValue(emptyPage);
    await fetchKikoeruWorksPage("https://asmr.one", {
      query: "雨 / ASMR?", page: 2, pageSize: 20, sort: "updated", order: "desc", subtitle: "with",
    }, { fetchJson });
    const url = new URL(fetchJson.mock.calls[0][0]);
    expect(url.origin).toBe(base);
    expect(url.pathname).toBe(`/api/search/${encodeURIComponent("雨 / ASMR?")}`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      page: "2", pageSize: "20", order: "create_date", sort: "desc", subtitle: "1", includeTranslationWorks: "true",
    });
  });

  it("preserves exact tag filtering and uses public rating sorting", async () => {
    const fetchJson = vi.fn().mockResolvedValue(emptyPage);
    await fetchKikoeruWorksPage(base, { tagId: 42, sort: "rating", subtitle: "all" }, { fetchJson });
    const url = new URL(fetchJson.mock.calls[0][0]);
    expect(url.pathname).toBe("/api/tags/42/works");
    expect(url.searchParams.get("order")).toBe("rate_average_2dp");
    expect(url.searchParams.get("subtitle")).toBe("0");
    expect(url.searchParams.has("lyric")).toBe(false);
  });

  it("rejects unsupported no-subtitle filtering instead of silently returning all works", async () => {
    const fetchJson = vi.fn();
    await expect(fetchKikoeruWorksPage(base, { subtitle: "without" }, { fetchJson })).rejects.toThrow("暂不支持");
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it("maps the public site's cover, RJ code, duration and subtitle metadata", async () => {
    const fetchJson = vi.fn().mockResolvedValue({
      works: [{ id: 42, title: "测试作品", source_id: "RJ00000042", duration: 12.5, has_subtitle: true,
        mainCoverUrl: `${base}/api/cover/42.jpg?type=main` }],
      pagination: { currentPage: 1, pageSize: 1, totalCount: 1 },
    });
    const result = await fetchKikoeruWorksPage("https://asmr.one", { sourceKey: "root-2" }, { fetchJson, token: "secret" });
    expect(result.items[0]).toMatchObject({
      id: "kikoeru:root-2:42", rjCode: "RJ00000042", hasSubtitles: true, rootPaths: [base],
      coverPath: `${base}/api/cover/42.jpg?type=main`, metadataJson: { totalDurationMs: 12500 },
    });
  });

  it("loads details and uses the site's cover fallback", async () => {
    const fetchJson = vi.fn().mockResolvedValue({ id: 42, title: "测试作品" });
    const work = await fetchKikoeruWork("https://asmr.one", 42, { fetchJson });
    expect(fetchJson).toHaveBeenCalledWith(`${base}/api/work/42`);
    expect(work.coverPath).toBe(`${base}/api/cover/42.jpg?type=main`);
  });

  it("loads v2 CDN media and API subtitles without putting credentials in their URLs", async () => {
    const streamUrl = "https://fast.kiko-play-niptan.one/media/stream/rain.wav";
    const downloadUrl = "https://large.kiko-play-niptan.one/media/download/rain.wav";
    const fetchJson = vi.fn().mockResolvedValue([
      { type: "audio", hash: "42/1", title: "rain.wav", duration: 10,
        mediaStreamUrl: streamUrl, mediaDownloadUrl: downloadUrl },
      { type: "text", hash: "42/2", title: "rain.wav.vtt", mediaStreamUrl: `${base}/api/media/stream/42/2` },
      { type: "image", hash: "42/3", title: "cover.png", mediaStreamUrl: "https://raw.kiko-play-niptan.one/media/stream/cover.png" },
      { type: "audio", hash: "42/4", title: "original.wav", mediaDownloadUrl: downloadUrl },
    ]);
    const result = await fetchKikoeruTracks("https://asmr.one", 42, "root-2", { fetchJson, token: "secret" });
    expect(fetchJson).toHaveBeenCalledWith(`${base}/api/tracks/42?v=2`);
    expect(result).toMatchObject({ audioCount: 2, imageCount: 1, hasSubtitles: true });
    expect(result.mediaFiles.filter((file) => file.type === "audio").map((file) => file.url)).toEqual([streamUrl, downloadUrl]);
    expect(result.mediaFiles[0].matchedSubtitle).toEqual(result.subtitleFiles[0]);
    for (const file of [...result.mediaFiles, ...result.subtitleFiles]) {
      expect(file.path).not.toContain("secret");
      expect(new URL(file.path).searchParams.has("token")).toBe(false);
    }
  });

  it.each(["https://attacker.example/a.wav", "https://raw.kiko-play-niptan.one.evil.example/a.wav", "http://raw.kiko-play-niptan.one/a.wav"])(
    "rejects untrusted ASMR resources: %s", async (mediaStreamUrl) => {
      await expect(fetchKikoeruTracks(base, 42, "root-2", {
        fetchJson: vi.fn().mockResolvedValue([{ type: "audio", hash: "42/1", title: "rain.wav", mediaStreamUrl }]),
      })).rejects.toMatchObject({ code: "unsafe_url" });
    },
  );
});

describe("probeKikoeru", () => {
  it("normalizes the frontend /works URL and reports the server version", async () => {
    const fetchJson = vi.fn()
      .mockResolvedValueOnce("OK")
      .mockResolvedValueOnce({ current: "0.6.14", ignored: true });

    await expect(probeKikoeru("http://192.168.0.2:8888/works", { fetchJson })).resolves.toEqual({
      version: "0.6.14",
      online: true,
      latencyMs: expect.any(Number),
    });
    expect(fetchJson.mock.calls).toEqual([
      ["http://192.168.0.2:8888/api/health"],
      ["http://192.168.0.2:8888/api/version"],
    ]);
  });

  it("reports network and timeout failures as offline", async () => {
    const networkFailure = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    await expect(probeKikoeru("http://192.168.0.2:8888", { fetchJson: networkFailure })).resolves.toEqual({
      version: null,
      online: false,
      latencyMs: expect.any(Number),
    });

    await expect(
      probeKikoeru("http://192.168.0.2:8888", {
        fetchJson: vi.fn(() => new Promise<never>(() => undefined)),
        timeoutMs: 5,
      }),
    ).resolves.toEqual({ version: null, online: false, latencyMs: expect.any(Number) });
  });

  it("preserves HTTP status and incompatible-response errors", async () => {
    const unavailableFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    await expect(probeKikoeru("http://192.168.0.2:8888", { fetchImpl: unavailableFetch })).rejects.toMatchObject({
      name: "KikoeruClientError",
      code: "http",
      status: 503,
    });

    const incompatibleFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ current: 614 }), {
        headers: { "Content-Type": "application/json" },
      }));
    await expect(
      probeKikoeru("http://192.168.0.2:8888", { fetchImpl: incompatibleFetch }),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("allows login to proceed if the health route also requires authentication", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
    await expect(probeKikoeru("https://library.example.test/kikoeru", { fetchImpl })).resolves.toMatchObject({ online: true });
  });

  it("does not misclassify an online server when only the version route requires auth", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("OK"))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));

    await expect(probeKikoeru("http://192.168.0.2:8888", { fetchImpl })).resolves.toEqual({
      version: null,
      online: true,
      latencyMs: expect.any(Number),
    });
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      "http://192.168.0.2:8888/api/health",
      "http://192.168.0.2:8888/api/version",
    ]);
  });

  it("falls back to the version route when an older server has no health endpoint", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: { current: "0.5.3" } }), {
        headers: { "Content-Type": "application/json" },
      }));

    await expect(probeKikoeru("http://192.168.0.2:8888", { fetchImpl })).resolves.toEqual({
      version: "0.5.3",
      online: true,
      latencyMs: expect.any(Number),
    });
  });

  it("accepts legacy string version responses", async () => {
    const fetchJson = vi.fn()
      .mockResolvedValueOnce("OK")
      .mockResolvedValueOnce("0.4.8");

    await expect(probeKikoeru("http://192.168.0.2:8888", { fetchJson })).resolves.toMatchObject({
      version: "0.4.8",
      online: true,
    });
  });

  it("honors an already-aborted caller signal without issuing a request", async () => {
    const controller = new AbortController();
    const fetchJson = vi.fn();
    controller.abort();

    await expect(
      probeKikoeru("http://192.168.0.2:8888", { fetchJson, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchJson).not.toHaveBeenCalled();
  });
});

describe("fetchKikoeruWorksPage", () => {
  it("maps one server page without requesting track trees or inventing an RJ code", async () => {
    const fetchJson = vi.fn().mockResolvedValue({
      works: [
        {
          id: 1653858,
          title: "NAS 音声作品",
          name: "サークルA",
          circle: { id: 1, name: "サークルA" },
          vas: [{ id: "va-1", name: "声優A" }],
          tags: [{ id: 2, name: "ASMR" }],
          lyric_status: "local",
          updated_at: "2026-07-04 14:46:50",
          memo: {
            duration: {
              "mp3/track01.mp3": 3.25,
              "video/bonus.mp4": 10,
            },
            totalDuration: 13.25,
          },
        },
      ],
      pagination: { currentPage: 2, pageSize: 50, totalCount: 1904 },
    });

    const result = await fetchKikoeruWorksPage(
      "http://192.168.0.2:8888/",
      { page: 2, pageSize: 50, sourceKey: "root-21" },
      { fetchJson },
    );

    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(fetchJson).toHaveBeenCalledWith("http://192.168.0.2:8888/api/works?page=2&pageSize=50");
    expect(result).toEqual({
      items: [
        expect.objectContaining({
          id: "kikoeru:root-21:1653858",
          sourceType: "kikoeru",
          externalId: "1653858",
          rjCode: null,
          title: "NAS 音声作品",
          creator: "サークルA",
          coverPath: "http://192.168.0.2:8888/api/cover/1653858",
          rootPaths: ["http://192.168.0.2:8888"],
          audioCount: 1,
          videoCount: 1,
          imageCount: 0,
          hasSubtitles: true,
          mediaFiles: [],
          subtitleFiles: [],
          metadataJson: expect.objectContaining({
            provider: "kikoeru",
            kikoeruWorkId: "1653858",
            voiceActors: ["声優A"],
            genres: ["ASMR"],
            totalDurationMs: 13250,
          }),
        }),
      ],
      currentPage: 2,
      pageSize: 50,
      totalCount: 1904,
      totalPages: 39,
    });
    expect(fetchJson.mock.calls.some(([url]) => String(url).includes("/api/tracks/"))).toBe(false);
  });

  it("uses the search endpoint and maps client-friendly sort and subtitle filters", async () => {
    const fetchJson = vi.fn().mockResolvedValue({
      works: [],
      pagination: { currentPage: 1, pageSize: 25, totalCount: 0 },
    });

    await fetchKikoeruWorksPage(
      "http://192.168.0.2:8888",
      {
        page: 1,
        pageSize: 25,
        query: " 声優 A ",
        sort: "rating",
        order: "desc",
        subtitle: "with",
        sourceKey: "root-1",
      },
      { fetchJson },
    );

    expect(fetchJson).toHaveBeenCalledWith(
      "http://192.168.0.2:8888/api/search/%E5%A3%B0%E5%84%AA%20A?page=1&pageSize=25&order=rate_average_2dp&sort=desc&lyric=ai_local",
    );
  });

  it("falls back to query-based search on forks that lack the stock route", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ works: [] }));
    await fetchKikoeruWorksPage("https://library.example.test/kikoeru", { query: "Rain" }, { fetchImpl });
    expect(fetchImpl.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/kikoeru/api/search/Rain", "/kikoeru/api/search",
    ]);
    expect(new URL(String(fetchImpl.mock.calls[1][0])).searchParams.get("keyword")).toBe("Rain");
  });

  it("uses the exact tag endpoint while preserving pagination, sort, and subtitle filters", async () => {
    const fetchJson = vi.fn().mockResolvedValue({
      works: [],
      pagination: { currentPage: 3, pageSize: 20, totalCount: 0 },
    });

    await fetchKikoeruWorksPage(
      "http://192.168.0.2:8888",
      {
        page: 3,
        pageSize: 20,
        tagId: 42,
        sort: "release",
        order: "asc",
        subtitle: "without",
        sourceKey: "root-1",
      },
      { fetchJson },
    );

    expect(fetchJson).toHaveBeenCalledWith(
      "http://192.168.0.2:8888/api/tags/42/works?page=3&pageSize=20&order=release&sort=asc&lyric=no",
    );
  });

  it("rejects invalid tag ids and ambiguous query-plus-tag requests before fetching", async () => {
    const fetchJson = vi.fn();

    await expect(
      fetchKikoeruWorksPage("http://192.168.0.2:8888", { tagId: 0, sourceKey: "root-1" }, { fetchJson }),
    ).rejects.toThrow("tagId 必须是正安全整数");
    await expect(
      fetchKikoeruWorksPage(
        "http://192.168.0.2:8888",
        { tagId: "42" as never, sourceKey: "root-1" },
        { fetchJson },
      ),
    ).rejects.toThrow("tagId 必须是正安全整数");
    await expect(
      fetchKikoeruWorksPage(
        "http://192.168.0.2:8888",
        { query: "ASMR", tagId: 42, sourceKey: "root-1" },
        { fetchJson },
      ),
    ).rejects.toThrow("query 与 tagId 不能同时使用");
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it.each([
    ["updated", "created_at"],
    ["release", "release"],
    ["rating", "rate_average_2dp"],
  ] as const)("maps the %s sort option to Kikoeru's accepted %s field", async (sort, upstreamField) => {
    const fetchJson = vi.fn().mockResolvedValue({
      works: [],
      pagination: { currentPage: 1, pageSize: 50, totalCount: 0 },
    });

    await fetchKikoeruWorksPage(
      "http://192.168.0.2:8888",
      { page: 1, pageSize: 50, sort, order: "desc", sourceKey: "root-1" },
      { fetchJson },
    );

    expect(fetchJson).toHaveBeenCalledWith(
      `http://192.168.0.2:8888/api/works?page=1&pageSize=50&order=${upstreamField}&sort=desc`,
    );
  });

  it("validates the Kikoeru response with Zod", async () => {
    await expect(
      fetchKikoeruWorksPage(
        "http://192.168.0.2:8888",
        { sourceKey: "root-1" },
        { fetchJson: vi.fn().mockResolvedValue({ works: [{ title: "missing id" }] }) },
      ),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("creates distinct work IDs for distinct Kikoeru sources", async () => {
    const response = {
      works: [{ id: 100001, title: "同一上游 ID" }],
      pagination: { currentPage: 1, pageSize: 50, totalCount: 1 },
    };
    const first = await fetchKikoeruWorksPage(
      "http://192.168.0.2:8888",
      { sourceKey: "root-1" },
      { fetchJson: vi.fn().mockResolvedValue(response) },
    );
    const second = await fetchKikoeruWorksPage(
      "http://192.168.0.2:8888",
      { sourceKey: "root-2" },
      { fetchJson: vi.fn().mockResolvedValue(response) },
    );

    expect(first.items[0].id).toBe("kikoeru:root-1:100001");
    expect(second.items[0].id).toBe("kikoeru:root-2:100001");
  });
});

describe("fetchKikoeruWork", () => {
  it("loads one work lazily and only accepts an explicit DLsite code", async () => {
    const fetchJson = vi.fn().mockResolvedValue({
      id: 42,
      title: "详情",
      product_id: "rj01000001",
    });

    await expect(
      fetchKikoeruWork("http://192.168.0.2:8888", 42, { sourceKey: "root-5", fetchJson }),
    ).resolves.toEqual(
      expect.objectContaining({
        id: "kikoeru:root-5:42",
        externalId: "RJ01000001",
        rjCode: "RJ01000001",
      }),
    );
    expect(fetchJson).toHaveBeenCalledWith("http://192.168.0.2:8888/api/work/42");
  });
});

describe("fetchKikoeruTracks", () => {
  it("maps bounded recursive tracks, durations, images, video and matching subtitles", async () => {
    const fetchJson = vi.fn().mockResolvedValue([
      {
        type: "folder",
        title: "本篇",
        children: [
          {
            type: "audio",
            hash: "42/0",
            title: "track01.mp3",
            duration: 3.255,
            mediaStreamUrl: "/api/media/stream/42/0",
            mediaDownloadUrl: "/api/media/download/42/0",
          },
          {
            type: "text",
            hash: "42/1",
            title: "track01.lrc",
            mediaDownloadUrl: "/api/media/download/42/1",
          },
          {
            type: "image",
            hash: "42/2",
            title: "cover.jpg",
            mediaStreamUrl: "/api/media/stream/42/2",
          },
          {
            type: "video",
            hash: "42/3",
            title: "bonus.mp4",
            duration: 8,
            mediaStreamUrl: "/api/media/stream/42/3",
          },
          {
            type: "text",
            hash: "42/4",
            title: "readme.txt",
            mediaStreamUrl: "/api/media/stream/42/4",
          },
        ],
      },
    ]);

    const result = await fetchKikoeruTracks("http://192.168.0.2:8888", 42, "root-21", {
      fetchJson,
      token: "jwt-token",
    });

    expect(fetchJson).toHaveBeenCalledWith("http://192.168.0.2:8888/api/tracks/42");
    expect(result).toMatchObject({
      audioCount: 1,
      imageCount: 1,
      videoCount: 1,
      hasSubtitles: true,
    });
    expect(result.subtitleFiles).toEqual([
      {
        id: "kikoeru:root-21:subtitle:42%2F1",
        path: "http://192.168.0.2:8888/api/media/download/42/1",
        relativePath: "本篇/track01.lrc",
        url: "http://192.168.0.2:8888/api/media/download/42/1",
      },
    ]);
    expect(result.mediaFiles).toEqual([
      expect.objectContaining({
        id: "kikoeru:root-21:media:42%2F0",
        type: "audio",
        relativePath: "本篇/track01.mp3",
        url: "http://192.168.0.2:8888/api/media/stream/42/0",
        durationMs: 3255,
        matchedSubtitle: result.subtitleFiles[0],
      }),
      expect.objectContaining({ type: "image", relativePath: "本篇/cover.jpg" }),
      expect.objectContaining({ type: "video", relativePath: "本篇/bonus.mp4", durationMs: 8000 }),
    ]);
  });

  it("matches a remote video's sidecar subtitles without adding credentials to media identity", async () => {
    const result = await fetchKikoeruTracks("https://kikoeru.example.test", 42, "root-21", {
      fetchJson: vi.fn().mockResolvedValue([
        { type: "audio", hash: "movie", title: "movie.mp4", mediaStreamUrl: "/api/media/stream/movie" },
        { type: "text", hash: "sub", title: "movie.srt", mediaDownloadUrl: "/api/media/download/sub" },
      ]),
    });
    expect(result.mediaFiles[0]).toMatchObject({
      type: "video", path: "https://kikoeru.example.test/api/media/stream/movie",
      matchedSubtitle: result.subtitleFiles[0],
    });
  });

  it("rejects media URLs outside the configured Kikoeru origin", async () => {
    await expect(
      fetchKikoeruTracks("http://192.168.0.2:8888", 42, "root-1", {
        fetchJson: vi.fn().mockResolvedValue([
          {
            type: "audio",
            hash: "42/0",
            title: "track.mp3",
            mediaStreamUrl: "https://attacker.example/audio.mp3",
          },
        ]),
      }),
    ).rejects.toMatchObject({ code: "unsafe_url" });
  });

  it("enforces recursive depth and total-node limits", async () => {
    const deepTree = [
      {
        type: "folder",
        title: "0",
        children: [
          {
            type: "folder",
            title: "1",
            children: [{ type: "folder", title: "2", children: [] }],
          },
        ],
      },
    ];
    await expect(
      fetchKikoeruTracks("http://192.168.0.2:8888", 42, "root-1", {
        fetchJson: vi.fn().mockResolvedValue(deepTree),
        maxTrackDepth: 1,
      }),
    ).rejects.toMatchObject({ code: "limit_exceeded" });

    await expect(
      fetchKikoeruTracks("http://192.168.0.2:8888", 42, "root-1", {
        fetchJson: vi.fn().mockResolvedValue([
          { type: "text", title: "1", hash: "1", mediaStreamUrl: "/1" },
          { type: "text", title: "2", hash: "2", mediaStreamUrl: "/2" },
        ]),
        maxTrackNodes: 1,
      }),
    ).rejects.toMatchObject({ code: "limit_exceeded" });
  });
});

describe("fetchKikoeruWorks compatibility export", () => {
  it("loads all pages without the former N+1 track requests", async () => {
    const fetchJson = vi.fn(async (url: string): Promise<unknown> => {
      const page = new URL(url).searchParams.get("page");
      return {
        works: [{ id: page === "1" ? 100001 : 100002, title: `第 ${page} 页` }],
        pagination: { currentPage: Number(page), pageSize: 1, totalCount: 2 },
      };
    });

    const works = await fetchKikoeruWorks("http://192.168.0.2:8888", { fetchJson, sourceKey: "root-9" });

    expect(works.map((work) => work.id)).toEqual(["kikoeru:root-9:100001", "kikoeru:root-9:100002"]);
    expect(fetchJson).toHaveBeenCalledTimes(2);
    expect(fetchJson.mock.calls.every(([url]) => !url.includes("/api/tracks/"))).toBe(true);
  });
});

describe("Kikoeru server URL validation", () => {
  it("rejects unsafe schemes and embedded credentials before issuing a request", async () => {
    await expect(probeKikoeru("file:///tmp/kikoeru")).rejects.toBeInstanceOf(KikoeruClientError);
    await expect(probeKikoeru("http://user:password@nas:8888")).rejects.toMatchObject({ code: "invalid_url" });
  });
});
