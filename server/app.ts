import fsp from "node:fs/promises";
import http from "node:http";
import { isIP, SocketAddress } from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pipeline } from "node:stream/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { VoiceComicScanStatus as ScanStatus } from "../src/shared/voiceComics.js";
import { createRangeResponse } from "./range.js";
import { scanMediaLibrary } from "./scanner.js";
import { createIndexStore, type IndexStore } from "./store.js";
import { ensureHlsManifest, HlsBusy, hlsDirectory } from "./hls.js";
import type { RemoteMediaItem, RemoteSubtitleItem, ServerMediaFile, ServerWork } from "./types.js";

export interface NasServerOptions {
  libraryRoot: string;
  dataDir: string;
  publicBaseUrl?: string;
  ffmpegPath?: string;
  scanMediaLibrary?: typeof scanMediaLibrary;
  apiToken?: string;
  trustedProxyIp?: string;
  libraryKind?: "voice-comic" | "voice-comic-test";
  resourceBaseUrl?: string;
  getVoiceComicCoverPath?: (code: string) => Promise<string | null>;
}

export function createNasServer(options: NasServerOptions): http.Server {
  const libraryRoot = path.resolve(options.libraryRoot);
  const dataDir = path.resolve(options.dataDir);
  const cacheDir = path.join(dataDir, "cache");
  // Older deployments used this exact placeholder to request automatic URLs.
  const publicBase = options.publicBaseUrl === "http://127.0.0.1" ? undefined : options.publicBaseUrl;
  const resourceBase = options.resourceBaseUrl ?? publicBase ?? "";
  const authorize = options.apiToken ? tokenGuard(options.apiToken, options.trustedProxyIp) : undefined;
  const storePromise = createIndexStore(dataDir);
  const scanLibrary = options.scanMediaLibrary ?? scanMediaLibrary;
  const scanStatus: ScanStatus = {
    running: false,
    lastStartedAt: null,
    lastCompletedAt: null,
    lastError: null,
  };

  const server = http.createServer(async (request, response) => {
    try {
      const host = request.headers.host ?? "127.0.0.1";
      const raw = request.url ?? "/";
      if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || !validHost(host)) {
        sendJson(response, 400, { error: "bad_request" });
        return;
      }
      const requestUrl = new URL(raw, "http://localhost");
      const read = request.method === "GET" || request.method === "HEAD";

      if (read && requestUrl.pathname === "/health") {
        sendJson(response, 200, { ok: true });
        return;
      }

      if (authorize && !authorize(request, response)) return;
      const store = await storePromise;

      if (read && requestUrl.pathname === "/api/library/summary") {
        sendJson(response, 200, { ...store.summary(), ...(options.libraryKind ? { libraryKind: options.libraryKind } : {}) });
        return;
      }

      if (read && requestUrl.pathname === "/api/works") {
        const limit = Number(requestUrl.searchParams.get("limit") ?? "50");
        const result = store.listWorks({
          limit: Number.isFinite(limit) ? limit : 50,
          cursor: requestUrl.searchParams.get("cursor") ?? undefined,
          q: requestUrl.searchParams.get("q") ?? undefined,
          type: requestUrl.searchParams.get("type") ?? undefined,
        });
        sendJson(response, 200, {
          items: result.items.map((work) => workToSummary(work, resourceBase)),
          nextCursor: result.nextCursor,
        });
        return;
      }

      const workMatch = /^\/api\/works\/([^/]+)$/.exec(requestUrl.pathname);
      if (read && workMatch) {
        const work = store.getWork(decodeURIComponent(workMatch[1] ?? ""));
        if (!work) {
          sendJson(response, 404, { error: "work_not_found" });
          return;
        }
        sendJson(response, 200, workToSummary(work, resourceBase));
        return;
      }

      const coverMatch = /^\/api\/voice-comic\/covers\/((?:RJ|BJ|VJ)\d{6,9})$/.exec(requestUrl.pathname);
      if (read && coverMatch && options.getVoiceComicCoverPath) {
        const coverPath = await options.getVoiceComicCoverPath(coverMatch[1]!);
        if (!coverPath || !await isRealPathInsideRoot(dataDir, coverPath)) {
          sendJson(response, 404, { error: "cover_not_found" });
          return;
        }
        await sendStaticFile(response, coverPath, contentTypeForPath(coverPath));
        return;
      }

      const fileMatch = /^\/api\/(?:assets|media)\/([^/]+)$/.exec(requestUrl.pathname);
      if (read && fileMatch) {
        await sendFileById(response, store, decodeURIComponent(fileMatch[1] ?? ""), libraryRoot,
          request.headers.range ?? null, requestUrl.searchParams.get("v"));
        return;
      }

      const streamMatch = /^\/api\/stream\/([^/]+)\/master\.m3u8$/.exec(requestUrl.pathname);
      if (read && streamMatch) {
        const file = store.getFile(decodeURIComponent(streamMatch[1] ?? ""));
        if (!file || !["audio", "video"].includes(file.type) || !await isRealPathInsideRoot(libraryRoot, file.absolutePath)) {
          sendJson(response, 404, { error: "media_not_found" });
          return;
        }
        try {
          const manifest = await ensureHlsManifest(file, {
            cacheDir,
            publicBaseUrl: publicBase,
            ffmpegPath: options.ffmpegPath,
          });
          await sendStaticFile(response, manifest.manifestPath, "application/vnd.apple.mpegurl");
        } catch (error) {
          if (error instanceof HlsBusy) {
            response.setHeader("retry-after", "2");
            sendJson(response, 503, { error: "hls_busy" });
          } else sendJson(response, 502, { error: "hls_generation_failed", message: "媒体转换失败。" });
        }
        return;
      }

      const streamAssetMatch = /^\/api\/stream\/([^/]+)\/([^/]+)$/.exec(requestUrl.pathname);
      if (read && streamAssetMatch) {
        const fileId = decodeURIComponent(streamAssetMatch[1] ?? "");
        const assetName = decodeURIComponent(streamAssetMatch[2] ?? "");
        if (!isAllowedStreamAssetName(assetName) || !store.getFile(fileId)) {
          sendJson(response, 404, { error: "stream_asset_not_found" });
          return;
        }

        const streamRoot = hlsDirectory(cacheDir, fileId);
        const assetPath = path.join(streamRoot, assetName);
        if (!await isRealPathInsideRoot(dataDir, assetPath) || !await isRealPathInsideRoot(streamRoot, assetPath)) {
          sendJson(response, 404, { error: "stream_asset_not_found" });
          return;
        }

        try {
          await sendStaticFile(response, assetPath, contentTypeForPath(assetPath));
        } catch {
          sendJson(response, 404, { error: "stream_asset_not_found" });
        }
        return;
      }

      if (request.method === "POST" && requestUrl.pathname === "/api/admin/scan") {
        const confirmation = request.headers["x-kuma-confirm-empty"];
        if (confirmation !== undefined && confirmation !== scanStatus.emptyScan?.id) {
          sendJson(response, 409, { error: "empty_scan_expired" });
          return;
        }
        const accepted = startScan(libraryRoot, store, scanStatus, scanLibrary, Boolean(options.libraryKind), confirmation !== undefined);
        sendJson(response, 202, { accepted, status: scanStatus });
        return;
      }

      if (request.method === "GET" && requestUrl.pathname === "/api/admin/scan/status") {
        sendJson(response, 200, scanStatus);
        return;
      }

      sendJson(response, 404, { error: "not_found" });
    } catch (error) {
      if (response.headersSent || response.destroyed) response.destroy();
      else if (error instanceof URIError) sendJson(response, 400, { error: "bad_request" });
      else if (["ENOENT", "EACCES", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "")) {
        sendJson(response, 404, { error: "media_not_found" });
      } else sendJson(response, 500, { error: "internal_error" });
    }
  });

  // 关闭服务器时释放 sqlite 连接；Windows 上未关闭的文件无法删除（EBUSY）。
  server.on("close", () => {
    void storePromise.then((store) => store.close()).catch(() => {});
  });

  return server;
}

