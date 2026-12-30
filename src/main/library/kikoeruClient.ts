import { z, ZodError, type ZodType } from "zod";

import type {
  KikoeruProbe,
  KikoeruSort,
  KikoeruTag,
  KikoeruTrackResult,
  KikoeruWorksPage,
  KikoeruWorksPageParams,
} from "../../shared/kikoeru.js";
import type { LibraryMediaItem, LibrarySubtitleItem, LibraryWorkSummary } from "../../shared/types.js";
import { findMatchingSubtitle } from "./subtitleMatcher.js";
import { isAllowedKikoeruResourceUrl, isAsmrServerUrl, normalizeKikoeruBaseUrl } from "../../shared/kikoeruProvider.js";

const DEFAULT_TIMEOUT_MS = 10_000;
export const ASMR_API_TIMEOUT_MS = 25_000;
const DEFAULT_TRACK_DEPTH_LIMIT = 32;
const DEFAULT_TRACK_NODE_LIMIT = 10_000;

export type KikoeruClientErrorCode =
  | "http"
  | "invalid_response"
  | "invalid_url"
  | "unsafe_url"
  | "limit_exceeded";

export class KikoeruClientError extends Error {
  readonly code: KikoeruClientErrorCode;
  readonly status?: number;

  constructor(
    message: string,
    options: { code: KikoeruClientErrorCode; status?: number; cause?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.name = "KikoeruClientError";
    this.code = options.code;
    this.status = options.status;
  }
}

const idSchema = z.union([z.string().min(1), z.number().finite()]);
const namedEntitySchema = z.looseObject({
  id: z.union([z.string(), z.number()]).nullish(),
  name: z.string().nullish(),
});
const tagTranslationsSchema = z.record(z.string(), namedEntitySchema);
const durationMemoSchema = z.looseObject({
  duration: z.record(z.string(), z.number().finite().nonnegative()).nullish(),
  totalDuration: z.number().finite().nonnegative().nullish(),
});
const kikoeruWorkSchema = z.looseObject({
  id: idSchema,
  title: z.string().nullish(),
  name: z.string().nullish(),
  circle: namedEntitySchema.nullish(),
  vas: z.array(namedEntitySchema).nullish(),
  tags: z.array(namedEntitySchema).nullish(),
  lyric_status: z.string().nullish(),
  memo: durationMemoSchema.nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  release: z.string().nullish(),
  nsfw: z.boolean().nullish(),
  rate_average_2dp: z.number().finite().nullish(),
  userRating: z.number().finite().nullish(),
  rjCode: z.string().nullish(),
  rj_code: z.string().nullish(),
  product_id: z.string().nullish(),
  source_id: z.string().nullish(),
  has_subtitle: z.boolean().nullish(),
  duration: z.number().finite().nonnegative().nullish(),
  mainCoverUrl: z.string().nullish(),
});
const paginationSchema = z.object({
  currentPage: z.number().int().nonnegative(),
  pageSize: z.number().int().positive(),
  totalCount: z.number().int().nonnegative(),
});
const worksResponseSchema = z.looseObject({
  works: z.array(kikoeruWorkSchema),
  pagination: paginationSchema.optional(),
});
const versionResponseSchema = z.union([
  z.string(),
  z.looseObject({
    current: z.string().nullish(),
    version: z.union([
      z.string(),
      z.looseObject({ current: z.string().nullish() }),
    ]).nullish(),
  }),
]);
const trackResponseSchema = z.array(z.unknown());
const trackNodeSchema = z.looseObject({
  type: z.string().min(1),
  title: z.string(),
  hash: z.string().min(1).optional(),
  mediaStreamUrl: z.string().min(1).optional(),
  mediaDownloadUrl: z.string().min(1).optional(),
  duration: z.number().finite().nonnegative().optional(),
  children: z.array(z.unknown()).optional(),
});

type KikoeruWork = z.infer<typeof kikoeruWorkSchema>;

/**
 * Request controls shared by all Kikoeru calls. `fetchJson` is retained for
 * compatibility with the former client tests/callers; new code can inject a
 * standards-compatible `fetchImpl` when request metadata must be inspected.
 */
export interface KikoeruClientOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  token?: string;
  sourceKey?: string;
  maxTrackDepth?: number;
  maxTrackNodes?: number;
  fetchImpl?: typeof fetch;
  fetchJson?: (url: string) => Promise<unknown>;
  /** @deprecated Track trees are now loaded lazily and this value is ignored. */
  trackConcurrency?: number;
}

