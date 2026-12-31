import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { manifestRetention, watchManifestCache } from "../../../src/renderer/mobile/manifestCache";

const key = (id: number) => ["kikoeru", 1, "https://catalog.invalid", "tracks", String(id)];
const album = (tracks: number) => ({ mediaFiles: Array(tracks).fill({}), subtitleFiles: [] });
let client: QueryClient, dispose: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  client = new QueryClient({ defaultOptions: { queries: manifestRetention } });
  dispose = watchManifestCache(client, true);
});
afterEach(() => {
  dispose();
  client.clear();
  vi.useRealTimers();
});

it("万轨目录有使用者时保留，脱离页面后释放，大量小目录只留最近八部", () => {
  client.setQueryData(key(0), album(10_000));
  const observer = new QueryObserver(client, { queryKey: key(0), enabled: false });
  const off = observer.subscribe(() => {});
  for (let id = 1; id <= 30; id++) {
    client.setQueryData(key(id), album(40), { updatedAt: Date.now() + id });
  }
  vi.advanceTimersByTime(500);
  expect(client.getQueryData(key(0))).toBeDefined();
  expect(client.getQueryCache().getAll()).toHaveLength(9);
  expect(client.getQueryData(key(22))).toBeUndefined();
  expect(client.getQueryData(key(30))).toBeDefined();
  off();
  vi.advanceTimersByTime(500);
  expect(client.getQueryData(key(0))).toBeUndefined();
  vi.advanceTimersByTime(20_400);
  expect(client.getQueryCache().getAll()).toHaveLength(8);
  window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: "memory-warning" }));
  expect(client.getQueryCache().getAll()).toHaveLength(0);
});

it("在本机和在线目录间来回切换，复用大目录并按最后访问顺序释放", () => {
  const local = ["library:workFiles", "local:recent"];
  client.setQueryData(local, album(5));
  for (let id = 1; id < 8; id++) client.setQueryData(key(id), album(20));
  const off = new QueryObserver(client, { queryKey: local, enabled: false }).subscribe(() => {});
  off();
  client.setQueryData(key(8), album(20));
  client.setQueryData(key(9), album(2050));
  vi.advanceTimersByTime(21_000);
  expect(client.getQueryData(local)).toBeDefined();
  expect(client.getQueryData(key(9))).toBeDefined();
  expect(client.getQueryData(key(1))).toBeUndefined();
  client.setQueryData(key(10), album(3000));
  vi.advanceTimersByTime(500);
  expect(client.getQueryData(key(9))).toBeUndefined();
  expect(client.getQueryData(key(10))).toBeDefined();
  expect(client.getQueryData(local)).toBeDefined();
});

it("作品元数据也有限额，独立于文件目录，内存警告时只释放闲置详情", () => {
  const detail = (id: number) => ["kikoeru", 1, "https://catalog.invalid", "work", String(id)];
  const catalog = ["kikoeru", 1, "https://catalog.invalid", "works", 1];
  client.setQueryData(catalog, ["catalog"]);
  client.setQueryData(detail(0), { title: "active" });
  const off = new QueryObserver(client, { queryKey: detail(0), enabled: false }).subscribe(() => {});
  for (let id = 1; id <= 20; id++) {
    client.setQueryData(detail(id), { title: String(id) }, { updatedAt: Date.now() + id });
  }
  vi.advanceTimersByTime(500);
  expect(client.getQueryData(detail(12))).toBeUndefined();
  expect(client.getQueryData(detail(13))).toBeDefined();
  for (let id = 1; id <= 8; id++) client.setQueryData(key(id), album(10));
  vi.advanceTimersByTime(500);
  expect(client.getQueryData(key(1))).toBeDefined();
  expect(client.getQueryCache().getAll()).toHaveLength(18);
  window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: "memory-warning" }));
  expect(client.getQueryData(detail(20))).toBeUndefined();
  expect(client.getQueryData(detail(0))).toEqual({ title: "active" });
  expect(client.getQueryData(catalog)).toEqual(["catalog"]);
  expect(client.getQueryCache().getAll()).toHaveLength(2);
  off();
});

it("缓存按文件总量限制，内存压力只回收空闲目录，不删除活跃请求、正在浏览的目录或账号", async () => {
  client.setQueryData(key(1), album(1500));
  client.setQueryData(key(2), { mediaFiles: [], subtitleFiles: Array(800).fill({}) }, { updatedAt: Date.now() + 1 });
  client.setQueryData(key(3), album(600));
  client.setQueryData(["kikoeru-accounts"], ["local"]);
  const off = new QueryObserver(client, {queryKey: key(3), enabled: false}).subscribe(() => {});
  let finish!: () => void;
  const request = client.fetchQuery({queryKey: key(4), queryFn: () => new Promise<void>(r => { finish = r; }).then(() => album(1))});
  vi.advanceTimersByTime(500);
  expect(client.getQueryData(key(1))).toBeUndefined();
  expect(client.getQueryData(key(2))).toBeDefined();
  window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: "memory-warning" }));
  expect(client.getQueryData(key(2))).toBeUndefined();
  expect(client.getQueryData(key(3))).toBeDefined();
  expect(client.getQueryData(["kikoeru-accounts"])).toEqual(["local"]);
  finish();
  await expect(request).resolves.toEqual(album(1));
  vi.advanceTimersByTime(500);
  expect(client.getQueryData(key(4))).toBeUndefined();
  expect(client.getQueryData(key(3))).toBeDefined();
  off();
});
