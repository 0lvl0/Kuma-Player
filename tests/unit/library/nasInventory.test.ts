// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createNasInventory } from "../../../src/main/library/nasInventory";
import { createInMemoryDatabase } from "../../../src/main/db/database";
import { migrate } from "../../../src/main/db/schema";
import { LibraryRootsRepository } from "../../../src/main/db/repositories/libraryRootsRepository";
import type { LibraryRootSummary } from "../../../src/shared/types";
import type { NasWorkInventory } from "../../../src/shared/nasDownload";

const workId = "RJ01234567";
const root: LibraryRootSummary = { id: 1, type: "kikoeru", path: "http://192.168.1.2:8888", name: "Test NAS",
  workDirectoryDepth: 1, status: "removed", lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 0 };
const missing: NasWorkInventory = { workId, state: "missing", inLibrary: false, indexed: false, destination: null, job: null, message: null };
function setup(sources = [root], configured = false) {
  const fetchImpl = vi.fn<typeof fetch>();
  const download = { config: () => ({ serviceUrl: configured ? "http://192.168.1.2:8787" : "", hasToken: configured }),
    inventory: vi.fn().mockResolvedValue(missing) };
  return { fetchImpl, download, inventory: createNasInventory({ roots: { listNasInventoryRoots: () => sources }, download, fetchImpl }) };
}