export async function probeKikoeru(
  serverUrl: string,
  options: KikoeruClientOptions = {},
): Promise<KikoeruProbe> {
  const baseUrl = normalizeServerUrl(serverUrl);
  const startedAt = performance.now();

  try {
    await requestHealth(baseUrl, options);
  } catch (error) {
    if (options.signal?.aborted) throw error;

    // Older Kikoeru variants may not expose the public health endpoint. Only
    // a missing route falls back to the historically available version API.
    if (requiresLogin(error)) return onlineProbe(startedAt, null);
    if (!isMissingEndpointError(error)) {
      if (error instanceof KikoeruClientError) throw error;
      return offlineProbe(startedAt);
    }

    try {
      return onlineProbe(startedAt, await requestVersion(baseUrl, options));
    } catch (fallbackError) {
      if (options.signal?.aborted) throw fallbackError;
      if (requiresLogin(fallbackError)) return onlineProbe(startedAt, null);
      if (fallbackError instanceof KikoeruClientError) throw fallbackError;
      return offlineProbe(startedAt);
    }
  }

  // Health is the authoritative reachability signal. `/api/version` can be
  // protected by JWT, absent, or shaped differently across releases; version
  // enrichment must not turn an online server into an authentication error.
  let version: string | null = null;
  try {
    version = await requestVersion(baseUrl, options);
  } catch (error) {
    if (options.signal?.aborted) throw error;
  }

  return onlineProbe(startedAt, version);
}

async function requestVersion(baseUrl: string, options: KikoeruClientOptions): Promise<string> {
  const response = await requestJson(baseUrl, "/api/version", versionResponseSchema, options);
  const version = readVersion(response);
  if (!version) {
    throw new KikoeruClientError("Kikoeru 版本响应格式无效。", {
      code: "invalid_response",
    });
  }
  return version;
}

function readVersion(response: z.infer<typeof versionResponseSchema>): string | null {
  if (typeof response === "string") return cleanString(response);
  if (typeof response.version === "string") return cleanString(response.version);
  if (response.version && typeof response.version === "object") {
    return cleanString(response.version.current);
  }
  return cleanString(response.current);
}

function onlineProbe(startedAt: number, version: string | null): KikoeruProbe {
  return {
    version,
    online: true,
    latencyMs: elapsedMilliseconds(startedAt),
  };
}

function offlineProbe(startedAt: number): KikoeruProbe {
  return {
    version: null,
    online: false,
    latencyMs: elapsedMilliseconds(startedAt),
  };
}

