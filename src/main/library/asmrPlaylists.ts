import { z } from "zod";
import type { AsmrPlaylistMembership, AsmrPlaylistSummary } from "../../shared/asmrPlaylists.js";
import type { KikoeruWorksPage } from "../../shared/kikoeru.js";
import { isAsmrServerUrl } from "../../shared/kikoeruProvider.js";
import { KikoeruIpcError } from "../ipc/kikoeruHandlers.js";
import { ASMR_API_TIMEOUT_MS, parseKikoeruWorksPage } from "./kikoeruClient.js";

const pageSize = 96;
const maxPages = 100;
const playlistIdSchema = z.union([
  z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/), z.number().int().nonnegative(),
]);
const countSchema = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));

function paginationSchema(maxPageSize: number, maxTotalCount = Number.MAX_SAFE_INTEGER) {
  // ASMR playlist endpoints return `page`; Kikoeru-style responses use `currentPage`.
  // Normalize here so both the directory and its works retain the same page checks.
  return z.object({
    page: z.number().int().positive().optional(),
    currentPage: z.number().int().positive().optional(),
    pageSize: z.number().int().positive().max(maxPageSize),
    totalCount: z.number().int().nonnegative().max(maxTotalCount),
  }).refine((value) => value.page !== undefined || value.currentPage !== undefined,
    { message: "Missing pagination page" })
    .refine((value) => value.page === undefined || value.currentPage === undefined || value.page === value.currentPage,
      { message: "Conflicting pagination pages" })
    .transform(({ page, currentPage, ...rest }) => ({ ...rest, currentPage: currentPage ?? page! }));
}

const playlistSchema = z.looseObject({
  id: playlistIdSchema.transform(String),
  name: z.string().min(1).max(512),
  description: z.string().max(20_000).nullish(),
  works_count: countSchema,
});
const membershipSchema = playlistSchema.pick({ name: true }).extend({
  id: playlistIdSchema,
  works_count: countSchema.nullish(),
  exist: z.union([z.boolean(), z.literal([0, 1, "0", "1"])]).transform((v) => v === true || v === 1 || v === "1"),
});
const playlistWorksPageSchema = z.looseObject({ pagination: paginationSchema(100) });

export interface AsmrPlaylistClientOptions {
  fetchImpl?: typeof fetch;
  /** Reject stale account/source operations before each authenticated request. */
  beforeRequest?: () => void;
}

export async function verifyAsmrAccount(
  serverUrl: string,
  username: string,
  options: AsmrPlaylistClientOptions = {},
): Promise<void> {
  const result = await requestJson(serverUrl, "/api/auth/me", options);
  const user = z.object({ user: z.object({ loggedIn: z.literal(true), name: z.string() }) }).safeParse(result);
  if (!user.success || user.data.user.name !== username) {
    throw new KikoeruIpcError("auth_required", "请重新登录 ASMR.ONE 账号后同步播放列表。");
  }
}

// Both directory and membership queries paginate the account's lists. Never
// expose a partial result as a complete set of choices.
async function fetchPlaylistRows<T extends { id: string | number }>(
  serverUrl: string, endpoint: string, params: Record<string, string>, row: z.ZodType<T>, options: AsmrPlaylistClientOptions,
): Promise<T[]> {
  const schema = z.object({
    playlists: z.array(row).max(pageSize),
    pagination: paginationSchema(pageSize, maxPages * pageSize),
  });
  const rows = new Map<string, T>();
  let expected: { pageSize: number; totalCount: number } | undefined;
  for (let page = 1; page <= maxPages; page += 1) {
    const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize), ...params });
    const parsed = schema.safeParse(await requestJson(serverUrl, `/api/playlist/${endpoint}?${query}`, options));
    if (!parsed.success) throw incompatible("ASMR.ONE 播放列表响应格式无效。");
    const { playlists, pagination } = parsed.data;
    if (pagination.currentPage !== page) throw incompatible("ASMR.ONE 播放列表分页未前进，请重试。");
    if (expected && (pagination.pageSize !== expected.pageSize || pagination.totalCount !== expected.totalCount)) {
      throw incompatible("同步期间 ASMR.ONE 播放列表发生变化，请重新同步。");
    }
    expected ??= pagination;
    if (playlists.length !== Math.min(pagination.pageSize, pagination.totalCount - rows.size)) {
      throw incompatible("ASMR.ONE 播放列表分页不完整，请重试。");
    }
    for (const item of playlists) {
      const id = String(item.id);
      if (rows.has(id)) throw incompatible("ASMR.ONE 播放列表分页重复或缺失，请重试。");
      rows.set(id, item);
    }
    if (rows.size === pagination.totalCount) return [...rows.values()];
  }
  throw incompatible("ASMR.ONE 播放列表数量超过本次同步上限。");
}

