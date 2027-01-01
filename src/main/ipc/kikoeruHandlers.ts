import type { LibraryRootSummary } from "../../shared/types.js";
import type { KikoeruTag } from "../../shared/kikoeru.js";
import { isAsmrServerUrl, kikoeruAccountKey, normalizeKikoeruBaseUrl } from "../../shared/kikoeruProvider.js";

export type KikoeruErrorCode = "offline" | "auth_required" | "incompatible";

export interface KikoeruProbeResult {
  version: string | null;
  online: boolean;
  latencyMs?: number;
}

export interface KikoeruConnectPayload {
  serverUrl: string;
  rootId?: number;
  switchSource?: boolean;
  name?: string;
  username?: string;
  password?: string;
}

export interface KikoeruCredentials {
  username: string;
  password: string;
}

export interface PreparedKikoeruConnection {
  commit: () => void;
}

export interface KikoeruConnectionContext {
  asmrAccountSourceUrl?: string;
}

export interface KikoeruRootPayload {
  rootId: number;
}

export interface KikoeruWorksPagePayload extends KikoeruRootPayload {
  page?: number;
  pageSize?: number;
  query?: string;
  tagId?: number;
  tagIds?: number[];
  asmrTagNames?: string[];
  sort?: "updated" | "release" | "rating";
  order?: "asc" | "desc";
  subtitle?: "all" | "with" | "without";
}

export interface KikoeruWorkPayload extends KikoeruRootPayload {
  workId: string | number;
}

export interface KikoeruWorksPageParams {
  page: number;
  pageSize: number;
  query?: string;
  tagId?: number;
  tagIds?: number[];
  asmrTagNames?: string[];
  sort?: "updated" | "release" | "rating";
  order?: "asc" | "desc";
  subtitle?: "all" | "with" | "without";
  sourceKey: string;
}

interface KikoeruRootRepository {
  updateKikoeruAddress(rootId: number, serverUrl: string): void;
  switchKikoeruSource(serverUrl: string, displayName?: string): number;
  upsertRoot(rootPath: string, type: "kikoeru", displayName?: string): number;
  getById(rootId: number): LibraryRootSummary | null;
  markAvailable(rootId: number): void;
  markUnreachable(rootId: number, reason: string): void;
}

interface CreateKikoeruHandlersOptions<TWorksPage, TWork, TTracks> {
  roots: KikoeruRootRepository;
  probe: (serverUrl: string) => Promise<unknown>;
  listWorks: (serverUrl: string, params: KikoeruWorksPageParams) => Promise<TWorksPage>;
  listTags: (serverUrl: string) => Promise<KikoeruTag[]>;
  getWork: (serverUrl: string, workId: string, sourceKey: string) => Promise<TWork>;
  getTracks: (serverUrl: string, workId: string, sourceKey: string) => Promise<TTracks>;
  prepareConnection?: (serverUrl: string, credentials?: KikoeruCredentials, asmrAccountSourceUrl?: string) => Promise<PreparedKikoeruConnection>;
  saveConnection?: <T>(operation: () => T) => T;
  now?: () => number;
}

export class KikoeruIpcError extends Error {
  readonly code: KikoeruErrorCode;

  constructor(code: KikoeruErrorCode, message: string, options?: ErrorOptions) {
    super(`KIKOERU_ERROR:${code}:${message}`, options);
    this.name = "KikoeruIpcError";
    this.code = code;
  }
}

/**
 * 跨进程序列化可能丢失 Error 的自定义字段，可通过稳定的消息前缀解析。
 */
export function getKikoeruErrorCode(error: unknown): KikoeruErrorCode | null {
  if (error instanceof KikoeruIpcError) return error.code;

  const explicitCode = readStringProperty(error, "code");
  if (isKikoeruErrorCode(explicitCode)) return explicitCode;

  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const prefixedCode = /KIKOERU_ERROR:(offline|auth_required|incompatible):/.exec(message)?.[1];
  return isKikoeruErrorCode(prefixedCode) ? prefixedCode : null;
}

