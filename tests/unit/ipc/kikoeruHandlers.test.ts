import { describe, expect, it, vi } from "vitest";
import type { LibraryRootSummary } from "../../../src/shared/types";
import {
  createKikoeruHandlers,
  getKikoeruErrorCode,
  type KikoeruWorksPageParams,
} from "../../../src/main/ipc/kikoeruHandlers";

function createRoot(overrides: Partial<LibraryRootSummary> = {}): LibraryRootSummary {
  return {
    id: 7,
    type: "kikoeru",
    path: "https://library.example.test:8080",
    name: "library.example.test:8080",
    workDirectoryDepth: 1,
    status: "available",
    lastScannedAt: null,
    lastSeenAt: null,
    lastError: null,
    workCount: 0,
    ...overrides,
  };
}

function createHarness(root = createRoot()) {
  let storedRoot = root;
  const roots = {
    switchKikoeruSource: vi.fn((path: string, name?: string) => {
      storedRoot = { ...storedRoot, id: storedRoot.id + 1, path, name: name ?? storedRoot.name };
      return storedRoot.id;
    }),
    updateKikoeruAddress: vi.fn((_rootId: number, path: string) => { storedRoot = { ...storedRoot, path }; }),
    upsertRoot: vi.fn((path: string, _type: "kikoeru", name?: string) => {
      storedRoot = { ...storedRoot, path, name: name ?? storedRoot.name };
      return storedRoot.id;
    }),
    getById: vi.fn((rootId: number) => rootId === storedRoot.id ? storedRoot : null),
    markAvailable: vi.fn(),
    markUnreachable: vi.fn(),
  };
  const probe = vi.fn(async () => ({ current: "0.6.14", online: true }));
  const listWorks = vi.fn(async (_url: string, params: KikoeruWorksPageParams) => ({
    items: [],
    currentPage: params.page,
    pageSize: params.pageSize,
    totalCount: 0,
    totalPages: 0,
  }));
  const getWork = vi.fn(async (_url: string, workId: string, sourceKey: string) => ({ workId, sourceKey }));
  const getTracks = vi.fn(async (_url: string, workId: string, sourceKey: string) => ({ workId, sourceKey }));
  const listTags = vi.fn(async () => [{ id: 7, name: "旅行" }]);
  const handlers = createKikoeruHandlers({ roots, probe, listWorks, listTags, getWork, getTracks });
  return { handlers, roots, probe, listWorks, listTags, getWork, getTracks };
}

