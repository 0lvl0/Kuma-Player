import { normalizeNasWorkId, type NasInventoryInput, type NasWorkInventory } from "../../shared/nasDownload.js";
import { isAsmrServerUrl, normalizeAsmrServerUrl } from "../../shared/kikoeruProvider.js";
import type { LibraryRootSummary } from "../../shared/types.js";
import { inventoryFailureMessage, type NasDownloadClient } from "./nasDownloadClient.js";

interface InventoryOptions {
  roots: { listNasInventoryRoots(): LibraryRootSummary[] };
  download: Pick<NasDownloadClient, "config" | "inventory">;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}

/** Reads NAS sources only. It never switches the active catalog or changes root status. */
export function createNasInventory({ roots, download, fetchImpl, timeoutMs = 10_000 }: InventoryOptions) {
  return async (input: NasInventoryInput): Promise<NasWorkInventory> => {
    const workId = normalizeNasWorkId(input?.workId);
    if (!workId) throw new Error("请输入有效的 RJ 作品编号。");
    const configured = download.config();
    const sources = roots.listNasInventoryRoots().filter((root) => {
      if (root.type !== "kikoeru" && root.type !== "remote") return false;
      try { return !isAsmrServerUrl(normalizeAsmrServerUrl(root.path)); }
      catch { return false; }
    });
    // An inactive server may belong to an entirely different NAS or network.
    const active = sources.filter(root => root.status !== "removed");
    const tasks = (active.length ? active : sources).map(async (root): Promise<NasWorkInventory> => {
      try {
        const exists = root.type === "kikoeru"
          ? await containsKikoeru(root.path, workId, fetchImpl, timeoutMs)
          : await containsRemote(root.path, workId, fetchImpl, timeoutMs);
        return { ...empty(workId), state: exists ? "exists" : "missing", indexed: exists,
          message: exists ? "已连接的 NAS 资料库中已有这部作品，无需重复下载。" : null };
      } catch {
        return { ...empty(workId), message: "暂时无法确认已连接 NAS 的库存，请检查连接或登录状态后重试。" };
      }
    });
    const hasService = Boolean(configured.serviceUrl && configured.hasToken);
    if (hasService) tasks.push(download.inventory({ workId }).catch((error: unknown) => ({
      ...empty(workId), message: inventoryFailureMessage(error),
    })));
    if (!tasks.length) return { ...empty(workId), message: "尚未连接可仓检的 NAS 资料库，也未配置可用的 NAS 下载服务。" };
    const results = await Promise.all(tasks);
    const service = hasService ? results.at(-1)! : null;
    const exists = results.find((result) => result.state === "exists");
    if (exists) return {
      ...exists,
      inLibrary: results.some((result) => result.inLibrary === true) ? true : service?.inLibrary ?? null,
      indexed: results.some((result) => result.indexed === true) ? true : service?.indexed ?? null,
      mediaStatus: service?.mediaStatus,
      destination: service?.destination ?? exists.destination,
      job: service?.job ?? exists.job,
    };
    const uncertain = results.find((result) => result.state === "unknown");
    if (uncertain) return { ...empty(workId), mediaStatus: service?.mediaStatus,
      destination: service?.destination ?? null, job: service?.job ?? null, message: uncertain.message };
    return { ...empty(workId), state: "missing", indexed: false,
      inLibrary: service?.inLibrary ?? null, job: service?.job ?? null, message: null };
  };
}

function empty(workId: string): NasWorkInventory {
  return { workId, state: "unknown", inLibrary: null, indexed: null, destination: null, job: null, message: null };
}

async function containsKikoeru(base: string, workId: string, request: typeof fetch, timeout: number): Promise<boolean> {
  const number = String(Number(workId.slice(2)));
  const detail = await readJson(base, `/api/work/${number}`, request, timeout);
  // Some Kikoeru forks send HTTP 200 with exactly zero bytes for an absent ID.
  // JSON null, malformed bodies and empty search responses remain inconclusive.
  if (detail.status === 404 || (detail.status === 200 && detail.data === undefined)) return false;
  if (detail.status === 500) {
    // Some Kikoeru forks return 500 for absent IDs. Only a complete exact search can establish absence.
    let search = await readJson(base, `/api/search/${workId}?page=1&pageSize=100`, request, timeout);
    if (search.status === 404 || search.status === 405) {
      search = await readJson(base, `/api/search?keyword=${workId}&page=1&pageSize=100`, request, timeout);
    }
    if (search.status !== 200 || !record(search.data) || !Array.isArray(search.data.works) || !record(search.data.pagination)) throw new Error("Invalid search");
    const { works, pagination } = search.data;
    if (pagination.currentPage !== 1 || pagination.totalCount !== works.length || works.length > 1) throw new Error("Incomplete exact search");
    if (!works.length) return false;
    if (!matchesKikoeru(works[0], workId)) throw new Error("Mismatched work");
    return true;
  }
  if (detail.status !== 200 || !matchesKikoeru(detail.data, workId)) throw new Error("Unverified work");
  return true;
}

function matchesKikoeru(value: unknown, workId: string): boolean {
  if (!record(value)) return false;
  // Explicit product identities take precedence over a fork's unrelated numeric database ID.
  for (const key of ["rjCode", "rj_code", "product_id", "source_id"]) {
    if (typeof value[key] === "string" && value[key].trim()) return normalizeNasWorkId(value[key]) === workId;
  }
  if (typeof value.source_type === "string" && value.source_type.toUpperCase() !== "RJ") return false;
  const id = typeof value.id === "string" || typeof value.id === "number" ? String(value.id) : "";
  return /^\d{1,8}$/.test(id) && normalizeNasWorkId(`RJ${id}`) === workId;
}

async function containsRemote(base: string, workId: string, request: typeof fetch, timeout: number): Promise<boolean> {
  const cursors = new Set<string>();
  let cursor = "";
  for (let page = 0; page < 50; page += 1) {
    const result = await readJson(base, `/api/works?q=${workId}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, request, timeout);
    if (result.status !== 200 || !record(result.data) || !Array.isArray(result.data.items)) throw new Error("Invalid remote index");
    if (result.data.items.some((item: unknown) => record(item) && normalizeNasWorkId(item.rjCode) === workId)) return true;
    const next = result.data.nextCursor;
    if (next === null) return false;
    if (typeof next !== "string" || !next || cursors.has(next)) throw new Error("Incomplete remote index");
    cursors.add(next); cursor = next;
  }
  throw new Error("Remote index limit");
}

async function readJson(base: string, path: string, request: typeof fetch, timeout: number): Promise<{ status: number; data: unknown }> {
  const root = new URL(base);
  if (!["http:", "https:"].includes(root.protocol) || root.username || root.password || root.search || root.hash) throw new Error("Invalid root");
  const response = await request(`${base.replace(/\/+$/, "")}${path}`, {
    headers: { Accept: "application/json" }, signal: AbortSignal.timeout(timeout), redirect: "error", cache: "no-store",
  });
  if (!response.ok) { await response.body?.cancel(); return { status: response.status, data: null }; }
  const reader = response.body?.getReader();
  const emptyResponse = () => {
    if (Number(response.headers.get("content-length")) > 0) throw new Error("Incomplete response");
    return { status: response.status, data: undefined };
  };
  if (!reader) return emptyResponse();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8 * 1024 * 1024) throw new Error("Large response");
      chunks.push(value);
    }
    if (size === 0) return emptyResponse();
    return { status: response.status, data: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