export function createKikoeruHandlers<TWorksPage, TWork, TTracks>({
  roots,
  probe,
  listWorks,
  listTags,
  getWork,
  getTracks,
  prepareConnection,
  saveConnection = (operation) => operation(),
  now = () => Date.now(),
}: CreateKikoeruHandlersOptions<TWorksPage, TWork, TTracks>) {
  function isCurrentRoute(root: LibraryRootSummary): boolean {
    const current = roots.getById(root.id);
    return Boolean(current && current.type === "kikoeru" && current.status !== "removed"
      && kikoeruAccountKey(current.path) === root.path);
  }

  async function runForRoot<TResult>(
    payload: KikoeruRootPayload,
    request: (root: LibraryRootSummary, sourceKey: string) => Promise<TResult>,
  ): Promise<TResult> {
    const root = resolveKikoeruRoot(roots, payload);
    try {
      const result = await request(root, sourceKeyForRoot(root.id));
      if (isCurrentRoute(root)) roots.markAvailable(root.id);
      return result;
    } catch (error) {
      const classified = classifyKikoeruError(error);
      if (isCurrentRoute(root)) roots.markUnreachable(root.id, stripKikoeruErrorPrefix(classified.message));
      throw classified;
    }
  }

  return {
    connect: async (payload: KikoeruConnectPayload, context?: KikoeruConnectionContext): Promise<{ root: LibraryRootSummary; probe: KikoeruProbeResult }> => {
      const serverUrl = normalizeKikoeruServerUrl(readRequiredString(payload, "serverUrl", "Kikoeru 服务地址"));
      // A legacy address may be replaced, but only the new address is contacted.
      const existingRoot = payload.rootId === undefined ? null : resolveKikoeruRoot(roots, { rootId: payload.rootId }, kikoeruAccountKey);
      const displayName = normalizeOptionalName(payload?.name) ?? new URL(serverUrl).host;
      const credentials = normalizeCredentials(payload);
      const startedAt = now();
      let probeResult: KikoeruProbeResult;
      try {
        probeResult = normalizeProbeResult(await probe(serverUrl), Math.max(0, now() - startedAt));
      } catch (error) {
        throw classifyKikoeruError(error);
      }
      if (!probeResult.online) {
        throw new KikoeruIpcError("offline", "Kikoeru 服务当前不可达。");
      }

      try {
        const accountSource = existingRoot && isAsmrServerUrl(existingRoot.path)
          ? existingRoot.path : context?.asmrAccountSourceUrl;
        const prepared = accountSource
          ? await prepareConnection?.(serverUrl, credentials, accountSource)
          : await prepareConnection?.(serverUrl, credentials);
        return saveConnection(() => {
          if (existingRoot && !isCurrentRoute(existingRoot)) {
            throw new KikoeruIpcError("incompatible", "来源已更改，请重新连接。");
          }
          // Editing a route preserves its IDs. Selecting another server restores its own catalog.
          const switchSource = existingRoot && (isAsmrServerUrl(existingRoot.path) !== isAsmrServerUrl(serverUrl)
            || (payload.switchSource === true && !isAsmrServerUrl(serverUrl)));
          const rootId = switchSource
            ? roots.switchKikoeruSource(serverUrl, displayName)
            : existingRoot?.id ?? roots.upsertRoot(serverUrl, "kikoeru", displayName);
          if (existingRoot && !switchSource) roots.updateKikoeruAddress(rootId, serverUrl);
          roots.markAvailable(rootId);
          const root = roots.getById(rootId);
          if (!root) throw new KikoeruIpcError("incompatible", "Kikoeru 来源保存失败。");
          prepared?.commit();
          return { root, probe: probeResult };
        });
      } catch (error) {
        throw classifyKikoeruError(error);
      }
    },

    probe: async (payload: KikoeruRootPayload): Promise<KikoeruProbeResult> =>
      runForRoot(payload, async (root) => {
        const startedAt = now();
        const result = normalizeProbeResult(await probe(root.path), Math.max(0, now() - startedAt));
        if (!result.online) throw new KikoeruIpcError("offline", "Kikoeru 服务当前不可达。");
        return result;
      }),

    listWorks: async (payload: KikoeruWorksPagePayload): Promise<TWorksPage> => {
      const params = normalizeWorksPagePayload(payload);
      return runForRoot(payload, (root, sourceKey) => listWorks(root.path, { ...params, sourceKey }));
    },

    listTags: async (payload: KikoeruRootPayload) => {
      const root = resolveKikoeruRoot(roots, payload);
      // An unavailable tag directory shouldn't take the works catalog offline.
      return listTags(root.path);
    },

    getWork: async (payload: KikoeruWorkPayload): Promise<TWork> => {
      const workId = normalizeWorkId(payload?.workId);
      return runForRoot(payload, (root, sourceKey) => getWork(root.path, workId, sourceKey));
    },

    getTracks: async (payload: KikoeruWorkPayload): Promise<TTracks> => {
      const workId = normalizeWorkId(payload?.workId);
      return runForRoot(payload, (root, sourceKey) => getTracks(root.path, workId, sourceKey));
    },
  };
}

