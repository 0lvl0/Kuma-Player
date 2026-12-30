import { createHash, randomUUID } from "node:crypto";
import type { LibraryMediaItem, LibraryWorkSummary } from "../../shared/types.js";
import type { VoiceComicConnectionSettings, VoiceComicPublicConfig, VoiceComicRememberWorkInput, VoiceComicRememberWorkResult, VoiceComicScanResult, VoiceComicScanStatus } from "../../shared/voiceComics.js";
import type { KikoeruSecretEncryption } from "./kikoeruAuth.js";
import type { SqliteVoiceComicStorage, SavedVoiceComicConfig } from "../security/voiceComicStorage.js";
import { normalizeVoiceComicServiceUrl } from "../security/voiceComicConfig.js";
import { VoiceComicCoverPassthroughError, type VoiceComicCoverCache, type VoiceComicCoverImage } from "./voiceComicCoverCache.js";

const maxJsonBytes = 8 * 1024 * 1024;
const fileIdPattern = /^voice-comic-file[-:][a-f0-9]{64}$/;
const workIdPattern = /^voice-comic:(?:(?:RJ|BJ|VJ)\d{6,9}|local-[a-f0-9]{64})$/;
const codePattern = /^(?:RJ|BJ|VJ)\d{6,9}$/;
const sourceIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

