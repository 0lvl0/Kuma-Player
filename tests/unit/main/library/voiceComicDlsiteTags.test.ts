// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createInMemoryDatabase } from "../../../../src/main/db/database";
import { VoiceComicDlsiteTags } from "../../../../src/main/library/voiceComicDlsiteTags";

const code = "RJ01234567";
const fixture = [{
  product_id: code, workno: code,
  genres: [{ id: 4, name: "幻想", name_base: "ファンタジー" }, { id: 8, name: "奇幻冒险", name_base: "冒険" }],
  genres_replaced: [{ id: 4, name: "奇幻" }],
}];

describe("官方简体中文分类", () => {
  it("matches by genre ID, uses the site's display labels and persists the result", async () => {
    const db = createInMemoryDatabase();
    try {
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(fixture));
      const service = new VoiceComicDlsiteTags(db, fetcher);
      const expected = [{ original: "ファンタジー", label: "奇幻" }, { original: "冒険", label: "奇幻冒险" }];
      const concurrent = await Promise.all([service.get(code), service.get(code)]);
      expect(concurrent).toEqual([expected, expected]);
      expect(await new VoiceComicDlsiteTags(db, fetcher).get(code)).toEqual(expected);
      expect(fetcher).toHaveBeenCalledTimes(1);
      const [request, options] = fetcher.mock.calls[0]!;
      expect(String(request)).toBe(`https://www.dlsite.com/maniax/api/=/product.json?workno=${code}&locale=zh_CN`);
      expect(options?.redirect).toBe("error");
      expect(new Headers(options?.headers).has("authorization")).toBe(false);
      db.prepare("UPDATE voice_comic_dlsite_tags SET fetched_at=0").run();
      fetcher.mockRejectedValueOnce(new Error("offline"));
      expect(await service.get(code)).toEqual(expected);
    } finally { db.close(); }
  });

  it("rejects malformed inputs and never saves a response for a different product", async () => {
    const db = createInMemoryDatabase();
    try {
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(fixture));
      const service = new VoiceComicDlsiteTags(db, fetcher);
      expect(await service.get("RJ01234567&host=elsewhere")).toEqual([]);
      expect(await service.get("https://example.test")).toEqual([]);
      expect(fetcher).not.toHaveBeenCalled();
      expect(await service.get("RJ87654321")).toEqual([]);
      expect(db.prepare("SELECT count(*) FROM voice_comic_dlsite_tags").pluck().get()).toBe(0);
    } finally { db.close(); }
  });
});