function normalizeCredentials(payload: KikoeruConnectPayload): KikoeruCredentials | undefined {
  if (payload.username === undefined && payload.password === undefined) return undefined;
  if (typeof payload.username !== "string" || !payload.username.trim() || payload.username.length > 256
    || typeof payload.password !== "string" || !payload.password || payload.password.length > 4096) {
    throw new KikoeruIpcError("auth_required", "请填写 Kikoeru 用户名和密码。");
  }
  return { username: payload.username.trim(), password: payload.password };
}

export function normalizeKikoeruServerUrl(serverUrl: string): string {
  try {
    return normalizeKikoeruBaseUrl(serverUrl);
  } catch (error) {
    throw new KikoeruIpcError("incompatible", error instanceof Error ? error.message : "服务地址无效。", { cause: error });
  }
}

function resolveKikoeruRoot(roots: KikoeruRootRepository, payload: KikoeruRootPayload, normalize = normalizeKikoeruServerUrl): LibraryRootSummary {
  const rootId = normalizePositiveInteger(payload?.rootId, "rootId");
  const root = roots.getById(rootId);
  if (!root || root.status === "removed") {
    throw new KikoeruIpcError("incompatible", "Kikoeru 来源不存在或已被移除。");
  }
  if (root.type !== "kikoeru") {
    throw new KikoeruIpcError("incompatible", "指定的资料来源不是 Kikoeru。");
  }
  return { ...root, path: normalize(root.path) };
}

function normalizeWorksPagePayload(payload: KikoeruWorksPagePayload): Omit<KikoeruWorksPageParams, "sourceKey"> {
  if (!isRecord(payload)) throw new KikoeruIpcError("incompatible", "Kikoeru 分页参数无效。");
  const page = payload.page === undefined ? 1 : normalizePositiveInteger(payload.page, "page");
  const pageSize = payload.pageSize === undefined ? 50 : normalizePositiveInteger(payload.pageSize, "pageSize");
  if (pageSize > 100) throw new KikoeruIpcError("incompatible", "pageSize 不能超过 100。");

  if (payload.query !== undefined && typeof payload.query !== "string") {
    throw new KikoeruIpcError("incompatible", "query 必须是字符串。");
  }
  const query = payload.query?.trim();
  if (query && query.length > 300) throw new KikoeruIpcError("incompatible", "搜索内容不能超过 300 个字符。");
  const tagId = payload.tagId === undefined ? undefined : normalizePositiveInteger(payload.tagId, "tagId");
  if (query && tagId !== undefined) {
    throw new KikoeruIpcError("incompatible", "query 与 tagId 不能同时使用。");
  }
  if (payload.tagIds !== undefined && (tagId !== undefined || !Array.isArray(payload.tagIds) || !payload.tagIds.length)) {
    throw new KikoeruIpcError("incompatible", "标签筛选参数无效。");
  }
  const tagIds = payload.tagIds && [...new Set(payload.tagIds.map(id => normalizePositiveInteger(id, "tagIds")))];
  const names = payload.asmrTagNames;
  if (names !== undefined && (tagId !== undefined || tagIds || !Array.isArray(names) || !names.length
    || names.some(name => typeof name !== "string" || !name.trim() || /[$\r\n]/.test(name)))) {
    throw new KikoeruIpcError("incompatible", "ASMR.ONE 标签筛选参数无效。");
  }
  if (payload.sort !== undefined && !["updated", "release", "rating"].includes(payload.sort)) {
    throw new KikoeruIpcError("incompatible", "sort 参数无效。");
  }
  if (payload.order !== undefined && payload.order !== "asc" && payload.order !== "desc") {
    throw new KikoeruIpcError("incompatible", "order 参数无效。");
  }
  if (payload.subtitle !== undefined && !["all", "with", "without"].includes(payload.subtitle)) {
    throw new KikoeruIpcError("incompatible", "subtitle 参数无效。");
  }

  return {
    page,
    pageSize,
    ...(query ? { query } : {}),
    ...(tagId !== undefined ? { tagId } : {}),
    ...(tagIds ? { tagIds } : {}),
    ...(names ? { asmrTagNames: [...new Set(names.map(name => name.trim()))] } : {}),
    ...(payload.sort ? { sort: payload.sort } : {}),
    ...(payload.order ? { order: payload.order } : {}),
    ...(payload.subtitle && payload.subtitle !== "all" ? { subtitle: payload.subtitle } : {}),
  };
}

