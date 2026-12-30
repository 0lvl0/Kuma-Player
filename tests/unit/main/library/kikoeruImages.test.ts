// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createKikoeruImages } from "../../../../src/main/library/kikoeruImages";
import { kikoeruImageUrl } from "../../../../src/shared/kikoeruProvider";
import type { LibraryRootSummary } from "../../../../src/shared/types";

const base = "http://library.example.test:8080/kikoeru";
const root: LibraryRootSummary = {
  id: 2, type: "kikoeru", path: base, name: "Fixture", workDirectoryDepth: 1, status: "available",
  lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 1,
};
const cover = base + "/api/cover/42";
const page = base + "/api/media/stream/42/0";
const id = "kikoeru:root-2:42";
const requestImage = (url: string) => new Request(kikoeruImageUrl(id, url));
const jpeg = () => new Response(Uint8Array.of(255, 216, 255, 217), { headers: { "Content-Type": "image/jpeg" } });

describe("Kikoeru LAN image display", () => {
  it("serves raster bytes for configured covers and recognized pictures, keeping storage URLs intact", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => jpeg());
    const images = createKikoeruImages(rootId => rootId === 2 ? root : null, transport);
    images.remember(base, "42", [page]);
    for (const url of [cover, page]) {
      const response = await images.respond(requestImage(url));
      expect(response.headers.get("Content-Type")).toBe("image/jpeg");
      expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([255, 216, 255, 217]);
      expect(transport).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: "error" }));
    }
    expect(kikoeruImageUrl(id, "https://cdn.example.test/image.jpg")).toBe("https://cdn.example.test/image.jpg");
    expect(kikoeruImageUrl("local:2", "file:///media/a.jpg")).toBe("file:///media/a.jpg");
  });

  it("revalidates saved gallery pictures against the server's image nodes after restart", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async input => String(input).endsWith("/api/tracks/42")
      ? Response.json([{ type: "image", title: "page.jpg", hash: "42/0", mediaStreamUrl: "/api/media/stream/42/0" }])
      : jpeg());
    const images = createKikoeruImages(() => root, transport);
    expect((await images.respond(requestImage(page))).status).toBe(200);
    expect((await images.respond(requestImage(base + "/api/config"))).status).toBe(403);
    expect((await images.respond(requestImage("http://other.example.test/a.jpg"))).status).toBe(403);
    expect(transport.mock.calls.map(([url]) => String(url))).toEqual([base + "/api/tracks/42", page]);
  });

  it("blocks inactive roots and non-image server responses", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response("<html>wrong backend</html>"));
    const removed = createKikoeruImages(() => ({ ...root, status: "removed" }), transport);
    expect((await removed.respond(requestImage(cover))).status).toBe(404);
    expect(transport).not.toHaveBeenCalled();
    expect((await createKikoeruImages(() => root, transport).respond(requestImage(cover))).status).toBe(415);
  });
});