/** Fetch owned and liked metadata completely before the caller commits its snapshot. */
export async function fetchAsmrPlaylists(
  serverUrl: string,
  options: AsmrPlaylistClientOptions = {},
): Promise<AsmrPlaylistSummary[]> {
  const playlists = new Map<string, AsmrPlaylistSummary>();
  for (const filter of ["owned", "liked"] as const) {
    const rows = await fetchPlaylistRows(serverUrl, "get-playlists", { filterBy: filter }, playlistSchema, options);
    for (const playlist of rows) {
      const previous = playlists.get(playlist.id);
      playlists.set(playlist.id, {
        id: playlist.id,
        name: displayPlaylistName(playlist.name),
        description: playlist.description?.trim() || previous?.description || null,
        workCount: playlist.works_count,
        owned: filter === "owned" || previous?.owned === true,
        liked: filter === "liked" || previous?.liked === true,
      });
    }
  }
  return [...playlists.values()];
}

export async function fetchAsmrMemberships(
  serverUrl: string, workId: number, options: AsmrPlaylistClientOptions,
): Promise<AsmrPlaylistMembership[]> {
  const rows = await fetchPlaylistRows(serverUrl, "get-work-exist-status-in-my-playlists",
    { workID: String(workId), version: "2" }, membershipSchema, options);
  return rows.map((item) => ({
    id: item.id, name: displayPlaylistName(item.name), workCount: item.works_count ?? null, included: item.exist,
  }));
}

export async function setAsmrMembership(
  serverUrl: string, workId: number, playlistId: string | number, included: boolean, options: AsmrPlaylistClientOptions,
): Promise<void> {
  const endpoint = included ? "add-works-to-playlist" : "remove-works-from-playlist";
  // The site accepts an array of internal work IDs. A successful POST may have
  // an empty body. The caller confirms the change through the membership API.
  const response = await request(serverUrl, `/api/playlist/${endpoint}`, options, { id: playlistId, works: [workId] });
  await response.body?.cancel();
}

export async function fetchAsmrPlaylistWorks(
  serverUrl: string,
  params: { playlistId: string; page: number; pageSize: number; sourceKey: string },
  options: AsmrPlaylistClientOptions = {},
): Promise<KikoeruWorksPage> {
  const query = new URLSearchParams({ id: params.playlistId, page: String(params.page), pageSize: String(params.pageSize) });
  const value = await requestJson(serverUrl, `/api/playlist/get-playlist-works?${query}`, options);
  try {
    const response = playlistWorksPageSchema.parse(value);
    const result = parseKikoeruWorksPage(serverUrl, response, params);
    if (result.currentPage !== params.page || result.pageSize > 100 || result.items.length > 100) {
      throw new Error("Unexpected pagination");
    }
    return result;
  } catch {
    throw incompatible("ASMR.ONE 播放列表作品响应格式无效。");
  }
}

async function requestJson(serverUrl: string, path: string, options: AsmrPlaylistClientOptions): Promise<unknown> {
  const response = await request(serverUrl, path, options);
  try { return await response.json(); }
  catch { throw incompatible("ASMR.ONE 播放列表响应不是有效 JSON。"); }
}

async function request(serverUrl: string, path: string, options: AsmrPlaylistClientOptions, body?: object): Promise<Response> {
  if (!isAsmrServerUrl(serverUrl)) throw incompatible("请选择官方 ASMR.ONE 节点。");
  options.beforeRequest?.();
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(`${serverUrl.replace(/\/$/, "")}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Accept: "application/json", ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(ASMR_API_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof KikoeruIpcError) throw error;
    throw new KikoeruIpcError("offline", "ASMR.ONE 播放列表请求失败，请检查网络后重试。");
  }
  if (response.status === 401 || response.status === 403) {
    throw new KikoeruIpcError("auth_required", "请登录 ASMR.ONE 账号后同步播放列表。");
  }
  if (!response.ok) {
    if (response.status >= 500 || response.status === 408 || response.status === 429) {
      throw new KikoeruIpcError("offline", "ASMR.ONE 播放列表服务暂不可用，请稍后重试。");
    }
    throw incompatible("ASMR.ONE 播放列表已删除、不可访问或接口暂不可用。");
  }
  return response;
}

function displayPlaylistName(name: string): string {
  if (name === "__SYS_PLAYLIST_LIKED") return "我喜欢的";
  if (name === "__SYS_PLAYLIST_MARKED") return "我标记的";
  return name;
}

function incompatible(message: string): KikoeruIpcError {
  return new KikoeruIpcError("incompatible", message);
}
