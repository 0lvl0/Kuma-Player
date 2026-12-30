import { createHash, randomUUID } from "node:crypto";
import { MediaCache } from "./MediaCache.js";
import {
  MAX_MEDIA_CACHE_GIB, MEDIA_CACHE_AUDIO_STATUS_BATCH_SIZE, MEDIA_CACHE_GIB, MIN_MEDIA_CACHE_GIB,
  type MediaCacheAudioStatusPayload, type ResolveMediaCachePayload,
} from "../../shared/mediaCache.js";

interface Source {
  key: string;
  url: string;
  workId: string;
  scope: string;
}

type ScopeForMedia = (mediaUrl: string) => string;

export interface MediaCacheServiceOptions {
  directory: string;
  maxBytes?: number;
  fetchImpl: typeof fetch;
  onCompletenessChange?: () => void;
  /** Changes when the source or signed-in account changes; never sent to the renderer. */
  scopeForWork: (workId: string) => ScopeForMedia;
}

/** Opaque, session-only playback URLs bridge Chromium media requests to the disk cache. */
export class MediaCacheService {
  readonly cache: MediaCache;
  private readonly sources = new Map<string, Source>();
  private readonly handles = new Map<string, string>();

  constructor(private readonly options: MediaCacheServiceOptions) {
    this.cache = new MediaCache({
      directory: options.directory,
      maxBytes: options.maxBytes,
      onCompletenessChange: options.onCompletenessChange,
      fetchImpl: async (input, init) => {
        const handle = input instanceof Request ? input.url : String(input);
        const source = this.sources.get(handle);
        this.assertCurrent(source);
        const response = await options.fetchImpl(source.url, init);
        try {
          this.assertCurrent(source);
          if (response.url && options.scopeForWork(source.workId)(response.url) !== source.scope) {
            throw new Error("媒体请求被重定向到了其他来源。");
          }
        } catch (error) {
          await response.body?.cancel();
          throw error;
        }
        return response;
      },
    });
  }

  async resolve(input: ResolveMediaCachePayload): Promise<string> {
    const source = this.sourceFor(input);
    await this.cache.initialize();
    this.assertCurrent(source);
    const existing = this.handles.get(source.key);
    if (existing) return existing;
    const handle = `media-cache://stream/${randomUUID()}`;
    this.sources.set(handle, source);
    this.handles.set(source.key, handle);
    return handle;
  }

  async completeAudioIndices(input: MediaCacheAudioStatusPayload): Promise<number[]> {
    if (!input || !validWorkId(input.workId) || !Array.isArray(input.tracks)
      || input.tracks.length > MEDIA_CACHE_AUDIO_STATUS_BATCH_SIZE) throw new Error("无效的音轨缓存查询。");
    const scopeForMedia = this.options.scopeForWork(input.workId);
    const sources = input.tracks.map((track) => {
      try {
        return this.sourceFor({ ...track, workId: input.workId, type: "audio" }, scopeForMedia);
      } catch {
        return null;
      }
    });
    const complete = await this.cache.completeIndices(sources.map((source) => source?.key ?? null));
    if (!complete.length) return complete;
    const currentScope = this.options.scopeForWork(input.workId);
    return complete.filter((index) => {
      const source = sources[index];
      return source && currentScope(source.url) === source.scope;
    });
  }

  private sourceFor(input: ResolveMediaCachePayload, scopeForMedia?: ScopeForMedia): Source {
    if (!input || typeof input.url !== "string" || input.url.length > 32_768
      || !validWorkId(input.workId)
      || !["audio", "video"].includes(input.type)) throw new Error("无效的媒体缓存请求。");
    if (input.mediaId !== undefined && (typeof input.mediaId !== "string" || !input.mediaId || input.mediaId.length > 4_096)
      || input.sizeBytes !== undefined && (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0)) {
      throw new Error("无效的媒体缓存参数。");
    }
    let url: URL;
    try { url = new URL(input.url); } catch { throw new Error("无效的媒体地址。"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("仅支持远程 HTTP 音视频缓存。");
    }
    url.hash = "";
    const scope = (scopeForMedia ?? this.options.scopeForWork(input.workId))(url.href);
    const key = createHash("sha256").update(JSON.stringify([
      scope, input.workId, url.href, input.type,
      input.sizeBytes || null,
    ])).digest("hex");
    return { key, url: url.href, workId: input.workId, scope };
  }

  async respond(request: Request): Promise<Response> {
    const source = this.sources.get(request.url);
    if (!source) return new Response(null, { status: 404 });
    try {
      this.assertCurrent(source);
      const response = await this.cache.respond({ key: source.key, url: request.url }, request);
      try {
        this.assertCurrent(source);
      } catch (error) {
        await response.body?.cancel();
        throw error;
      }
      if (!response.body) return response;
      const reader = response.body.getReader();
      return new Response(new ReadableStream<Uint8Array>({
        pull: async (output) => {
          try {
            this.assertCurrent(source);
            const next = await reader.read();
            this.assertCurrent(source);
            if (next.done) output.close();
            else output.enqueue(next.value);
          } catch {
            await reader.cancel().catch(() => {});
            output.error(new Error("媒体缓存读取失败，请重新打开当前音视频。"));
          }
        },
        cancel: (reason) => reader.cancel(reason),
      }, { highWaterMark: 0 }), { status: response.status, headers: response.headers });
    } catch {
      return new Response(null, { status: 502 });
    }
  }

  private assertCurrent(source: Source | undefined): asserts source is Source {
    if (!source || this.options.scopeForWork(source.workId)(source.url) !== source.scope) {
      throw new Error("媒体来源或登录账号已变更，请重新打开当前音视频。");
    }
  }
}

function validWorkId(workId: unknown): workId is string {
  return typeof workId === "string" && workId.length > 0 && workId.length <= 4_096;
}

export function validateCacheLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)
    || value % MEDIA_CACHE_GIB !== 0
    || value < MIN_MEDIA_CACHE_GIB * MEDIA_CACHE_GIB || value > MAX_MEDIA_CACHE_GIB * MEDIA_CACHE_GIB) {
    throw new Error(`缓存上限必须是 ${MIN_MEDIA_CACHE_GIB}–${MAX_MEDIA_CACHE_GIB} GB 的整数。`);
  }
  return value;
}