describe("createKikoeruHandlers", () => {
  it("scopes the tag directory to a saved root and validates combined filters", async () => {
    const { handlers, listTags, listWorks } = createHarness();
    await expect(handlers.listTags({ rootId: 8 })).rejects.toMatchObject({ code: "incompatible" });
    await expect(handlers.listTags({ rootId: 7 })).resolves.toEqual([{ id: 7, name: "旅行" }]);
    expect(listTags).toHaveBeenCalledExactlyOnceWith("https://library.example.test:8080");
    for (const invalid of [{ tagIds: [] }, { tagIds: [1, -1] }, { tagId: 1, tagIds: [2] }, { tagIds: "2" }]) {
      await expect(handlers.listWorks({ rootId: 7, ...invalid } as never)).rejects.toMatchObject({ code: "incompatible" });
    }
    expect(listWorks).not.toHaveBeenCalled();
    await handlers.listWorks({ rootId: 7, tagIds: [7, 8, 7], query: " 雨 " });
    expect(listWorks).toHaveBeenCalledWith("https://library.example.test:8080",
      expect.objectContaining({ tagIds: [7, 8], query: "雨" }));
  });

  it("validates ASMR.one tag names independently from numeric filters", async () => {
    const { handlers, listWorks } = createHarness(createRoot({ path: "https://api.asmr-200.com" }));
    for (const asmrTagNames of [[], [2], [" "], ["a$tagw:b$"], "ASMR"]) {
      await expect(handlers.listWorks({ rootId: 7, asmrTagNames: asmrTagNames as never })).rejects.toMatchObject({ code: "incompatible" });
    }
    await expect(handlers.listWorks({ rootId: 7, tagIds: [1], asmrTagNames: ["ASMR"] })).rejects.toMatchObject({ code: "incompatible" });
    expect(listWorks).not.toHaveBeenCalled();
    await handlers.listWorks({ rootId: 7, asmrTagNames: ["治愈", " ASMR ", "治愈"], query: "雨" });
    expect(listWorks).toHaveBeenCalledWith("https://api.asmr-200.com",
      expect.objectContaining({ asmrTagNames: ["治愈", "ASMR"], query: "雨" }));
  });

  it("keeps NAS and ASMR records separate when switching providers", async () => {
    const harness = createHarness();
    const result = await harness.handlers.connect({ rootId: 7, serverUrl: "https://asmr.one" });
    expect(harness.roots.switchKikoeruSource).toHaveBeenCalledWith("https://api.asmr-200.com", "api.asmr-200.com");
    expect(harness.roots.updateKikoeruAddress).not.toHaveBeenCalled();
    expect(result.root.id).toBe(8);
    await harness.handlers.connect({ rootId: 8, serverUrl: "https://api.asmr-300.com" });
    expect(harness.roots.updateKikoeruAddress).toHaveBeenCalledWith(8, "https://api.asmr-300.com");
  });

  it("leaves the old source intact if an ASMR connection fails", async () => {
    const harness = createHarness();
    harness.probe.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(harness.handlers.connect({ rootId: 7, serverUrl: "https://asmr.one" })).rejects.toThrow();
    expect(harness.roots.switchKikoeruSource).not.toHaveBeenCalled();
    expect(harness.roots.getById(7)?.path).toBe("https://library.example.test:8080");
  });

  it("resolves an ASMR.one website URL before probing and saving", async () => {
    const harness = createHarness();
    const result = await harness.handlers.connect({ serverUrl: "https://asmr.one/" });
    expect(harness.probe).toHaveBeenCalledWith("https://api.asmr-200.com");
    expect(result.root.path).toBe("https://api.asmr-200.com");
  });

  it("can replace a legacy HTTP source without making requests to it", async () => {
    const harness = createHarness(createRoot({ path: "http://library.example.test:8080" }));
    await expect(harness.handlers.probe({ rootId: 7 })).rejects.toThrow("HTTPS");
    const serverUrl = "https://library.example.test:8080";
    const result = await harness.handlers.connect({ rootId: 7, serverUrl, switchSource: true });
    expect(result.root.path).toBe(serverUrl);
    expect(harness.probe).toHaveBeenCalledExactlyOnceWith(serverUrl);
  });

  it("updates an existing source only after a successful probe", async () => {
    const harness = createHarness();
    harness.probe.mockResolvedValueOnce({ current: "0.6.14", online: false });
    await expect(harness.handlers.connect({ rootId: 7, serverUrl: "https://198.51.100.4:8080" })).rejects.toThrow();
    expect(harness.roots.updateKikoeruAddress).not.toHaveBeenCalled();
    await harness.handlers.connect({ rootId: 7, serverUrl: "https://198.51.100.4:8080" });
    expect(harness.roots.updateKikoeruAddress).toHaveBeenCalledWith(7, "https://198.51.100.4:8080");
    expect(harness.roots.upsertRoot).not.toHaveBeenCalled();
  });

  it.each(["success", "failure"] as const)("ignores the old route's delayed %s when updating connection status", async (outcome) => {
    const harness = createHarness();
    let resolveRequest!: (value: { workId: string; sourceKey: string }) => void;
    let rejectRequest!: (error: Error) => void;
    harness.getWork.mockImplementationOnce(() => new Promise((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    }));
    const pending = harness.handlers.getWork({ rootId: 7, workId: "42" }).catch((error: unknown) => error);
    expect(harness.getWork).toHaveBeenCalledWith("https://library.example.test:8080", "42", "root-7");

    await harness.handlers.connect({ rootId: 7, serverUrl: "https://198.51.100.4:8080" });
    harness.roots.markAvailable.mockClear();
    harness.roots.markUnreachable.mockClear();
    if (outcome === "success") resolveRequest({ workId: "42", sourceKey: "root-7" });
    else rejectRequest(new TypeError("fetch failed"));
    const result = await pending;

    if (outcome === "failure") expect(getKikoeruErrorCode(result)).toBe("offline");
    else expect(result).toEqual({ workId: "42", sourceKey: "root-7" });
    expect(harness.roots.markAvailable).not.toHaveBeenCalled();
    expect(harness.roots.markUnreachable).not.toHaveBeenCalled();
    expect(harness.roots.getById(7)?.path).toBe("https://198.51.100.4:8080");
  });

  it("probes and stores a Kikoeru frontend URL as its service root", async () => {
    const harness = createHarness();

    await expect(
      harness.handlers.connect({ serverUrl: " http://192.168.2.24:8080/works/ " }),
    ).resolves.toEqual({
      root: expect.objectContaining({
        id: 7,
        type: "kikoeru",
        path: "http://192.168.2.24:8080",
        name: "192.168.2.24:8080",
      }),
      probe: expect.objectContaining({ version: "0.6.14", online: true }),
    });
    expect(harness.probe).toHaveBeenCalledWith("http://192.168.2.24:8080");
    expect(harness.roots.upsertRoot).toHaveBeenCalledWith(
      "http://192.168.2.24:8080",
      "kikoeru",
      "192.168.2.24:8080",
    );
  });

  it("resolves every request through a Kikoeru root and scopes mapped ids by root", async () => {
    const harness = createHarness();

    await harness.handlers.listWorks({
      rootId: 7,
      page: 2,
      pageSize: 25,
      query: " ASMR ",
      sort: "rating",
      order: "desc",
      subtitle: "with",
    });
    await harness.handlers.getWork({ rootId: 7, workId: 1653858 });
    await harness.handlers.getTracks({ rootId: 7, workId: "1653858" });

    expect(harness.listWorks).toHaveBeenCalledWith("https://library.example.test:8080", {
      page: 2,
      pageSize: 25,
      query: "ASMR",
      sort: "rating",
      order: "desc",
      subtitle: "with",
      sourceKey: "root-7",
    });
    expect(harness.getWork).toHaveBeenCalledWith("https://library.example.test:8080", "1653858", "root-7");
    expect(harness.getTracks).toHaveBeenCalledWith("https://library.example.test:8080", "1653858", "root-7");
    expect(harness.roots.markAvailable).toHaveBeenCalledTimes(3);
  });

  it("normalizes a legacy root that was stored with the Kikoeru frontend path", async () => {
    const harness = createHarness(createRoot({ path: "https://library.example.test:8080/works" }));

    await harness.handlers.listWorks({ rootId: 7 });

    expect(harness.listWorks).toHaveBeenCalledWith(
      "https://library.example.test:8080",
      expect.objectContaining({ sourceKey: "root-7" }),
    );
  });

  it("passes a validated exact tag id together with the other list filters", async () => {
    const harness = createHarness();

    await harness.handlers.listWorks({
      rootId: 7,
      page: 3,
      pageSize: 20,
      tagId: 42,
      sort: "release",
      order: "asc",
      subtitle: "without",
    });

    expect(harness.listWorks).toHaveBeenCalledWith("https://library.example.test:8080", {
      page: 3,
      pageSize: 20,
      tagId: 42,
      sort: "release",
      order: "asc",
      subtitle: "without",
      sourceKey: "root-7",
    });
  });

  it("rejects missing, removed, or non-Kikoeru roots before making a request", async () => {
    const missing = createHarness();
    await expect(missing.handlers.probe({ rootId: 999 })).rejects.toMatchObject({ code: "incompatible" });
    expect(missing.probe).not.toHaveBeenCalled();

    const local = createHarness(createRoot({ type: "local" }));
    await expect(local.handlers.listWorks({ rootId: 7 })).rejects.toMatchObject({ code: "incompatible" });
    expect(local.listWorks).not.toHaveBeenCalled();

    const removed = createHarness(createRoot({ status: "removed" }));
    await expect(removed.handlers.getWork({ rootId: 7, workId: "1" })).rejects.toMatchObject({ code: "incompatible" });
    expect(removed.getWork).not.toHaveBeenCalled();
  });

  it("validates pagination, filters, URLs, and work ids", async () => {
    const harness = createHarness();

    await expect(harness.handlers.listWorks({ rootId: 7, page: 0 })).rejects.toMatchObject({ code: "incompatible" });
    await expect(harness.handlers.listWorks({ rootId: 7, pageSize: 101 })).rejects.toMatchObject({ code: "incompatible" });
    await expect(harness.handlers.listWorks({ rootId: 7, tagId: 0 })).rejects.toMatchObject({ code: "incompatible" });
    await expect(harness.handlers.listWorks({ rootId: 7, tagId: 1.5 })).rejects.toMatchObject({ code: "incompatible" });
    await expect(harness.handlers.listWorks({ rootId: 7, tagId: "42" as never })).rejects.toMatchObject({ code: "incompatible" });
    await expect(harness.handlers.listWorks({ rootId: 7, tagId: 42, query: "ASMR" })).rejects.toMatchObject({ code: "incompatible" });
    await expect(harness.handlers.listWorks({ rootId: 7, sort: "title" as never })).rejects.toMatchObject({ code: "incompatible" });
    await expect(harness.handlers.getTracks({ rootId: 7, workId: "../secret" })).rejects.toMatchObject({ code: "incompatible" });
    await expect(harness.handlers.connect({ serverUrl: "file:///tmp/kikoeru" })).rejects.toMatchObject({ code: "incompatible" });
    await expect(harness.handlers.connect({ serverUrl: "http://user:secret@nas:8888" })).rejects.toMatchObject({ code: "incompatible" });
  });

  it.each(["updated", "release", "rating"] as const)("accepts the public %s sort option", async (sort) => {
    const harness = createHarness();

    await harness.handlers.listWorks({ rootId: 7, sort });

    expect(harness.listWorks).toHaveBeenCalledWith(
      "https://library.example.test:8080",
      expect.objectContaining({ sort, sourceKey: "root-7" }),
    );
  });

  it("classifies authentication, connectivity, and compatibility failures with a stable prefix", async () => {
    const auth = createHarness();
    auth.getWork.mockRejectedValueOnce(Object.assign(new Error("HTTP 401"), { status: 401 }));
    const authError = await auth.handlers.getWork({ rootId: 7, workId: "1" }).catch((error: unknown) => error);
    expect(getKikoeruErrorCode(authError)).toBe("auth_required");
    expect((authError as Error).message).toMatch(/^KIKOERU_ERROR:auth_required:/);

    const offline = createHarness();
    offline.probe.mockRejectedValueOnce(new TypeError("fetch failed"));
    const offlineError = await offline.handlers.probe({ rootId: 7 }).catch((error: unknown) => error);
    expect(getKikoeruErrorCode(offlineError)).toBe("offline");
    expect(offline.roots.markUnreachable).toHaveBeenCalledWith(7, "fetch failed");

    const incompatible = createHarness();
    incompatible.probe.mockResolvedValueOnce("not-json" as never);
    const incompatibleError = await incompatible.handlers.probe({ rootId: 7 }).catch((error: unknown) => error);
    expect(getKikoeruErrorCode(incompatibleError)).toBe("incompatible");
    expect(incompatible.roots.markUnreachable).toHaveBeenCalledWith(7, "Kikoeru 探活响应格式不兼容。");

    expect(getKikoeruErrorCode(new Error("Error invoking remote method: KIKOERU_ERROR:offline:连接失败"))).toBe("offline");
  });
});