function elapsedMilliseconds(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

function requiresLogin(error: unknown): boolean {
  return error instanceof KikoeruClientError && (error.status === 401 || error.status === 403);
}

function isMissingEndpointError(error: unknown): boolean {
  return error instanceof KikoeruClientError
    && error.code === "http"
    && (error.status === 404 || error.status === 405);
}

async function requestHealth(baseUrl: string, options: KikoeruClientOptions): Promise<void> {
  await requestWithTimeout(baseUrl, "/api/health", options, async (url, signal) => {
    if (options.fetchJson) {
      await options.fetchJson(url);
      return;
    }
    await defaultFetchSuccess(url, {
      fetchImpl: options.fetchImpl,
      signal,
      token: options.token,
    });
  });
}

export async function fetchKikoeruTags(
  serverUrl: string,
  options: KikoeruClientOptions = {},
): Promise<KikoeruTag[]> {
  const baseUrl = normalizeServerUrl(serverUrl);
  // The public ASMR.ONE directory requires the trailing slash, even for anonymous reads.
  const asmr = isAsmrServerUrl(baseUrl);
  const rows = await requestJson(baseUrl, asmr ? "/api/tags/" : "/api/tags", z.array(namedEntitySchema),
    catalogRequestOptions(baseUrl, options));
  const names = new Set<string>();
  const duplicates = new Set<string>();
  if (asmr) for (const row of rows) {
    const name = row.name?.trim();
    if (!name) continue;
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  const tags = new Map<number, KikoeruTag>();
  for (const row of rows) {
    const id = Number(row.id);
    const name = row.name?.trim();
    const count = row.count == null ? undefined : Number(row.count);
    if (!name || !Number.isSafeInteger(id) || id <= 0 || tags.has(id)) continue;
    if (count !== undefined && (!Number.isSafeInteger(count) || count <= 0)) continue;
    // Two distinct tag IDs can have the same Chinese translation. Search by a distinct alias when available.
    const translations = asmr && row.i18n ? tagTranslationsSchema.safeParse(row.i18n).data : undefined;
    const aliases = [...new Set(["ja-jp", "en-us", "zh-cn"].map(locale => translations?.[locale]?.name?.trim())
      .filter((alias): alias is string => Boolean(alias && !names.has(alias) && !alias.includes("$"))))];
    const searchName = duplicates.has(name) ? aliases[0] : undefined;
    tags.set(id, { id, name, count, ...(aliases.length ? { aliases } : {}),
      ...(searchName ? { name: `${name} · ${searchName}`, originalName: name, searchName } : {}) });
  }
  return [...tags.values()].sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a.name.localeCompare(b.name, "zh-CN"));
}

export async function fetchKikoeruWorksPage(
  serverUrl: string,
  params: KikoeruWorksPageParams = {},
  options: KikoeruClientOptions = {},
): Promise<KikoeruWorksPage> {
  const baseUrl = normalizeServerUrl(serverUrl);
  const page = positiveInteger(params.page, 1, "page");
  const pageSize = positiveInteger(params.pageSize, 50, "pageSize");
  const asmr = isAsmrServerUrl(baseUrl);
  let query = params.query?.trim() ?? "";
  if (params.asmrTagNames) {
    if (!asmr || params.tagId !== undefined || params.tagIds || !params.asmrTagNames.length
      || params.asmrTagNames.some(name => !name.trim() || /[$\r\n]/.test(name))) {
      throw new Error("ASMR.ONE 组合标签参数无效。");
    }
    // ASMR.ONE intersects tag names, while the private Kikoeru server expects numeric IDs.
    const filters = params.asmrTagNames.map(name => `$tagw:${name.trim()}$`);
    query = [...filters, query].join(" ").trimEnd();
  }
  const tagId = params.tagId === undefined ? undefined : positiveSafeInteger(params.tagId, "tagId");
  if (query && tagId !== undefined) {
    throw new Error("Kikoeru query 与 tagId 不能同时使用。");
  }
  const sourceKey = normalizeSourceKey(params.sourceKey ?? options.sourceKey ?? baseUrl);
  if (params.tagIds && (asmr || tagId !== undefined || !params.tagIds.length)) {
    throw new Error("Kikoeru 组合标签参数无效。");
  }
  const pageParams = { ...params, page, pageSize, query, tagId };
  const path = buildWorksPath(pageParams, asmr);
  const requestPage = (endpoint: string) =>
    requestJson(baseUrl, endpoint, worksResponseSchema, catalogRequestOptions(baseUrl, options));
  let response;
  try {
    response = await requestPage(path);
  } catch (error) {
    // Some forks expose only /search?keyword=..., while stock Kikoeru reads a path segment.
    if (asmr || params.tagIds || !query || !isMissingEndpointError(error)) throw error;
    response = await requestPage(buildWorksPath(pageParams, false, true));
  }
  const pagination = response.pagination ?? {
    currentPage: page,
    pageSize,
    totalCount: response.works.length,
  };
  const totalPages = pagination.totalCount === 0 ? 0 : Math.ceil(pagination.totalCount / pagination.pageSize);

  return {
    items: response.works.map((work) => mapKikoeruWork(baseUrl, sourceKey, work)),
    currentPage: pagination.currentPage,
    pageSize: pagination.pageSize,
    totalCount: pagination.totalCount,
    totalPages,
  };
}

export async function fetchKikoeruWork(
  serverUrl: string,
  workId: string | number,
  options: KikoeruClientOptions = {},
): Promise<LibraryWorkSummary> {
  const baseUrl = normalizeServerUrl(serverUrl);
  const normalizedWorkId = normalizeUpstreamId(workId, "workId");
  const sourceKey = normalizeSourceKey(options.sourceKey ?? baseUrl);
  const work = await requestJson(
    baseUrl,
    `/api/work/${encodeURIComponent(normalizedWorkId)}`,
    kikoeruWorkSchema,
    catalogRequestOptions(baseUrl, options),
  );
  return mapKikoeruWork(baseUrl, sourceKey, work);
}

/** Reuse the normal work mapping for ASMR playlist pages without fetching each work. */
export function parseKikoeruWorksPage(
  serverUrl: string,
  value: unknown,
  params: Pick<KikoeruWorksPageParams, "page" | "pageSize" | "sourceKey"> = {},
): KikoeruWorksPage {
  const baseUrl = normalizeServerUrl(serverUrl);
  const response = worksResponseSchema.parse(value);
  const pagination = response.pagination ?? {
    currentPage: positiveInteger(params.page, 1, "page"),
    pageSize: positiveInteger(params.pageSize, 48, "pageSize"),
    totalCount: response.works.length,
  };
  const sourceKey = normalizeSourceKey(params.sourceKey ?? baseUrl);
  return {
    items: response.works.map((work) => mapKikoeruWork(baseUrl, sourceKey, work)),
    ...pagination,
    totalPages: Math.ceil(pagination.totalCount / pagination.pageSize),
  };
}

export async function fetchKikoeruTracks(
  serverUrl: string,
  workId: string | number,
  sourceKey: string,
  options: KikoeruClientOptions = {},
): Promise<KikoeruTrackResult> {
  const baseUrl = normalizeServerUrl(serverUrl);
  const normalizedWorkId = normalizeUpstreamId(workId, "workId");
  const normalizedSourceKey = normalizeSourceKey(sourceKey);
  const response = await requestJson(
    baseUrl,
    `/api/tracks/${encodeURIComponent(normalizedWorkId)}${isAsmrServerUrl(baseUrl) ? "?v=2" : ""}`,
    trackResponseSchema,
    catalogRequestOptions(baseUrl, options),
  );
  const tracks = flattenTracks(response, {
    maxDepth: positiveInteger(options.maxTrackDepth, DEFAULT_TRACK_DEPTH_LIMIT, "maxTrackDepth"),
    maxNodes: positiveInteger(options.maxTrackNodes, DEFAULT_TRACK_NODE_LIMIT, "maxTrackNodes"),
  });

  return mapKikoeruTracks(baseUrl, normalizedSourceKey, tracks);
}

/**
 * Compatibility helper for callers that still expect the former all-pages
 * result. It intentionally does not request `/api/tracks`; tracks are loaded
 * only when a work is opened.
 */
export async function fetchKikoeruWorks(
  serverUrl: string,
  options: KikoeruClientOptions = {},
): Promise<LibraryWorkSummary[]> {
  const items: LibraryWorkSummary[] = [];
  let pageNumber = 1;

  while (true) {
    const page = await fetchKikoeruWorksPage(
      serverUrl,
      { page: pageNumber, sourceKey: options.sourceKey },
      options,
    );
    items.push(...page.items);
    if (page.totalPages === 0 || pageNumber >= page.totalPages || page.items.length === 0) break;
    pageNumber += 1;
  }

  return items;
}

interface BuildWorksPathParams extends KikoeruWorksPageParams {
  page: number;
  pageSize: number;
  query: string;
}

function buildWorksPath(params: BuildWorksPathParams, asmr: boolean, queryStringSearch = false): string {
  const query = new URLSearchParams();
  if (queryStringSearch) query.set("keyword", params.query);
  query.set("page", String(params.page));
  query.set("pageSize", String(params.pageSize));
  if (params.sort) query.set("order", asmr
    ? ({ updated: "create_date", release: "release", rating: "rate_average_2dp" } as const)[params.sort]
    : mapSortField(params.sort));
  if (params.order) query.set("sort", params.order);

  if (asmr) {
    if (params.subtitle === false || params.subtitle === "without") {
      throw new KikoeruClientError("ASMR.ONE 暂不支持仅查看无字幕作品，请选择全部或有字幕。", { code: "invalid_response" });
    }
    query.set("subtitle", params.subtitle === true || params.subtitle === "with" ? "1" : "0");
    if (params.query) query.set("includeTranslationWorks", "true");
  } else {
    const lyric = mapSubtitleFilter(params.subtitle);
    if (lyric) query.set("lyric", lyric);
  }

  if (params.tagIds) {
    // Number17 advanced search intersects exact tags (3) with an optional text (1) or code (5) condition.
    const conditions = params.tagIds.map(id => ({ t: 3, d: String(positiveSafeInteger(id, "tagIds")) }));
    if (params.query) {
      const code = /^(?:RJ|BJ|VJ|CC)?\d{6,8}$/i.test(params.query);
      conditions.push({ t: code ? 5 : 1, d: code ? params.query.toUpperCase() : params.query });
    }
    query.set("isAdvance", "1");
    query.set("keyword", JSON.stringify(conditions));
    return `/api/search?${query}`;
  }
  const endpoint = params.tagId !== undefined
    ? `/api/tags/${encodeURIComponent(String(params.tagId))}/works`
    : params.query
      ? queryStringSearch ? "/api/search" : `/api/search/${encodeURIComponent(params.query)}`
      : "/api/works";
  return `${endpoint}?${query.toString()}`;
}

function mapSortField(sort: KikoeruSort): string {
  switch (sort) {
    case "updated":
      return "created_at";
    case "release":
      return "release";
    case "rating":
      return "rate_average_2dp";
  }
}

function mapSubtitleFilter(filter: KikoeruWorksPageParams["subtitle"]): string | null {
  if (filter === true || filter === "with") return "ai_local";
  if (filter === false || filter === "without") return "no";
  return null;
}

function mapKikoeruWork(
  baseUrl: string,
  sourceKey: string,
  work: KikoeruWork,
): LibraryWorkSummary {
  const workId = String(work.id);
  const asmr = isAsmrServerUrl(baseUrl);
  const circle = cleanString(work.circle?.name) ?? cleanString(work.name);
  const voiceActors = (work.vas ?? []).map((voice) => cleanString(voice.name)).filter(isNonEmptyString);
  const genres = (work.tags ?? []).map((tag) => cleanString(tag.name)).filter(isNonEmptyString);
  const rjCode = extractDlsiteCode(work) ?? (asmr ? extractDlsiteCode({ ...work, product_id: work.source_id }) : null);
  const durationPaths = Object.keys(work.memo?.duration ?? {});
  const audioCount = durationPaths.filter((path) => isAudioPath(path)).length;
  const videoCount = durationPaths.filter((path) => isVideoPath(path)).length;
  const duration = work.memo?.totalDuration ?? (asmr ? work.duration : null);
  const totalDurationMs = duration == null ? null : Math.round(duration * 1000);
  const coverPath = asmr
    ? resolveResourceUrl(baseUrl, work.mainCoverUrl || `/api/cover/${encodeURIComponent(workId)}.jpg?type=main`)
    : `${baseUrl}/api/cover/${encodeURIComponent(workId)}`;

  return {
    id: scopedWorkId(sourceKey, workId),
    sourceType: "kikoeru",
    externalId: rjCode ?? workId,
    rjCode,
    workKind: "folder",
    language: "ja",
    creator: circle,
    title: cleanString(work.title) ?? cleanString(work.name) ?? `Kikoeru ${workId}`,
    coverPath,
    rootPaths: [baseUrl],
    audioCount,
    imageCount: 0,
    videoCount,
    mediaCountsKnown: audioCount + videoCount > 0,
    hasSubtitles: asmr ? Boolean(work.has_subtitle) : Boolean(cleanString(work.lyric_status)),
    progress: 0,
    mediaFiles: [],
    subtitleFiles: [],
    metadataJson: {
      ...work,
      provider: "kikoeru",
      kikoeruWorkId: workId,
      circle,
      voiceActors,
      genres,
      durationMs: totalDurationMs,
      totalDurationMs,
    },
  };
}

interface FlatKikoeruTrack {
  type: string;
  relativePath: string;
  hash: string;
  mediaStreamUrl?: string;
  mediaDownloadUrl?: string;
  durationSeconds?: number;
}

function mapKikoeruTracks(
  baseUrl: string,
  sourceKey: string,
  tracks: FlatKikoeruTrack[],
): KikoeruTrackResult {
  const subtitleFiles: LibrarySubtitleItem[] = tracks
    .filter((track) => track.type === "text" && isSubtitlePath(track.relativePath))
    .map((track) => {
      const url = mediaUrl(baseUrl, track);
      return {
        id: scopedResourceId(sourceKey, "subtitle", track.hash),
        path: url,
        relativePath: track.relativePath,
        url,
      };
    });

  const mediaFiles: LibraryMediaItem[] = tracks.flatMap((track) => {
    const type = mediaType(track.type, track.relativePath);
    if (!type) return [];
    const url = mediaUrl(baseUrl, track);
    const item: LibraryMediaItem = {
      id: scopedResourceId(sourceKey, "media", track.hash),
      type,
      path: url,
      relativePath: track.relativePath,
      url,
      streamUrl: null,
      durationMs: track.durationSeconds == null ? null : Math.round(track.durationSeconds * 1000),
      matchedSubtitle: type === "audio" || type === "video" ? findMatchingSubtitle(track.relativePath, subtitleFiles) ?? null : null,
    };
    return [item];
  });

  return {
    mediaFiles,
    subtitleFiles,
    audioCount: mediaFiles.filter((file) => file.type === "audio").length,
    imageCount: mediaFiles.filter((file) => file.type === "image").length,
    videoCount: mediaFiles.filter((file) => file.type === "video").length,
    hasSubtitles: subtitleFiles.length > 0,
  };
}

function mediaType(type: string, relativePath: string): LibraryMediaItem["type"] | null {
  // Some Kikoeru releases classify MP4 files as audio in the track tree.
  if ((type === "audio" || type === "video" || type === "other") && isVideoPath(relativePath)) return "video";
  if (type === "audio" || type === "image" || type === "video") return type;
  return null;
}

function mediaUrl(baseUrl: string, track: FlatKikoeruTrack): string {
  const upstreamUrl = track.mediaStreamUrl ?? track.mediaDownloadUrl;
  if (!upstreamUrl) {
    throw new KikoeruClientError(`Kikoeru 媒体节点缺少 URL：${track.relativePath}`, {
      code: "invalid_response",
    });
  }
  return resolveResourceUrl(baseUrl, upstreamUrl);
}

function flattenTracks(
  roots: unknown[],
  limits: { maxDepth: number; maxNodes: number },
): FlatKikoeruTrack[] {
  const flattened: FlatKikoeruTrack[] = [];
  const stack = roots
    .map((node) => ({ node, parentPath: "", depth: 0 }))
    .reverse();
  let visitedNodes = 0;

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    visitedNodes += 1;
    if (visitedNodes > limits.maxNodes) {
      throw new KikoeruClientError(`Kikoeru 音轨树超过节点上限（${limits.maxNodes}）。`, {
        code: "limit_exceeded",
      });
    }
    if (current.depth > limits.maxDepth) {
      throw new KikoeruClientError(`Kikoeru 音轨树超过层级上限（${limits.maxDepth}）。`, {
        code: "limit_exceeded",
      });
    }

    const node = parseSchema(trackNodeSchema, current.node, "tracks node");
    const relativePath = current.parentPath ? `${current.parentPath}/${node.title}` : node.title;
    if (node.type === "folder") {
      const children = node.children ?? [];
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push({ node: children[index], parentPath: relativePath, depth: current.depth + 1 });
      }
      continue;
    }
    if (!node.hash || (!node.mediaStreamUrl && !node.mediaDownloadUrl)) continue;
    flattened.push({
      type: node.type,
      relativePath,
      hash: node.hash,
      mediaStreamUrl: node.mediaStreamUrl,
      mediaDownloadUrl: node.mediaDownloadUrl,
      durationSeconds: node.duration,
    });
  }

  return flattened;
}

