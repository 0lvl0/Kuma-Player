import { describe, expect, it, vi } from "vitest";
import { fetchAsmrPlaylists, fetchAsmrPlaylistWorks, verifyAsmrAccount } from "../../../src/main/library/asmrPlaylists";
import { KikoeruIpcError } from "../../../src/main/ipc/kikoeruHandlers";

const server = "https://api.asmr-200.com";
const item = (id: string, name = id) => ({ id, name, works_count: 2 });
const page = (playlists: unknown[], currentPage = 1, totalCount = playlists.length, pageSize = 96,
  pageField: "currentPage" | "page" = "currentPage") =>
  ({ playlists, pagination: { [pageField]: currentPage, pageSize, totalCount } });
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("ASMR.one playlist API", () => {
  it.each(["currentPage", "page"] as const)("reads both categories across pages using %s, deduplicates memberships and translates reserved names", async (pageField) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(page([item("a", "__SYS_PLAYLIST_LIKED"), item("b")], 1, 3, 2, pageField)))
      .mockResolvedValueOnce(response(page([item("c", "__SYS_PLAYLIST_MARKED")], 2, 3, 2, pageField)))
      .mockResolvedValueOnce(response(page([item("a", "__SYS_PLAYLIST_LIKED"), { ...item("d"), works_count: "7", description: "说明" }], 1, 2, 96, pageField)));

    const result = await fetchAsmrPlaylists(server, { fetchImpl });

    expect(result).toEqual([
      { id: "a", name: "我喜欢的", description: null, workCount: 2, owned: true, liked: true },
      { id: "b", name: "b", description: null, workCount: 2, owned: true, liked: false },
      { id: "c", name: "我标记的", description: null, workCount: 2, owned: true, liked: false },
      { id: "d", name: "d", description: "说明", workCount: 7, owned: false, liked: true },
    ]);
    expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("filterBy")))
      .toEqual(["owned", "owned", "liked"]);
    expect(fetchImpl.mock.calls[1][0]).toContain("page=2");
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({ method: "GET", redirect: "error", credentials: "omit" });
      expect(init?.body).toBeUndefined();
    }
  });

  it.each(["currentPage", "page"] as const)("accepts an empty account with complete %s pagination", async (pageField) => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => response(page([], 1, 0, 96, pageField)));
    expect(await fetchAsmrPlaylists(server, { fetchImpl })).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    page([item("a")], 1, 2),
    page([], 1, 1),
    page([item("a"), item("a")], 1, 2),
    page([item("a")], 2, 1),
    { playlists: [], pagination: { currentPage: 1, pageSize: 96, totalCount: 100_000 } },
  ])("rejects incomplete, duplicate or malformed metadata instead of committing a partial sync", async (body) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response(body));
    await expect(fetchAsmrPlaylists(server, { fetchImpl })).rejects.toMatchObject({ code: "incompatible" });
  });

  it.each([
    page([item("b")], 2, 3, 1),
    page([], 2, 2, 2),
    page([item("a")], 2, 2, 1),
  ])("rejects changed counts, changed page sizes or duplicate last pages", async (secondPage) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(page([item("a")], 1, 2, 1)))
      .mockResolvedValueOnce(response(secondPage));
    await expect(fetchAsmrPlaylists(server, { fetchImpl })).rejects.toMatchObject({ code: "incompatible" });
  });

  it.each([
    {},
    { page: 0 },
    { page: -1 },
    { page: 1.5 },
    { page: "1" },
    { page: null },
    { page: 1, currentPage: 2 },
    { page: 2, currentPage: 1 },
    { page: 0, currentPage: 1 },
  ])("rejects missing, invalid or conflicting page fields in directory and work responses: %j", async (pageFields) => {
    const pagination = { ...pageFields, pageSize: 48, totalCount: 1 };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => response(
      new URL(String(input)).pathname.endsWith("get-playlist-works")
        ? { works: [{ id: 42, title: "测试作品" }], pagination }
        : { playlists: [item("a")], pagination },
    ));
    await expect(fetchAsmrPlaylists(server, { fetchImpl })).rejects.toMatchObject({ code: "incompatible" });
    await expect(fetchAsmrPlaylistWorks(server, { playlistId: "a", page: 1, pageSize: 48, sourceKey: "root-1" }, { fetchImpl }))
      .rejects.toMatchObject({ code: "incompatible" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    { user: { loggedIn: false } },
    { user: { loggedIn: true, name: "another" } },
    { user: { name: "listener" } },
  ])("rejects anonymous or mismatched identities despite HTTP 200", async (body) => {
    await expect(verifyAsmrAccount(server, "listener", { fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response(body)) }))
      .rejects.toMatchObject({ code: "auth_required" });
  });

  it("accepts the matching account without a numeric id and uses the ASMR API deadline", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      await expect(verifyAsmrAccount(server, "listener", {
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response({ user: { loggedIn: true, name: "listener" } })),
      })).resolves.toBeUndefined();
      expect(timeout).toHaveBeenCalledWith(25_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([401, 403])("classifies HTTP %i as authentication required", async (status) => {
    await expect(fetchAsmrPlaylists(server, { fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response({}, status)) }))
      .rejects.toMatchObject({ code: "auth_required" });
  });

  it("preserves a renewal authentication failure raised by the authorized fetch", async () => {
    const error = new KikoeruIpcError("auth_required", "请重新登录");
    await expect(fetchAsmrPlaylists(server, { fetchImpl: vi.fn<typeof fetch>().mockRejectedValue(error) })).rejects.toBe(error);
  });

  it("rejects other hosts before sending requests", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(fetchAsmrPlaylists("https://nas.test", { fetchImpl })).rejects.toMatchObject({ code: "incompatible" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["currentPage", "page"] as const)("maps playlist works with %s pagination to current source ids and public media addresses", async (pageField) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response({
      works: [{ id: 42, title: "测试作品", source_id: "RJ123456", duration: 120, has_subtitle: true,
        mainCoverUrl: "https://api.asmr-100.com/api/cover/42.jpg?type=main" }],
      pagination: { [pageField]: 2, pageSize: 48, totalCount: 49 },
    }));
    const result = await fetchAsmrPlaylistWorks(server, { playlistId: "list-id", page: 2, pageSize: 48, sourceKey: "root-7" }, { fetchImpl });
    expect(result).toMatchObject({ currentPage: 2, totalPages: 2, totalCount: 49,
      items: [{ id: "kikoeru:root-7:42", rootPaths: [server], title: "测试作品", hasSubtitles: true, mediaFiles: [] }] });
    expect(fetchImpl.mock.calls[0][0]).toBe(`${server}/api/playlist/get-playlist-works?id=list-id&page=2&pageSize=48`);
  });

  it("requires pagination for playlist works", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response({ works: [{ id: 1 }] }));
    await expect(fetchAsmrPlaylistWorks(server, { playlistId: "a", page: 1, pageSize: 48, sourceKey: "root-1" }, { fetchImpl }))
      .rejects.toMatchObject({ code: "incompatible" });
  });
});