export class VoiceComicClientError extends Error {}
class ScanUnavailableError extends VoiceComicClientError {}
interface Session { config: SavedVoiceComicConfig; token: string; signature: string }
type ResourceKind = "media" | "asset" | "cover";
type Storage = Pick<SqliteVoiceComicStorage, "getConfig" | "getSaved" | "otherServiceUrls" | "saveConfig" | "remember" | "recent" | "mergeHistory">;

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function text(value: unknown, limit = 4096): string | null {
  return typeof value === "string" && value.trim() && value.length <= limit ? value.trim() : null;
}
function duration(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
function own(value: unknown, key: string): unknown {
  const record = object(value);
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}
function invalidResponse(): never { throw new VoiceComicClientError("音声漫画服务数据格式不兼容，请刷新后重试。"); }

function scanTimestamp(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return invalidResponse();
  return new Date(value).toISOString();
}

function parseScanStatus(value: unknown): VoiceComicScanStatus {
  const status = object(value);
  if (!status || typeof status.running !== "boolean"
    || (status.lastError !== null && typeof status.lastError !== "string")) return invalidResponse();
  return {
    running: status.running,
    lastStartedAt: scanTimestamp(status.lastStartedAt),
    lastCompletedAt: scanTimestamp(status.lastCompletedAt),
    lastError: status.lastError ? "扫描未完成，现有目录已保留。请检查 NAS 来源目录和服务日志。" : null,
  };
}

function signature(config: SavedVoiceComicConfig): string { return JSON.stringify([config.sourceId, config.serviceUrl, config.encryptedToken]); }
function scoped(sourceId: string, kind: "work" | "media", remoteId: string): string {
  return `voice-comic:${sourceId}:${kind}:${remoteId}`;
}
function resourceUrl(sourceId: string, kind: ResourceKind, id: string): string {
  return `voice-comic://${kind}/${sourceId}/${encodeURIComponent(id)}`;
}

async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) invalidResponse();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > maxBytes) invalidResponse();
      chunks.push(next.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return invalidResponse(); }
}
function remoteResource(value: unknown, sourceId: string): { url: string; id: string; kind: ResourceKind } {
  if (typeof value !== "string" || /[\\\s\u0000-\u001f\u007f?#]/.test(value)) invalidResponse();
  const match = /^\/api\/(?:(media|assets)\/([^/]+)|voice-comic\/covers\/([^/]+))$/.exec(value);
  if (!match) invalidResponse();
  let id: string;
  try { id = decodeURIComponent(match[3] ?? match[2]!); } catch { return invalidResponse(); }
  const kind = match[3] ? "cover" : match[1] === "assets" ? "asset" : "media";
  if (!(kind === "cover" ? codePattern : fileIdPattern).test(id)) invalidResponse();
  return { url: resourceUrl(sourceId, kind, id), id, kind };
}

export class VoiceComicClient {
  private readonly catalog = new Map<string, LibraryWorkSummary>();
  private setupInProgress = false;

  constructor(private readonly storage: Storage, private readonly encryption: KikoeruSecretEncryption,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly coverCache?: Pick<VoiceComicCoverCache, "getOrFetch">,
    private readonly isEnabled: () => boolean = () => true) {}

  config(): VoiceComicPublicConfig {
    const saved = this.savedConfig();
    return { configured: Boolean(saved), sourceId: saved?.sourceId ?? null, serviceUrl: saved?.serviceUrl ?? "", hasToken: Boolean(saved?.encryptedToken) };
  }

  connection(): VoiceComicConnectionSettings {
    const config = this.config();
    const otherServiceUrls = this.storage.otherServiceUrls();
    return { configured: config.configured, needsSetup: !config.configured, serviceUrl: config.serviceUrl,
      ...(otherServiceUrls.length ? { otherServiceUrls } : {}) };
  }

  async configureFromSettings(input: unknown): Promise<VoiceComicConnectionSettings> {
    if (this.setupInProgress) throw new VoiceComicClientError("正在验证音声漫画服务，请稍候。");
    const fields = object(input);
    let serviceUrl: string;
    try { serviceUrl = normalizeVoiceComicServiceUrl(text(fields?.serviceUrl, 2048) ?? ""); }
    catch (error) { throw new VoiceComicClientError((error as Error).message); }
    const token = fields?.token === undefined ? undefined : text(fields.token, 1024);
    if (token === null || (token !== undefined && !/^[A-Za-z0-9_-]{32,256}$/.test(token))) {
      throw new VoiceComicClientError("音声漫画访问密钥格式无效。");
    }
    this.assertSecureStorage();
    this.setupInProgress = true;
    try {
      await this.saveVerifiedConfig(serviceUrl, token);
      return this.connection();
    } finally {
      this.setupInProgress = false;
    }
  }

  private async saveVerifiedConfig(normalized: string, token?: string): Promise<void> {
    const previous = this.storage.getConfig();
    const saved = previous?.serviceUrl === normalized ? previous : this.storage.getSaved(normalized);
    let config = saved;
    if (token) {
      let encryptedToken: string;
      try { encryptedToken = this.encryption.encryptString(token).toString("base64"); }
      catch { throw new VoiceComicClientError("无法加密漫画访问密钥，请解锁系统安全存储后重试。"); }
      config = { sourceId: saved?.sourceId ?? randomUUID(), serviceUrl: normalized, encryptedToken };
    }
    if (!config) throw new VoiceComicClientError("请填写该音声漫画服务的访问密钥。");
    await this.verify({ config, token: token ?? this.decryptToken(config), signature: signature(config) }, false);
    this.assertEnabled();
    if (!this.storage.saveConfig(config, previous)) {
      throw new VoiceComicClientError("音声漫画已在另一处配置，请重新打开设置。");
    }
    this.catalog.clear();
  }

  async listWorks(): Promise<LibraryWorkSummary[]> {
    const session = this.session();
    const result = await this.readCatalog(session);
    this.assertCurrent(session);
    this.catalog.clear();
    for (const work of result) this.catalog.set(work.id, work);
    return this.storage.mergeHistory(result, session.config.sourceId);
  }

  async getScanStatus(): Promise<VoiceComicScanStatus | null> {
    try {
      return parseScanStatus(await this.requestJson(this.session(), "/api/admin/scan/status"));
    } catch (error) {
      if (error instanceof ScanUnavailableError) return null;
      throw error;
    }
  }

  async startScan(): Promise<VoiceComicScanResult> {
    const response = object(await this.requestJson(this.session(), "/api/admin/scan", true, undefined, "POST"));
    if (!response || typeof response.accepted !== "boolean") return invalidResponse();
    return { accepted: response.accepted, status: parseScanStatus(response.status) };
  }

  private async readCatalog(session: Session): Promise<LibraryWorkSummary[]> {
    await this.verify(session);
    const result: LibraryWorkSummary[] = [];
    const ids = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < 1000; page += 1) {
      const query = new URLSearchParams({ limit: "200" });
      if (cursor) query.set("cursor", cursor);
      const response = object(await this.requestJson(session, `/api/works?${query}`));
      if (!response || !Array.isArray(response.items) || response.items.length > 200) invalidResponse();
      for (const raw of response.items) {
        const work = this.parseWork(raw, session.config.sourceId);
        if (ids.has(work.id)) invalidResponse();
        ids.add(work.id); result.push(work);
      }
      if (response.nextCursor == null) return result;
      if (typeof response.nextCursor !== "string" || !response.nextCursor || response.nextCursor.length > 4096
        || !response.items.length || cursors.has(response.nextCursor)) invalidResponse();
      cursor = response.nextCursor; cursors.add(cursor);
    }
    return invalidResponse();
  }

  recentWorks(): LibraryWorkSummary[] {
    const config = this.savedConfig();
    return config ? this.storage.recent(config.sourceId) : [];
  }

  remember(input: VoiceComicRememberWorkInput): VoiceComicRememberWorkResult {
    const config = this.savedConfig();
    if (!config || !input || typeof input.workId !== "string" || typeof input.mediaId !== "string") {
      throw new VoiceComicClientError("漫画播放记录参数无效。");
    }
    const work = this.catalog.get(input.workId) ?? this.storage.recent(config.sourceId).find((item) => item.id === input.workId);
    if (!work || !work.id.startsWith(`voice-comic:${config.sourceId}:work:`)
      || !work.mediaFiles.some((media) => media.id === input.mediaId && (media.type === "audio" || media.type === "video"))) {
      throw new VoiceComicClientError("漫画作品或版本不属于当前资料库，请刷新后重试。");
    }
    return { lastPlayedAt: this.storage.remember(work, input.mediaId) };
  }

  async respond(request: Request): Promise<Response> {
    let controller: AbortController | undefined;
    let cleanup = () => {};
    try {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
      const url = new URL(request.url);
      const parts = url.pathname.slice(1).split("/");
      const kind = url.hostname as ResourceKind;
      if (url.protocol !== "voice-comic:" || !["media", "asset", "cover"].includes(kind)
        || url.username || url.password || url.port || url.search || url.hash || parts.length !== 2) {
        return new Response(null, { status: 400 });
      }
      const sourceId = parts[0]!;
      let id: string;
      try { id = decodeURIComponent(parts[1]!); } catch { return new Response(null, { status: 400 }); }
      if (!sourceIdPattern.test(sourceId) || !(kind === "cover" ? codePattern : fileIdPattern).test(id)) {
        return new Response(null, { status: 400 });
      }
      const session = this.session();
      if (session.config.sourceId !== sourceId) return new Response(null, { status: 404 });
      const apiPath = kind === "cover" ? `/api/voice-comic/covers/${id}` : `/api/${kind === "asset" ? "assets" : "media"}/${encodeURIComponent(id)}`;
      if (this.coverCache && this.isCoverResource(request.url, kind, session.config.sourceId)) {
        if (request.method === "GET") {
          const subscription = new AbortController();
          const signal = AbortSignal.any([request.signal, subscription.signal]);
          let cancelled = false;
          // Request.signal 未必传播 img 取消；先交还可取消的响应，完整验图后才输出一次。
          return new Response(new ReadableStream<Uint8Array>({
            start: (output) => {
              void this.loadCover(session, apiPath, signal).then((image) => {
                if (cancelled || signal.aborted) throw new Error();
                this.assertCurrent(session);
                output.enqueue(new Uint8Array(image.bytes)); output.close();
              }).catch(() => {
                if (!cancelled) output.error(new Error("漫画封面读取失败，请稍后重试。"));
              });
            },
            cancel: () => { cancelled = true; subscription.abort(); },
          }, { highWaterMark: 0 }), { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
        }
        const image = await this.loadCover(session, apiPath, request.signal);
        return new Response(null, { headers: {
          "content-type": image.contentType, "content-length": String(image.bytes.byteLength), "cache-control": "no-store",
        } });
      }
      controller = new AbortController();
      const abort = () => controller?.abort();
      request.signal.addEventListener("abort", abort, { once: true });
      if (request.signal.aborted) abort();
      const timer = setTimeout(abort, 30_000);
      cleanup = () => { clearTimeout(timer); request.signal.removeEventListener("abort", abort); };
      const headers = new Headers({ Authorization: `Bearer ${session.token}` });
      for (const name of ["range", "if-range"]) {
        const value = request.headers.get(name); if (value) headers.set(name, value);
      }
      const upstream = await this.fetchResource(session, apiPath, { method: "GET", headers, signal: controller.signal, redirect: "error" });
      clearTimeout(timer);
      this.assertCurrent(session);
      const outgoing = new Headers({ "cache-control": "no-store" });
      for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
        const value = upstream.headers.get(name); if (value) outgoing.set(name, value);
      }
      if (![200, 206].includes(upstream.status) || request.method === "HEAD" || !upstream.body) {
        await upstream.body?.cancel(); cleanup();
        return new Response(null, { status: [200, 206, 304, 401, 403, 404, 416].includes(upstream.status) ? upstream.status : 502, headers: outgoing });
      }
      const reader = upstream.body.getReader();
      const stop = async (reason?: unknown) => { cleanup(); controller?.abort(); await reader.cancel(reason).catch(() => {}); };
      return new Response(new ReadableStream<Uint8Array>({
        pull: async (output) => {
          try {
            if (request.signal.aborted) throw new Error();
            this.assertCurrent(session);
            const next = await reader.read();
            if (request.signal.aborted) throw new Error();
            this.assertCurrent(session);
            if (next.done) { cleanup(); output.close(); }
            else output.enqueue(next.value);
          } catch { await stop(); output.error(new Error("漫画媒体读取失败，请重新选择当前版本。")); }
        },
        cancel: stop,
      }, { highWaterMark: 0 }), { status: upstream.status, headers: outgoing });
    } catch {
      cleanup(); controller?.abort();
      return new Response(null, { status: 502 });
    }
  }

  private async loadCover(session: Session, apiPath: string, signal: AbortSignal): Promise<VoiceComicCoverImage> {
    // 密文可能重新随机加密；密钥摘要令同一来源重启仍命中，不同凭据严格隔离。
    const scope = createHash("sha256").update(JSON.stringify([session.config.sourceId, session.config.serviceUrl, session.token])).digest("hex");
    let image: VoiceComicCoverImage;
    try {
      image = await this.coverCache!.getOrFetch(scope, apiPath, async (subscriptionSignal) => {
        this.assertCurrent(session);
        const headersController = new AbortController();
        const headersTimer = setTimeout(() => headersController.abort(), 30_000);
        try {
          const response = await this.fetchResource(session, apiPath, {
            method: "GET", headers: { Authorization: `Bearer ${session.token}`, Accept: "image/jpeg,image/png,image/webp,image/gif" },
            signal: AbortSignal.any([subscriptionSignal, headersController.signal]), redirect: "error",
          });
          try { this.assertCurrent(session); }
          catch (error) { await response.body?.cancel().catch(() => {}); throw error; }
          return response;
        } finally {
          // 连接只限制响应头；正文由缓存层限制无进度等待与总下载时长。
          clearTimeout(headersTimer);
        }
      }, signal);
    } catch (error) {
      if (!(error instanceof VoiceComicCoverPassthroughError)) throw error;
      image = error.image;
    }
    this.assertCurrent(session); signal.throwIfAborted();
    return image;
  }

  private isCoverResource(url: string, kind: ResourceKind, sourceId: string): boolean {
    if (kind === "cover") return true;
    const isCover = (work: LibraryWorkSummary) => work.coverPath === url
      && (kind === "asset" || work.mediaFiles.some((file) => file.type === "image" && file.url === url));
    return [...this.catalog.values()].some(isCover) || this.storage.recent(sourceId).some(isCover);
  }

  private savedConfig(): SavedVoiceComicConfig | null {
    this.assertEnabled();
    const saved = this.storage.getConfig();
    if (!saved) return null;
    if (!sourceIdPattern.test(saved.sourceId) || !saved.encryptedToken || normalizeVoiceComicServiceUrl(saved.serviceUrl) !== saved.serviceUrl) {
      throw new VoiceComicClientError("保存的漫画配置无效，请在设置中重新连接。");
    }
    return saved;
  }

  private assertEnabled(): void {
    if (!this.isEnabled()) throw new VoiceComicClientError("音声漫画功能已关闭。");
  }

  private assertSecureStorage(): void {
    this.assertEnabled();
    if (!this.encryption.isEncryptionAvailable() || this.encryption.getSelectedStorageBackend?.() === "basic_text") {
      throw new VoiceComicClientError("系统安全存储暂不可用，请检查系统凭据存储后重试。");
    }
  }

  private session(): Session {
    const config = this.savedConfig();
    if (!config) throw new VoiceComicClientError("尚未配置音声漫画资料库。");
    return { config, token: this.decryptToken(config), signature: signature(config) };
  }

  private decryptToken(config: SavedVoiceComicConfig): string {
    this.assertSecureStorage();
    let token: string;
    try { token = this.encryption.decryptString(Buffer.from(config.encryptedToken, "base64")); }
    catch { throw new VoiceComicClientError("无法读取已保存的漫画访问密钥，请在设置中重新连接。"); }
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new VoiceComicClientError("已保存的漫画访问密钥无效，请在设置中重新连接。");
    return token;
  }

  private assertCurrent(session: Session): void {
    const current = this.savedConfig();
    if (!current || signature(current) !== session.signature) throw new VoiceComicClientError("漫画来源已变更，请刷新资料库后重试。");
  }

  private fetchResource(session: Session, apiPath: string, options: RequestInit): Promise<Response> {
    this.assertCurrent(session);
    options.signal?.throwIfAborted();
    return this.fetchImpl(session.config.serviceUrl + apiPath, options);
  }

  private async verify(session: Session, current = true, signal?: AbortSignal): Promise<void> {
    const summary = object(await this.requestJson(session, "/api/library/summary", current, signal));
    if (summary?.libraryKind !== "voice-comic" && summary?.libraryKind !== "voice-comic-test") {
      throw new VoiceComicClientError("连接的服务不是音声漫画资料库。");
    }
  }

  private async requestJson(
    session: Session, apiPath: string, current = true, signal = AbortSignal.timeout(20_000), method?: "POST",
  ): Promise<unknown> {
    let response: Response | undefined;
    try {
      this.assertEnabled();
      if (current) this.assertCurrent(session);
      response = await this.fetchImpl(session.config.serviceUrl + apiPath, {
        method, headers: { Authorization: `Bearer ${session.token}`, Accept: "application/json" }, redirect: "error", signal,
      });
      if (current) this.assertCurrent(session);
      if (apiPath.startsWith("/api/admin/scan") && [403, 404, 405].includes(response.status)) {
        throw new ScanUnavailableError("当前音声漫画服务没有开放扫描。");
      }
      if (response.status === 401 || response.status === 403) throw new VoiceComicClientError("漫画访问密钥无效或权限不足，未更改原配置。");
      if (!response.ok) throw new VoiceComicClientError("音声漫画服务暂时无法读取，请稍后重试。");
      const value = await readJson(response, maxJsonBytes);
      if (current) this.assertCurrent(session);
      return value;
    } catch (error) {
      await response?.body?.cancel().catch(() => {});
      if (error instanceof VoiceComicClientError) throw error;
      throw new VoiceComicClientError("无法连接音声漫画服务，请检查网络和配置。");
    }
  }

  private parseWork(value: unknown, sourceId: string): LibraryWorkSummary {
    const raw = object(value);
    if (!raw || typeof raw.id !== "string" || !workIdPattern.test(raw.id) || !Array.isArray(raw.mediaFiles)) invalidResponse();
    const metadata = object(raw.metadataJson);
    const files: LibraryMediaItem[] = [];
    const ids = new Set<string>();
    const editions: Record<string, string> = {}; const durations: Record<string, number> = {};
    for (const value of raw.mediaFiles) {
      const file = object(value);
      if (!file || typeof file.id !== "string" || !fileIdPattern.test(file.id) || ids.has(file.id)
        || !["audio", "video", "image"].includes(String(file.type)) || typeof file.relativePath !== "string"
        || file.relativePath.length > 4096 || /[\u0000-\u001f\u007f]/.test(file.relativePath)) invalidResponse();
      ids.add(file.id);
      const resource = remoteResource(file.url, sourceId);
      if (resource.kind !== "media" || resource.id !== file.id) invalidResponse();
      const id = scoped(sourceId, "media", file.id);
      const milliseconds = duration(own(metadata?.voiceComicDurationsMs, file.id)) ?? duration(file.durationMs);
      files.push({ id, type: file.type as LibraryMediaItem["type"], path: id, relativePath: file.relativePath, url: resource.url,
        streamUrl: null, durationMs: milliseconds,
        ...(Number.isSafeInteger(file.sizeBytes) && Number(file.sizeBytes) >= 0 ? { sizeBytes: Number(file.sizeBytes) } : {}) });
      if (file.type === "video") editions[id] = own(metadata?.voiceComicEditions, file.id) === "translated" ? "translated" : "original";
      if (milliseconds !== null) durations[id] = milliseconds;
    }
    const safeMetadata: Record<string, unknown> = { provider: "voice-comic", voiceComicSourceId: sourceId, voiceComicBackendWorkId: raw.id };
    for (const key of ["work_name", "title", "circle", "maker_name", "created_at", "updated_at", "release", "product_id"]) {
      const value = text(metadata?.[key], 32_768); if (value) safeMetadata[key] = value;
    }
    for (const key of ["genres", "tags"]) {
      const value = metadata?.[key];
      if (Array.isArray(value)) safeMetadata[key] = value.map((tag) => text(tag, 512) ?? text(object(tag)?.name, 512)).filter(Boolean).slice(0, 500);
    }
    for (const key of ["durationMs", "totalDurationMs"]) { const value = duration(metadata?.[key]); if (value !== null) safeMetadata[key] = value; }
    safeMetadata.voiceComicEditions = editions; safeMetadata.voiceComicDurationsMs = durations;
    const count = (type: LibraryMediaItem["type"]) => files.filter((file) => file.type === type).length;
    return {
      id: scoped(sourceId, "work", raw.id), sourceType: "manual", externalId: text(raw.externalId), rjCode: text(raw.rjCode),
      workKind: raw.workKind === "single_file" ? "single_file" : "folder", language: "unknown", creator: text(raw.creator) ?? text(raw.circle),
      title: text(raw.title, 32_768), coverPath: raw.coverPath == null ? null : remoteResource(raw.coverPath, sourceId).url,
      rootPaths: [], audioCount: count("audio"), imageCount: count("image"), videoCount: count("video"),
      hasSubtitles: false, progress: 0, lastPlayedAt: null, mediaFiles: files, subtitleFiles: [], metadataJson: safeMetadata,
    };
  }
}