function catalogRequestOptions(baseUrl: string, options: KikoeruClientOptions): KikoeruClientOptions {
  return options.timeoutMs === undefined && isAsmrServerUrl(baseUrl)
    ? { ...options, timeoutMs: ASMR_API_TIMEOUT_MS }
    : options;
}

async function requestJson<T>(
  baseUrl: string,
  path: string,
  schema: ZodType<T>,
  options: KikoeruClientOptions,
): Promise<T> {
  return requestWithTimeout(baseUrl, path, options, async (url, signal) => {
    const raw = options.fetchJson
      ? await options.fetchJson(url)
      : await defaultFetchJson(url, {
          fetchImpl: options.fetchImpl,
          signal,
          token: options.token,
        });
    return parseSchema(schema, raw, path);
  });
}

async function requestWithTimeout<T>(
  baseUrl: string,
  path: string,
  options: KikoeruClientOptions,
  request: (url: string, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  // API routes belong below the configured reverse-proxy mount.
  const url = `${baseUrl}${path}`;
  const timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
  const requestController = new AbortController();
  const timeout = setTimeout(() => {
    requestController.abort(new DOMException("Kikoeru 请求超时。", "TimeoutError"));
  }, timeoutMs);
  const abortFromCaller = () => requestController.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", abortFromCaller, { once: true });

  if (options.signal?.aborted) abortFromCaller();

  try {
    if (requestController.signal.aborted) {
      throw requestController.signal.reason ?? abortError();
    }
    return await raceWithAbort(request(url, requestController.signal), requestController.signal);
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
}

async function defaultFetchJson(
  url: string,
  options: { fetchImpl?: typeof fetch; signal: AbortSignal; token?: string },
): Promise<unknown> {
  const response = await defaultFetchResponse(url, options, "application/json");
  return response.json();
}

async function defaultFetchSuccess(
  url: string,
  options: { fetchImpl?: typeof fetch; signal: AbortSignal; token?: string },
): Promise<void> {
  const response = await defaultFetchResponse(url, options, "text/plain, application/json");
  // Consume the body so Node can reuse the connection. The health endpoint in
  // Stock Kikoeru returns plain text (`OK`).
  await response.text();
}

async function defaultFetchResponse(
  url: string,
  options: { fetchImpl?: typeof fetch; signal: AbortSignal; token?: string },
  accept: string,
): Promise<Response> {
  const headers = new Headers({ Accept: accept });
  const token = options.token?.trim();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await (options.fetchImpl ?? fetch)(url, {
    headers,
    signal: options.signal,
    cache: "no-store",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new KikoeruClientError(`Kikoeru 请求失败：HTTP ${response.status}`, {
      code: "http",
      status: response.status,
    });
  }
  return response;
}

function raceWithAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function parseSchema<T>(schema: ZodType<T>, value: unknown, endpoint: string): T {
  try {
    return schema.parse(value);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new KikoeruClientError(`Kikoeru 响应格式无效：${endpoint}`, {
        code: "invalid_response",
        cause: error,
      });
    }
    throw error;
  }
}

function normalizeServerUrl(serverUrl: string): string {
  try {
    return normalizeKikoeruBaseUrl(serverUrl);
  } catch (error) {
    throw new KikoeruClientError(error instanceof Error ? error.message : "服务地址无效。", { code: "invalid_url", cause: error });
  }
}

function resolveResourceUrl(baseUrl: string, value: string): string {
  let resolved: URL;
  try {
    resolved = new URL(value, `${baseUrl}/`);
  } catch (error) {
    throw new KikoeruClientError("Kikoeru 返回了无效 URL。", { code: "unsafe_url", cause: error });
  }
  if (!isAllowedKikoeruResourceUrl(baseUrl, resolved.toString())) {
    throw new KikoeruClientError("Kikoeru 返回了未授权的媒体地址。", { code: "unsafe_url" });
  }
  // Stock servers emit /api/media/... even when a proxy publishes them under /kikoeru/.
  // Offload paths such as /media/... are separately configured at the proxy origin.
  const base = new URL(baseUrl);
  if (base.pathname !== "/" && resolved.pathname.startsWith("/api/")
    && !resolved.pathname.startsWith(`${base.pathname}/api/`) && resolved.origin === base.origin) {
    resolved.pathname = `${base.pathname}${resolved.pathname}`;
  }
  return resolved.toString();
}

function extractDlsiteCode(work: KikoeruWork): string | null {
  for (const candidate of [work.rjCode, work.rj_code, work.product_id]) {
    const normalized = candidate?.trim().toUpperCase();
    if (normalized && /^(?:RJ|BJ|VJ)\d{6,8}$/.test(normalized)) return normalized;
  }
  return null;
}

function scopedWorkId(sourceKey: string, workId: string): string {
  return `kikoeru:${encodeURIComponent(sourceKey)}:${encodeURIComponent(workId)}`;
}

function scopedResourceId(sourceKey: string, type: "media" | "subtitle", resourceId: string): string {
  return `kikoeru:${encodeURIComponent(sourceKey)}:${type}:${encodeURIComponent(resourceId)}`;
}

function normalizeSourceKey(value: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error("Kikoeru sourceKey 不能为空。");
  if (normalized.length > 256) throw new Error("Kikoeru sourceKey 过长。");
  return normalized;
}

function normalizeUpstreamId(value: string | number, label: string): string {
  const normalized = String(value).trim();
  if (!normalized) throw new Error(`Kikoeru ${label} 不能为空。`);
  if (normalized.length > 256) throw new Error(`Kikoeru ${label} 过长。`);
  return normalized;
}

function positiveInteger(value: number | undefined, fallback: number, label: string): number {
  const normalized = value ?? fallback;
  if (!Number.isInteger(normalized) || normalized <= 0) {
    throw new Error(`Kikoeru ${label} 必须是正整数。`);
  }
  return normalized;
}

function positiveSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Kikoeru ${label} 必须是正安全整数。`);
  }
  return value;
}

function cleanString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function isNonEmptyString(value: string | null): value is string {
  return value !== null;
}

function isSubtitlePath(filePath: string): boolean {
  return /\.(?:lrc|srt|vtt|ass)$/i.test(filePath);
}

function isAudioPath(filePath: string): boolean {
  return /\.(?:wav|mp3|flac|m4a|ogg)$/i.test(filePath);
}

function isVideoPath(filePath: string): boolean {
  return /\.(?:mp4|webm|mkv)$/i.test(filePath);
}

function abortError(): DOMException {
  return new DOMException("请求已取消。", "AbortError");
}

export type {
  KikoeruProbe,
  KikoeruSort,
  KikoeruTrackResult,
  KikoeruWorksPage,
  KikoeruWorksPageParams,
} from "../../shared/kikoeru.js";