function startScan(
  libraryRoot: string,
  store: IndexStore,
  scanStatus: ScanStatus,
  scanLibrary: typeof scanMediaLibrary,
  voiceComic: boolean,
  confirmEmpty: boolean,
): boolean {
  if (scanStatus.running) {
    return false;
  }

  // A confirmation applies to one fresh scan only. A remounted library wins.
  const confirmed = confirmEmpty ? scanStatus.emptyScan : undefined;
  delete scanStatus.emptyScan;
  scanStatus.running = true;
  scanStatus.lastStartedAt = new Date().toISOString();
  scanStatus.lastError = null;
  void scanLibrary(libraryRoot)
    .then((index) => {
      if (voiceComic && index.works.length === 0) {
        const { workCount } = store.summary();
        if (workCount > 0 && confirmed?.workCount !== workCount) {
          scanStatus.emptyScan = { id: randomBytes(16).toString("hex"), workCount };
          scanStatus.lastError = "未发现作品，原索引已保留。请检查 NAS 挂载和来源目录。";
          return;
        }
      }
      store.saveIndex(index);
      scanStatus.lastCompletedAt = new Date().toISOString();
    })
    .catch((error) => {
      scanStatus.lastError = "扫描未完成，原索引已保留。请检查来源目录与服务日志。";
      console.error(voiceComic ? "Voice comic scan failed:" : "Media scan failed:", error instanceof Error ? error.message : "unknown error");
    })
    .finally(() => {
      scanStatus.running = false;
    });
  return true;
}