function normalizeWorkId(value: unknown): string {
  const normalized = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!normalized || normalized.length > 128 || !/^[A-Za-z0-9_-]+$/.test(normalized)) {
    throw new KikoeruIpcError("incompatible", "workId 参数无效。");
  }
  return normalized;
}

function normalizeProbeResult(value: unknown, measuredLatencyMs: number): KikoeruProbeResult {
  if (!isRecord(value)) throw new KikoeruIpcError("incompatible", "Kikoeru 探活响应格式不兼容。");
  const online = typeof value.online === "boolean" ? value.online : true;
  const version = readProbeVersion(value);
  const latencyMs = typeof value.latencyMs === "number" && Number.isFinite(value.latencyMs)
    ? Math.max(0, Math.round(value.latencyMs))
    : Math.round(measuredLatencyMs);
  return { version, online, latencyMs };
}

function readProbeVersion(value: Record<string, unknown>): string | null {
  for (const candidate of [value.version, value.current]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  if (isRecord(value.version) && typeof value.version.current === "string" && value.version.current.trim()) {
    return value.version.current.trim();
  }
  return null;
}

function classifyKikoeruError(error: unknown): KikoeruIpcError {
  const knownCode = getKikoeruErrorCode(error);
  if (knownCode) return error instanceof KikoeruIpcError
    ? error
    : new KikoeruIpcError(knownCode, cleanErrorMessage(error), { cause: error });

  const status = readNumericProperty(error, "status") ?? readNumericProperty(error, "statusCode");
  const message = cleanErrorMessage(error);
  if (status === 401 || status === 403 || /\b(?:401|403)\b|unauthori[sz]ed|forbidden|jwt|token|auth(?:entication)? required/i.test(message)) {
    return new KikoeruIpcError("auth_required", "Kikoeru 需要登录或访问令牌。", { cause: error });
  }
  if (
    (typeof status === "number" && (status >= 500 || status === 408 || status === 429)) ||
    /fetch failed|failed to fetch|network|e(?:conn|host|net)|enotfound|etimedout|und_err|timeout|socket|offline|不可达|连接失败|网络|超时|断开/i.test(message)
  ) {
    return new KikoeruIpcError("offline", message || "Kikoeru 服务当前不可达。", { cause: error });
  }
  return new KikoeruIpcError("incompatible", message || "Kikoeru 响应与当前播放器不兼容。", { cause: error });
}

function sourceKeyForRoot(rootId: number): string {
  return `root-${rootId}`;
}

function normalizeOptionalName(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string") throw new KikoeruIpcError("incompatible", "Kikoeru 来源名称必须是字符串。");
  const normalized = value.trim();
  if (!normalized) return null;
  if (normalized.length > 100) throw new KikoeruIpcError("incompatible", "Kikoeru 来源名称不能超过 100 个字符。");
  return normalized;
}

function readRequiredString(payload: unknown, key: string, label: string): string {
  if (!isRecord(payload) || typeof payload[key] !== "string" || !payload[key].trim()) {
    throw new KikoeruIpcError("incompatible", `请填写${label}。`);
  }
  return payload[key].trim();
}

function normalizePositiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new KikoeruIpcError("incompatible", `${label} 必须是正整数。`);
  }
  return value;
}

function readStringProperty(value: unknown, key: string): string | null {
  return isRecord(value) && typeof value[key] === "string" ? value[key] : null;
}

function readNumericProperty(value: unknown, key: string): number | null {
  return isRecord(value) && typeof value[key] === "number" ? value[key] : null;
}

function cleanErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return stripKikoeruErrorPrefix(message).trim();
}

function stripKikoeruErrorPrefix(message: string): string {
  return message.replace(/^KIKOERU_ERROR:(?:offline|auth_required|incompatible):/, "");
}

function isKikoeruErrorCode(value: unknown): value is KikoeruErrorCode {
  return value === "offline" || value === "auth_required" || value === "incompatible";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