describe("independent NAS inventory", () => {
  it("切换后不再让离线的旧 Kikoeru 服务器影响仓检", async () => {
    const current = { ...root, id: 2, path: "https://studio.example", status: "available" as const };
    const { inventory, fetchImpl } = setup([root, current], true);
    fetchImpl.mockResolvedValue(new Response(null, { status: 404 }));
    expect((await inventory({ workId })).state).toBe("missing");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe(current.path + "/api/work/1234567");
  });

  it("finds saved NAS works without download configuration, using the normalized numeric ID", async () => {
    const { inventory, fetchImpl, download } = setup();
    fetchImpl.mockResolvedValue(Response.json({ id: 1234567, title: "Neutral work" }));
    expect(await inventory({ workId: "rj1234567" })).toMatchObject({ workId, state: "exists", indexed: true, inLibrary: null });
    expect(fetchImpl.mock.calls[0][0]).toBe(`${root.path}/api/work/1234567`);
    expect(download.inventory).not.toHaveBeenCalled();
  });

  it("never counts ASMR itself or unrelated local roots as NAS inventory", async () => {
    const { inventory, fetchImpl } = setup([{ ...root, path: "https://api.asmr-200.com" },
      { ...root, path: "https://asmr.one/works" }, { ...root, path: "https://api.asmr-200.com/bad-path" }, { ...root, type: "local" }]);
    expect(await inventory({ workId })).toMatchObject({ state: "unknown", indexed: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats an explicit 404 as missing", async () => {
    const { inventory, fetchImpl } = setup();
    fetchImpl.mockResolvedValue(new Response(null, { status: 404 }));
    expect(await inventory({ workId })).toMatchObject({ state: "missing", indexed: false });
  });

  it.each([null, ""])("treats a zero-byte 200 from the detail endpoint as missing (%s)", async (body) => {
    const { inventory, fetchImpl } = setup([root], true);
    fetchImpl.mockResolvedValue(new Response(body));
    expect((await inventory({ workId })).state).toBe("missing");
  });

  it.each(["null", " ", "{", "<html>"])("does not treat nonempty invalid details as missing (%s)", async (body) => {
    const { inventory, fetchImpl } = setup();
    fetchImpl.mockResolvedValue(new Response(body));
    expect((await inventory({ workId })).state).toBe("unknown");
  });

  it("keeps incomplete bodies and empty fallback searches unknown", async () => {
    const { inventory, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(new Response("", { headers: { "Content-Length": "20" } }))
      .mockResolvedValueOnce(new Response(null, { status: 500 })).mockResolvedValueOnce(new Response(""));
    expect((await inventory({ workId })).state).toBe("unknown");
    expect((await inventory({ workId })).state).toBe("unknown");
  });

  it.each([0, 1])("confirms a 500 via a complete exact search (%s match)", async (count) => {
    const { inventory, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 500 })).mockResolvedValueOnce(Response.json({
      works: count ? [{ id: 1234567 }] : [], pagination: { currentPage: 1, totalCount: count },
    }));
    expect((await inventory({ workId })).state).toBe(count ? "exists" : "missing");
    expect(String(fetchImpl.mock.calls[1][0])).toContain("/api/search/RJ01234567?");
  });

  it.each([
    { works: [] }, { works: [], pagination: { currentPage: 1, totalCount: 1 } },
    { works: [{ id: 7654321 }], pagination: { currentPage: 1, totalCount: 1 } },
  ])("keeps malformed, incomplete or mismatched fallback searches unknown", async (data) => {
    const { inventory, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 500 })).mockResolvedValueOnce(Response.json(data));
    expect((await inventory({ workId })).state).toBe("unknown");
  });

  it.each([401, 403, 429, 503])("does not infer absence from HTTP %s", async (status) => {
    const { inventory, fetchImpl } = setup();
    fetchImpl.mockResolvedValue(new Response(null, { status }));
    expect((await inventory({ workId })).state).toBe("unknown");
  });

  it("rejects a mismatching explicit product code even if its internal ID matches", async () => {
    const { inventory, fetchImpl } = setup();
    fetchImpl.mockResolvedValue(Response.json({ id: 1234567, product_id: "RJ07654321" }));
    expect((await inventory({ workId })).state).toBe("unknown");
  });

  it("checks the download service too; any positive evidence wins over a failed source", async () => {
    const { inventory, fetchImpl, download } = setup([root], true);
    fetchImpl.mockRejectedValue(new Error("unavailable"));
    download.inventory.mockResolvedValue({ ...missing, state: "exists", inLibrary: true, destination: workId });
    expect(await inventory({ workId })).toMatchObject({ state: "exists", inLibrary: true, destination: workId });
    expect(download.inventory).toHaveBeenCalledWith({ workId });
  });

  it("preserves a NAS match when download service inventory fails", async () => {
    const { inventory, fetchImpl, download } = setup([root], true);
    fetchImpl.mockResolvedValue(Response.json({ id: 1234567 }));
    download.inventory.mockRejectedValue(new Error("old service"));
    expect((await inventory({ workId })).state).toBe("exists");
  });

  it("keeps unknown if one source fails while another reports missing", async () => {
    const { inventory, fetchImpl } = setup([root], true);
    fetchImpl.mockRejectedValue(new Error("network credentials must not be exposed"));
    const result = await inventory({ workId });
    expect(result.state).toBe("unknown");
    expect(result.message).not.toContain("credentials");
  });

  it("finishes remote-index pagination and matches exact RJ identities, not titles", async () => {
    const { inventory, fetchImpl } = setup([{ ...root, type: "remote" }]);
    fetchImpl.mockResolvedValueOnce(Response.json({ items: [{ title: workId, rjCode: "RJ07654321" }], nextCursor: "next" }))
      .mockResolvedValueOnce(Response.json({ items: [{ rjCode: "rj1234567" }], nextCursor: null }));
    expect((await inventory({ workId })).state).toBe("exists");
    expect(String(fetchImpl.mock.calls[1][0])).toContain("cursor=next");
  });

  it("rejects invalid IDs before any request", async () => {
    const { inventory, fetchImpl } = setup();
    await expect(inventory({ workId: "../../secret" })).rejects.toThrow("RJ");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("inventory source selection", () => {
  it("includes active and retained NAS routes, and excludes ASMR and explicitly cleared roots", () => {
    const db = createInMemoryDatabase();
    try {
      migrate(db);
      const roots = new LibraryRootsRepository(db);
      const nasId = roots.switchKikoeruSource(root.path);
      roots.switchKikoeruSource("https://api.asmr-200.com");
      expect(roots.listNasInventoryRoots().map((value) => value.id)).toEqual([nasId]);
      expect(roots.getById(nasId)?.status).toBe("available");
      db.prepare("UPDATE library_roots SET status = 'removed' WHERE id = ?").run(nasId);
      expect(roots.listNasInventoryRoots().map((value) => value.id)).toEqual([nasId]);
      expect(roots.getById(nasId)?.status).toBe("removed");
      roots.clearRootIndex(nasId);
      expect(roots.listNasInventoryRoots()).toEqual([]);
    } finally { db.close(); }
  });
});
