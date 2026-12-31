import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IndexStore } from "../../../server/store";
import type { ServerWork } from "../../../server/types";

const scannedAt = "2026-12-01T00:00:00.000Z";
let store: IndexStore;

beforeEach(() => { store = new IndexStore(":memory:"); });
afterEach(() => { store.close(); });

function work(id: string, title: string | null = null, rjCode: string | null = null): ServerWork {
  return {
    id, title, rjCode, sourceType: "generic_folder", externalId: null, workKind: "folder", language: "unknown",
    creator: null, circle: null, rootPath: "/library", coverAssetId: null, metadataJson: { id },
    files: (["video", "image", "subtitle"] as const).map(type => ({
      id: id + "-" + type, workId: id, type, absolutePath: "/library/" + type,
      relativePath: type, sizeBytes: 12, modifiedAt: scannedAt,
    })),
  };
}

it("按作品 ID 分页，先筛选再取页，类型筛选保留整部作品并按相对路径排列", () => {
  const image = work("b", "音声");
  image.files = image.files.filter(file => file.type === "image");
  const first = work("a", "音声");
  const last = work("d", "音声");
  const empty = { ...work("e"), files: [] };
  store.saveIndex({ rootPath: "/library", scannedAt, works: [last, image, empty, work("c"), first] });
  const filter = { q: "音声", type: "video", limit: 1 };
  const page = store.listWorks(filter);
  expect(page.nextCursor).toBe("a");
  expect(page.items).toEqual([{ ...first, files: [first.files[1], first.files[2], first.files[0]] }]);
  expect(store.getWork(first.id)).toEqual(page.items[0]);
  const next = store.listWorks({ ...filter, cursor: page.nextCursor! });
  expect(next.items.map(item => item.id)).toEqual(["d"]);
  expect(next.nextCursor).toBeNull();
  expect(store.listWorks({ cursor: "c1" }).items.map(item => item.id)).toEqual(["d", "e"]);
  expect(store.getWork("e")).toEqual(empty);
  expect(store.getWork("missing")).toBeNull();
  expect(store.listWorks({ type: "unknown" })).toEqual({ items: [], nextCursor: null });
});

it("全角符号与表情混用时，游标判断和数据库排序一致", () => {
  const works = [work("generic_folder:🌕"), work("generic_folder:！")];
  store.saveIndex({ rootPath: "/library", scannedAt, works });
  const first = store.listWorks({ limit: 1 });
  expect(first.nextCursor).toBe(works[1].id);
  const second = store.listWorks({ limit: 1, cursor: first.nextCursor! });
  expect([...first.items, ...second.items]).toEqual(store.listWorks().items);
  expect(second.nextCursor).toBeNull();
});

it("按 JavaScript 大小写规则在标题、RJ 编号和 ID 的组合上做字面量查询", () => {
  const id = "generic_folder:旅'行";
  store.saveIndex({ rootPath: "/library", scannedAt, works: [
    work(id, "ÄPFEL %_ İstanbul", "RJ123456"), work("other", "ÄPFEL aa Istanbul"), work("empty"),
  ] });
  const ids = (q: string) => store.listWorks({ q }).items.map(item => item.id);
  expect(ids("äpfel %_")).toEqual([id]);
  expect(ids("i\u0307stanbul rj123456 generic_")).toEqual([id]);
  expect(ids("旅'行")).toEqual([id]);
  expect(ids("  EMPTY")).toEqual(["empty"]);
  expect(ids("' OR 1=1")).toEqual([]);
});

it("只解析当前页或详情的元数据，保留原有条数上限与游标", () => {
  const works = Array.from({ length: 201 }, (_, i) => work(String(i).padStart(3, "0")));
  store.saveIndex({ rootPath: "/library", scannedAt, works });
  const parse = vi.spyOn(JSON, "parse");
  try {
    store.getWork("101");
    store.listWorks({ cursor: "102", limit: 2.5 });
    expect(parse.mock.calls.map(([json]) => json)).toEqual(['{"id":"101"}', '{"id":"103"}', '{"id":"104"}']);
  } finally {
    parse.mockRestore();
  }
  expect(store.listWorks({ limit: NaN })).toEqual({ items: [], nextCursor: null });
  expect(store.listWorks({ limit: 0 }).nextCursor).toBe("000");
  expect(store.listWorks().nextCursor).toBe("049");
  expect(store.listWorks({ limit: 999 }).nextCursor).toBe("199");
  expect(store.listWorks({ cursor: "199" }).nextCursor).toBeNull();
  expect(store.listWorks({ cursor: "200" })).toEqual({ items: [], nextCursor: null });
});