async function sendFileById(
  response: http.ServerResponse,
  store: IndexStore,
  fileId: string,
  libraryRoot: string,
  rangeHeader: string | string[] | null,
  version: string | null,
): Promise<void> {
  const file = store.getFile(fileId);
  // A migrated index can lack media_version. Still check the requested revision on the open file.
  const revision = version && /^[0-9a-f]{24}$/.test(version) ? version : undefined;
  if (!file || (revision && file.mediaVersion && revision !== file.mediaVersion)
    || !await isRealPathInsideRoot(libraryRoot, file.absolutePath)) {
    sendJson(response, 404, { error: "media_not_found" });
    return;
  }

  await sendStaticFile(response, file.absolutePath, contentTypeForPath(file.absolutePath),
    Array.isArray(rangeHeader) ? rangeHeader[0] ?? null : rangeHeader, revision);
}

async function sendStaticFile(
  response: http.ServerResponse, filePath: string, contentType: string, range: string | null = null, revision?: string,
): Promise<void> {
  const fileResponse = await createRangeResponse(filePath, range, response.req.method === "HEAD", revision);
  if (response.destroyed) {
    fileResponse.stream.destroy();
    return;
  }
  response.writeHead(fileResponse.status, {
    ...fileResponse.headers,
    "content-type": contentType,
  });
  // pipeline owns both ends after headers. A late disk error cannot become a
  // second JSON reply, and a client disconnect must close the file descriptor.
  try {
    await pipeline(fileResponse.stream, response);
  } catch {
    response.destroy();
  }
}

// A POSIX filename may contain controls that make clients reject the entire
// comic page. Use Unicode control pictures only in the client-facing label.
function controlPicture(character: string): string {
  return String.fromCharCode(character === "\u007f" ? 0x2421 : 0x2400 + character.charCodeAt(0));
}

function workToSummary(work: ServerWork, baseUrl: string) {
  const comic = work.id.startsWith("voice-comic:");
  const normalizedBaseUrl = baseUrl.replace(/\/$/, "");
  return {
    id: work.id,
    sourceType: work.sourceType,
    externalId: work.externalId,
    rjCode: work.rjCode,
    workKind: work.workKind,
    language: work.language,
    creator: work.creator,
    title: work.title,
    circle: work.circle,
    coverVersion: work.coverAssetId ? work.files.find((file) => file.id === work.coverAssetId)?.mediaVersion : undefined,
    coverPath: work.coverAssetId ? `${normalizedBaseUrl}/api/assets/${encodeURIComponent(work.coverAssetId)}` :
      typeof work.metadataJson?.voiceComicCoverCode === "string" && /^(?:RJ|BJ|VJ)\d{6,9}$/.test(work.metadataJson.voiceComicCoverCode)
        ? `${normalizedBaseUrl}/api/voice-comic/covers/${work.metadataJson.voiceComicCoverCode}` : null,
    rootPaths: [],
    audioCount: countFiles(work, "audio"),
    imageCount: countFiles(work, "image"),
    videoCount: countFiles(work, "video"),
    hasSubtitles: work.files.some((file) => file.type === "subtitle"),
    progress: 0,
    mediaFiles: work.files.filter(isPlayableMediaFile).sort(comparePlayableMedia).map((file): RemoteMediaItem => ({
      id: file.id,
      type: file.type,
      ...(file.mediaVersion ? { sizeBytes: file.sizeBytes, mediaVersion: file.mediaVersion } : {}),
      path: file.relativePath,
      relativePath: comic ? file.relativePath.replace(/[\u0000-\u001f\u007f]/g, controlPicture) : file.relativePath,
      url: `${normalizedBaseUrl}/api/media/${encodeURIComponent(file.id)}`,
      streamUrl: file.type === "audio" || file.type === "video" ? `${normalizedBaseUrl}/api/stream/${encodeURIComponent(file.id)}/master.m3u8` : null,
    })),
    subtitleFiles: work.files.filter((file) => file.type === "subtitle").map((file): RemoteSubtitleItem => ({
      id: file.id,
      path: file.relativePath,
      relativePath: file.relativePath,
      url: `${normalizedBaseUrl}/api/media/${encodeURIComponent(file.id)}`,
    })),
    metadataJson: work.metadataJson,
  };
}

