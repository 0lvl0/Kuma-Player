import { describe, expect, it, vi } from "vitest";
import { asmrPlaylistCacheKey, createAsmrPlaylistHandlers } from "../../../src/main/ipc/asmrPlaylistHandlers";
import type { AsmrPlaylistsSnapshot } from "../../../src/shared/asmrPlaylists";
import type { LibraryRootSummary } from "../../../src/shared/types";
import type { KikoeruAccountSummary } from "../../../src/shared/kikoeru";

const server = "https://api.asmr-200.com";
const payload = { rootId: 7, username: "listener" };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const snapshot: AsmrPlaylistsSnapshot = { username: "listener", syncedAt: "2026-11-01T00:00:00.000Z",
  playlists: [{ id: "old", name: "旧列表", description: null, workCount: 1, owned: true, liked: false }] };

function setup() {
  const root: LibraryRootSummary = { id: 7, type: "kikoeru", path: server, name: "ASMR", status: "available",
    workDirectoryDepth: 0, lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 0 };
  let accountList: KikoeruAccountSummary[] = [{ serverUrl: server, username: "listener", hasSavedPassword: true }];
  const data = new Map<string, unknown>();
  const settings = { get: <T,>(key: string) => (data.get(key) as T) ?? null,
    set: vi.fn((key: string, value: unknown) => { data.set(key, value); }) };
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/auth/me") return response({ user: { loggedIn: true, name: accountList[0]?.username } });
    if (url.pathname.endsWith("get-playlist-works")) return response({ works: [{ id: 42, title: "作品" }],
      pagination: { page: 1, pageSize: 48, totalCount: 1 } });
    const owned = url.searchParams.get("filterBy") === "owned";
    return response({ playlists: owned ? [{ id: "new", name: "新列表", works_count: 1 }] : [],
      pagination: { page: 1, pageSize: 96, totalCount: owned ? 1 : 0 } });
  });
  const ensureSession = vi.fn(async (_url: string) => {});
  const handlers = createAsmrPlaylistHandlers({ roots: { getById: (id) => id === root.id ? root : null },
    settings, accounts: () => accountList, fetchImpl, ensureSession, now: () => new Date("2026-11-05T01:00:00Z") });
  return { root, data, settings, fetchImpl, ensureSession, handlers, setAccounts: (value: KikoeruAccountSummary[]) => { accountList = value; } };
}

