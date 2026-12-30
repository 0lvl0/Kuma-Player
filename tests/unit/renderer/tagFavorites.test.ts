import { describe, expect, it } from "vitest";
import { favoriteTagIds, importTagLikes, setTagFavorite, type TagFavorites } from "../../../src/renderer/tagFavorites";

const empty: TagFavorites = { entries: [], migrated: [] };

describe("shared favorite tags", () => {
  it("does not revive a removed favorite when a second legacy directory arrives late", () => {
    const local = { id: 5, name: "耳かき" };
    const online = { id: 442, name: "掏耳", aliases: ["耳かき", "Ear Cleaning"] };
    const legacy = { key: "asmr.favoriteTags.v1", ids: new Set([442, 497]) };
    const liked = setTagFavorite(empty, local, true);
    const removed = setTagFavorite(liked, local, false);
    const partial = importTagLikes(removed, legacy, [online]);
    expect(partial.migrated).toEqual([]);
    const tags = [online, { id: 497, name: "ASMR" }];
    const merged = importTagLikes(partial, legacy, tags);
    expect(merged.migrated).toEqual([legacy.key]);
    expect(favoriteTagIds(merged, tags)).toEqual(new Set([497]));
    expect(favoriteTagIds(merged, [local])).toEqual(new Set());
  });

  it("uses the original name and ID to disambiguate identical Chinese translations", () => {
    const online = [
      { id: 166, name: "短发 · ショートカット", originalName: "短发", aliases: ["ショートカット"] },
      { id: 478, name: "短发 · 短髪", originalName: "短发", aliases: ["短髪"] },
    ];
    const local = { id: 166, name: "短发" };
    const liked = setTagFavorite(empty, local, true);
    expect(favoriteTagIds(liked, online)).toEqual(new Set([166]));
    expect(favoriteTagIds(liked, [{ id: 166, name: "长发" }])).toEqual(new Set());
    expect(favoriteTagIds(setTagFavorite(liked, online[0], false), [local])).toEqual(new Set());
  });
});