function countFiles(work: ServerWork, type: "audio" | "image" | "video"): number {
  return work.files.filter((file) => file.type === type).length;
}

function isPlayableMediaFile(file: ServerMediaFile): file is ServerMediaFile & { type: "audio" | "video" | "image" } {
  return file.type === "audio" || file.type === "video" || file.type === "image";
}

function comparePlayableMedia(a: ServerMediaFile, b: ServerMediaFile): number {
  const order = { audio: 0, video: 1, image: 2, subtitle: 3 } satisfies Record<ServerMediaFile["type"], number>;
  return order[a.type] - order[b.type] || a.relativePath.localeCompare(b.relativePath);
}

function isInsideRoot(root: string, targetPath: string): boolean {
  const relative = path.relative(root, path.resolve(targetPath));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function isRealPathInsideRoot(root: string, targetPath: string): Promise<boolean> {
  try {
    return isInsideRoot(await fsp.realpath(root), await fsp.realpath(targetPath));
  } catch { return false; }
}

function canonicalIp(ip: string): string | undefined {
  if (ip.includes("%")) return;
  switch (isIP(ip)) {
    case 4: return ip;
    case 6: return new SocketAddress({ family: "ipv6", address: ip }).address.replace(/^::ffff:(?=\d+\.)/, "");
  }
}

function tokenGuard(token: string, trustedProxyIp?: string) {
  const proxy = trustedProxyIp ? canonicalIp(trustedProxyIp) : undefined;
  if (trustedProxyIp && !proxy) throw new Error("NAS_TRUSTED_PROXY_IP must be a single IP address");
  const expected = Buffer.from(`Bearer ${token}`);
  const failures = new Map<string, { count: number; until: number }>();
  return (request: http.IncomingMessage, response: http.ServerResponse): boolean => {
    // Only a pinned proxy may supply one client address. Node joins duplicate
    // X-Forwarded-For headers with commas, which are not valid IP literals.
    const socket = request.socket.remoteAddress ?? "";
    const forwarded = request.headers["x-forwarded-for"];
    const client = proxy && canonicalIp(socket) === proxy && typeof forwarded === "string"
      ? canonicalIp(forwarded) : undefined;
    const peer = client ? "proxy:" + client : socket;
    const now = performance.now();
    const bucket = failures.get(peer);
    if (bucket && bucket.until > now && bucket.count >= 8) {
      response.setHeader("Retry-After", Math.ceil((bucket.until - now) / 1000));
      sendJson(response, 429, { error: "too_many_requests" });
      return false;
    }
    const actual = Buffer.from(request.headers.authorization ?? "");
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
      failures.delete(peer);
      return true;
    }
    if (bucket && bucket.until > now) bucket.count++;
    else {
      failures.delete(peer);
      if (failures.size >= 1024) failures.delete(failures.keys().next().value!);
      failures.set(peer, { count: 1, until: now + 60_000 });
    }
    sendJson(response, 401, { error: "unauthorized" });
    return false;
  };
}

function validHost(host: string): boolean {
  if (!host || /[\s/\\@?#%]/.test(host)) return false;
  try {
    return Boolean(new URL("http://" + host).hostname);
  } catch {
    return false;
  }
}

function sendJson(response: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

function contentTypeForPath(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".png") return "image/png";
  if (extension === ".webp") return "image/webp";
  if (extension === ".gif") return "image/gif";
  if (extension === ".mp3") return "audio/mpeg";
  if (extension === ".wav") return "audio/wav";
  if (extension === ".flac") return "audio/flac";
  if (extension === ".ogg") return "audio/ogg";
  if (extension === ".m4a") return "audio/mp4";
  if (extension === ".mp4") return "video/mp4";
  if (extension === ".webm") return "video/webm";
  if (extension === ".mkv") return "video/x-matroska";
  if (extension === ".m3u8") return "application/vnd.apple.mpegurl";
  if (extension === ".ts") return "video/mp2t";
  if (extension === ".m4s") return "video/iso.segment";
  if (extension === ".vtt") return "text/vtt; charset=utf-8";
  if (extension === ".srt") return "application/x-subrip; charset=utf-8";
  if (extension === ".ass" || extension === ".lrc") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function isAllowedStreamAssetName(assetName: string): boolean {
  return /^[A-Za-z0-9._-]+\.(?:ts|m4s|vtt|m3u8)$/.test(assetName);
}