describe("ASMR playlist handlers", () => {
  it("reads only the selected saved account cache without using the network", () => {
    const { handlers, data, fetchImpl } = setup();
    data.set(asmrPlaylistCacheKey("listener"), snapshot);
    data.set(asmrPlaylistCacheKey("other"), { ...snapshot, username: "other" });
    expect(handlers.get(payload)).toEqual(snapshot);
    expect(() => handlers.get({ ...payload, username: "other" })).toThrow("先登录");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns an empty unsynced snapshot for a new account or malformed cache", () => {
    const { handlers, data } = setup();
    expect(handlers.get(payload)).toEqual({ username: "listener", playlists: [], syncedAt: null });
    data.set(asmrPlaylistCacheKey("listener"), { ...snapshot, username: "wrong" });
    expect(handlers.get(payload).playlists).toEqual([]);
  });

  it("renews the session and verifies identity before atomically saving a full snapshot", async () => {
    const { handlers, settings, fetchImpl, ensureSession } = setup();
    const result = await handlers.sync(payload);
    expect(ensureSession).toHaveBeenCalledExactlyOnceWith(`${server}/api/auth/me`);
    expect(fetchImpl.mock.calls[0][0]).toBe(`${server}/api/auth/me`);
    expect(result).toMatchObject({ username: "listener", syncedAt: "2026-11-05T01:00:00.000Z", playlists: [{ id: "new", owned: true }] });
    expect(settings.set).toHaveBeenCalledExactlyOnceWith(asmrPlaylistCacheKey("listener"), result);
  });

  it("shares metadata across official mirrors for the same saved identity", () => {
    const { handlers, data, root, setAccounts } = setup();
    data.set(asmrPlaylistCacheKey("listener"), snapshot);
    root.path = "https://api.asmr-100.com";
    setAccounts([{ username: "listener", serverUrl: root.path, hasSavedPassword: true }]);
    expect(handlers.get(payload)).toEqual(snapshot);
  });

  it("keeps the previous snapshot after authentication failure", async () => {
    const { handlers, data, settings, fetchImpl } = setup();
    data.set(asmrPlaylistCacheKey("listener"), snapshot);
    fetchImpl.mockResolvedValueOnce(response({ user: { loggedIn: false } }));
    await expect(handlers.sync(payload)).rejects.toMatchObject({ code: "auth_required" });
    expect(handlers.get(payload)).toEqual(snapshot);
    expect(settings.set).not.toHaveBeenCalled();
  });

  it("keeps the previous snapshot when one category or page fails", async () => {
    const { handlers, data, settings, fetchImpl } = setup();
    data.set(asmrPlaylistCacheKey("listener"), snapshot);
    fetchImpl.mockResolvedValueOnce(response({ user: { loggedIn: true, name: "listener" } }))
      .mockResolvedValueOnce(response({ playlists: [{ id: "new", name: "新列表", works_count: 1 }], pagination: { currentPage: 1, pageSize: 96, totalCount: 1 } }))
      .mockResolvedValueOnce(response({}, 503));
    await expect(handlers.sync(payload)).rejects.toMatchObject({ code: "offline" });
    expect(handlers.get(payload)).toEqual(snapshot);
    expect(settings.set).not.toHaveBeenCalled();
  });

  it("rejects NAS roots and removed roots before network access", async () => {
    const { handlers, root, fetchImpl } = setup();
    root.path = "https://my-nas.test";
    await expect(handlers.sync(payload)).rejects.toMatchObject({ code: "incompatible" });
    root.path = server;
    root.status = "removed";
    await expect(handlers.sync(payload)).rejects.toMatchObject({ code: "incompatible" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["account", "node"])("rejects a pending sync after the %s changes", async (change) => {
    const { handlers, root, fetchImpl, setAccounts, settings } = setup();
    fetchImpl.mockImplementationOnce(async () => {
      if (change === "account") setAccounts([{ username: "other", serverUrl: server, hasSavedPassword: true }]);
      else root.path = "https://api.asmr-100.com";
      return response({ user: { loggedIn: true, name: "listener" } });
    });
    await expect(handlers.sync(payload)).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(settings.set).not.toHaveBeenCalled();
  });

  it("maps works to the current source and checks identity on every operation", async () => {
    const { handlers, fetchImpl } = setup();
    const result = await handlers.works({ ...payload, playlistId: "new" });
    expect(result.items[0].id).toBe("kikoeru:root-7:42");
    expect(fetchImpl.mock.calls[0][0]).toBe(`${server}/api/auth/me`);
    expect(fetchImpl.mock.calls[1][0]).toContain("id=new&page=1&pageSize=48");
  });

  it("discards an older sync completion when a newer sync has already saved", async () => {
    const { handlers, fetchImpl, settings } = setup();
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const pending = new Promise<void>((resolve) => { started = resolve; });
    fetchImpl.mockImplementationOnce(async () => {
      started();
      await delayed;
      return response({ user: { loggedIn: true, name: "listener" } });
    });
    const older = handlers.sync(payload);
    await pending;
    const latest = await handlers.sync(payload);
    release();
    await expect(older).rejects.toThrow("更新的播放列表同步");
    expect(handlers.get(payload)).toEqual(latest);
    expect(settings.set).toHaveBeenCalledTimes(1);
  });

  it("rejects works that finish after the saved account changes", async () => {
    const { handlers, fetchImpl, setAccounts } = setup();
    fetchImpl.mockResolvedValueOnce(response({ user: { loggedIn: true, name: "listener" } }))
      .mockImplementationOnce(async () => {
        setAccounts([{ serverUrl: server, username: "other", hasSavedPassword: true }]);
        return response({ works: [{ id: 42 }], pagination: { currentPage: 1, pageSize: 48, totalCount: 1 } });
      });
    await expect(handlers.works({ ...payload, playlistId: "new" })).rejects.toMatchObject({ code: "auth_required" });
  });

  it("rejects path injection and oversized pagination before any request", async () => {
    const { handlers, fetchImpl } = setup();
    await expect(handlers.works({ ...payload, playlistId: "../other?x=1" })).rejects.toThrow();
    await expect(handlers.works({ ...payload, playlistId: "new", pageSize: 1000 })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("ASMR work memberships", () => {
  const work = { ...payload, workId: 42 };
  const change = { ...work, playlistId: "old", included: true };
  const auth = () => response({ user: { loggedIn: true, name: payload.username } });
  const choices = (exist: unknown, page = 1, totalCount = 1) => response({
    playlists: [{ id: page === 1 ? "old" : "other", name: page === 1 ? "__SYS_PLAYLIST_LIKED" : "通勤", works_count: exist ? "2" : 1, exist }],
    pagination: { page, pageSize: 1, totalCount },
  });

  it("reads every page of personal choices using the work ID and version 2", async () => {
    const { handlers, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(auth()).mockResolvedValueOnce(choices(1, 1, 2)).mockResolvedValueOnce(choices(0, 2, 2));
    expect(await handlers.memberships(work)).toEqual([
      { id: "old", name: "我喜欢的", workCount: 2, included: true },
      { id: "other", name: "通勤", workCount: 1, included: false },
    ]);
    const url = new URL(String(fetchImpl.mock.calls[2][0]));
    expect(url.pathname).toBe("/api/playlist/get-work-exist-status-in-my-playlists");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ workID: "42", version: "2", page: "2" });
  });

  it.each([true, false])("confirms included=%s by reading back before updating just the owned count", async (included) => {
    const { data, handlers, fetchImpl } = setup();
    data.set(asmrPlaylistCacheKey(payload.username), snapshot);
    fetchImpl.mockResolvedValueOnce(auth()).mockResolvedValueOnce(choices(!included))
      .mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(choices(included));
    const rows = await handlers.setMembership({ ...change, included });
    const action = included ? "add-works-to-playlist" : "remove-works-from-playlist";
    expect(fetchImpl.mock.calls[2]).toEqual([`${server}/api/playlist/${action}`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ id: "old", works: [42] }), credentials: "omit", redirect: "error",
      headers: expect.objectContaining({ "Content-Type": "application/json" }),
    })]);
    expect(rows[0].included).toBe(included);
    expect(handlers.get(payload)).toMatchObject({ syncedAt: snapshot.syncedAt, playlists: [{ workCount: included ? 2 : 1 }] });
  });

  it("preserves the server's numeric playlist ID in the JSON body", async () => {
    const { handlers, fetchImpl } = setup();
    const row = (exist: boolean) => response({ playlists: [{ id: 72, name: "试听", exist }],
      pagination: { page: 1, pageSize: 12, totalCount: 1 } });
    fetchImpl.mockResolvedValueOnce(auth()).mockResolvedValueOnce(row(false))
      .mockResolvedValueOnce(response({})).mockResolvedValueOnce(row(true));
    await handlers.setMembership({ ...change, playlistId: "72" });
    expect(JSON.parse(String(fetchImpl.mock.calls[2][1]?.body))).toEqual({ id: 72, works: [42] });
  });

  it("does not POST duplicates or allow arbitrary, malformed or other people's targets", async () => {
    const { handlers, fetchImpl } = setup();
    await expect(handlers.setMembership({ ...change, workId: -1 })).rejects.toThrow();
    await expect(handlers.setMembership({ ...change, playlistId: "/other" })).rejects.toThrow();
    await expect(handlers.setMembership({ ...change, username: "bob" })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
    fetchImpl.mockResolvedValueOnce(auth()).mockResolvedValueOnce(choices(true))
      .mockResolvedValueOnce(auth()).mockResolvedValueOnce(choices(false))
      .mockResolvedValueOnce(auth()).mockResolvedValueOnce(choices("false"));
    await handlers.setMembership(change);
    await expect(handlers.setMembership({ ...change, playlistId: "liked-only" })).rejects.toThrow("无法编辑");
    await expect(handlers.setMembership(change)).rejects.toThrow("格式无效");
    expect(fetchImpl.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("aborts before posting when the account changes during preflight", async () => {
    const { handlers, fetchImpl, setAccounts } = setup();
    fetchImpl.mockResolvedValueOnce(auth()).mockImplementationOnce(async () => {
      setAccounts([]);
      return choices(false);
    });
    await expect(handlers.setMembership(change)).rejects.toMatchObject({ code: "auth_required" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([200, 401, 503])("does not cache an unconfirmed change or replay a POST (HTTP %s)", async (status) => {
    const { handlers, fetchImpl, settings } = setup();
    fetchImpl.mockResolvedValueOnce(auth()).mockResolvedValueOnce(choices(false))
      .mockResolvedValueOnce(response({}, status)).mockResolvedValueOnce(choices(false));
    await expect(handlers.setMembership(change)).rejects.toThrow();
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(settings.set).not.toHaveBeenCalled();
  });
});
