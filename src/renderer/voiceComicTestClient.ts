import type { LibraryWorkSummary, SourceType } from "../shared/types";
import { voiceComicEmptyScan, voiceComicRevisionQuery, voiceComicScanHeaders, type VoiceComicScanStatus } from "../shared/voiceComics";
import type { VoiceComicVersion, VoiceComicWork } from "./components/VoiceComicLibraryView";
import { voiceComicWorkFromLibrary } from "./voiceComicCatalog";

export const voiceComicTestPrefix = "/__voice-comic-test";

export type VoiceComicTestScanStatus = VoiceComicScanStatus;

export interface VoiceComicTestLibrary {
  works: VoiceComicWork[];
  scanStatus: VoiceComicTestScanStatus;
}

const invalidResponse = "漫画服务返回的数据格式不正确，请刷新后重试。";
const invalidResource = "漫画资料库包含无法使用的媒体地址，请检查漫画服务配置。";
const sourceTypes = new Set<SourceType>(["local", "kikoeru", "manual", "dlsite", "generic_folder", "single_file"]);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function duration(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function ownValue(value: unknown, key: string): unknown {
  const source = record(value);
  return source && Object.hasOwn(source, key) ? source[key] : undefined;
}

/** Only local catalog asset routes can become browser requests; origins and query credentials are rejected. */
export function voiceComicTestResourceUrl(value: unknown): string {
  if (typeof value !== "string" || /[\\\s\u0000-\u001f\u007f?#]/.test(value)) throw new Error(invalidResource);
  const match = /^(\/api\/(?:assets|media)\/|\/api\/voice-comic\/covers\/)([^/]+)$/.exec(value);
  if (!match) throw new Error(invalidResource);
  let id: string;
  try { id = decodeURIComponent(match[2]); } catch { throw new Error(invalidResource); }
  if (!id || id === "." || id === ".." || /[\\/%?#\s\u0000-\u001f\u007f]/.test(id)) throw new Error(invalidResource);
  return `${voiceComicTestPrefix}${match[1]}${encodeURIComponent(id)}`;
}

function parseScanStatus(value: unknown): VoiceComicTestScanStatus {
  const status = record(value);
  if (!status || typeof status.running !== "boolean") throw new Error(invalidResponse);
  for (const key of ["lastStartedAt", "lastCompletedAt", "lastError"]) {
    if (status[key] !== null && typeof status[key] !== "string") throw new Error(invalidResponse);
  }
  return {
    running: status.running,
    lastStartedAt: text(status.lastStartedAt),
    lastCompletedAt: text(status.lastCompletedAt),
    // Backend exception strings can contain filesystem paths; the browser gets a neutral failure state.
    lastError: text(status.lastError) ? "扫描未完成，请检查漫画服务后重试。" : null,
    ...(!status.running && text(status.lastError) ? voiceComicEmptyScan(status.emptyScan) : {}),
  };
}

function parseWork(value: unknown): VoiceComicWork {
  const work = record(value);
  if (!work || !text(work.id) || !Array.isArray(work.mediaFiles)) throw new Error(invalidResponse);
  const metadata = record(work.metadataJson);
  const files: LibraryWorkSummary["mediaFiles"] = [];
  const versions: VoiceComicVersion[] = [];
  const fileIds = new Set<string>();
  for (const raw of work.mediaFiles) {
    const file = record(raw);
    if (!file || !text(file.id) || typeof file.relativePath !== "string"
      || !["audio", "video", "image"].includes(String(file.type))) throw new Error(invalidResponse);
    const id = text(file.id)!;
    if (fileIds.has(id)) throw new Error(invalidResponse);
    fileIds.add(id);
    const url = voiceComicTestResourceUrl(file.url) + voiceComicRevisionQuery(file.mediaVersion);
    const type = file.type as "audio" | "video" | "image";
    files.push({ id, type, relativePath: file.relativePath, path: file.relativePath, url, streamUrl: null,
      ...(Number.isSafeInteger(file.sizeBytes) && Number(file.sizeBytes) >= 0 ? { sizeBytes: Number(file.sizeBytes) } : {}) });
    if (type !== "video") continue;
    const rawEdition = ownValue(metadata?.voiceComicEditions, id);
    const edition = rawEdition === "translated" ? "translated" : "original";
    versions.push({
      id,
      title: file.relativePath || "视频版本",
      format: /\.([a-z0-9]+)$/i.exec(file.relativePath)?.[1].toUpperCase() ?? "视频",
      edition,
      durationMs: duration(ownValue(metadata?.voiceComicDurationsMs, id)) ?? duration(file.durationMs),
      mediaUrl: url,
    });
  }
  const count = (type: "audio" | "video" | "image") => files.filter((file) => file.type === type).length;
  const summary: LibraryWorkSummary = {
    id: text(work.id)!,
    sourceType: sourceTypes.has(work.sourceType as SourceType) ? work.sourceType as SourceType : "manual",
    externalId: text(work.externalId), rjCode: text(work.rjCode),
    workKind: work.workKind === "single_file" ? "single_file" : "folder",
    language: text(work.language) ?? "unknown", creator: text(work.creator) ?? text(work.circle),
    title: text(work.title),
    coverPath: work.coverPath == null ? null : voiceComicTestResourceUrl(work.coverPath) + voiceComicRevisionQuery(work.coverVersion),
    rootPaths: [], audioCount: count("audio"), videoCount: count("video"), imageCount: count("image"),
    hasSubtitles: false, progress: 0, mediaFiles: files, subtitleFiles: [], metadataJson: metadata,
  };
  return voiceComicWorkFromLibrary(summary, versions);
}

export function createVoiceComicTestClient(fetcher: typeof fetch = (...args) => fetch(...args)) {
  async function request(path: string, signal?: AbortSignal, method = "GET", confirmEmpty?: string): Promise<unknown> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(cancel, 15_000);
    try {
      const response = await fetcher(`${voiceComicTestPrefix}${path}`, {
        method, signal: controller.signal, credentials: "omit", redirect: "error", cache: "no-store",
        headers: { Accept: "application/json", ...voiceComicScanHeaders(confirmEmpty) },
      });
      if (!response.ok) {
        if (response.status === 503) throw new Error("漫画服务尚未配置或暂时无法连接，请检查服务端连接设置。");
        if (response.status === 401 || response.status === 403) throw new Error("漫画服务未通过访问验证，请检查服务端连接设置。");
        throw new Error("漫画资料库暂时无法读取，请稍后重试。");
      }
      try { return await response.json(); } catch { throw new Error(invalidResponse); }
    } catch (error) {
      if (signal?.aborted) throw new DOMException("请求已取消", "AbortError");
      const message = error instanceof Error ? error.message : "";
      if ([invalidResponse, "漫画服务尚未配置或暂时无法连接，请检查服务端连接设置。",
        "漫画服务未通过访问验证，请检查服务端连接设置。", "漫画资料库暂时无法读取，请稍后重试。"].includes(message)) throw error;
      throw new Error("无法连接漫画服务，请确认服务已启动后重试。");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  async function verifyTestLibrary(signal?: AbortSignal) {
    const summary = record(await request("/api/library/summary", signal));
    if (summary?.libraryKind !== "voice-comic" && summary?.libraryKind !== "voice-comic-test") {
      throw new Error("连接的服务不是音声漫画资料库，已停止读取。");
    }
    const { workCount } = summary;
    return typeof workCount === "number" && Number.isSafeInteger(workCount) && workCount >= 0 ? workCount : null;
  }

  async function readScanStatus(signal?: AbortSignal) {
    return parseScanStatus(await request("/api/admin/scan/status", signal));
  }

  async function readAllWorks(expectedCount: number | null, signal?: AbortSignal): Promise<VoiceComicWork[]> {
    const works: VoiceComicWork[] = [];
    const ids = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < 1000; page += 1) {
      const query = new URLSearchParams({ limit: "200" });
      if (cursor) query.set("cursor", cursor);
      const response = record(await request(`/api/works?${query}`, signal));
      if (!response || !Array.isArray(response.items)) throw new Error(invalidResponse);
      for (const raw of response.items) {
        const work = parseWork(raw);
        if (ids.has(work.id)) throw new Error("漫画资料库分页结果重复，请刷新后重试。");
        ids.add(work.id);
        works.push(work);
      }
      if (response.nextCursor == null) {
        // Older servers can omit the count. A known total covers all unfiltered pages.
        if (expectedCount !== null && works.length !== expectedCount) {
          throw new Error("读取到的作品数量与漫画资料库不一致，请刷新后重试。");
        }
        return works;
      }
      if (typeof response.nextCursor !== "string" || !response.nextCursor || response.nextCursor.length > 4096
        || !response.items.length || cursors.has(response.nextCursor)) throw new Error("漫画资料库分页信息异常，请刷新后重试。");
      cursor = response.nextCursor;
      cursors.add(cursor);
    }
    throw new Error("漫画资料库分页过多，请缩小扫描范围后重试。");
  }

  return {
    async loadWorks(signal?: AbortSignal): Promise<VoiceComicWork[]> {
      const expectedCount = await verifyTestLibrary(signal);
      return readAllWorks(expectedCount, signal);
    },
    async loadLibrary(signal?: AbortSignal): Promise<VoiceComicTestLibrary> {
      const expectedCount = await verifyTestLibrary(signal);
      const [works, scanStatus] = await Promise.all([readAllWorks(expectedCount, signal), readScanStatus(signal)]);
      return { works, scanStatus };
    },
    async getScanStatus(signal?: AbortSignal): Promise<VoiceComicTestScanStatus> {
      await verifyTestLibrary(signal);
      return readScanStatus(signal);
    },
    async startScan(signal?: AbortSignal, confirmEmpty?: string): Promise<{ accepted: boolean; status: VoiceComicTestScanStatus }> {
      await verifyTestLibrary(signal);
      const result = record(await request("/api/admin/scan", signal, "POST", confirmEmpty));
      if (!result || typeof result.accepted !== "boolean") throw new Error(invalidResponse);
      return { accepted: result.accepted, status: parseScanStatus(result.status) };
    },
  };
}
