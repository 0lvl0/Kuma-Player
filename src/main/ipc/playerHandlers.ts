import type { PlaybackRepository, SavePlaybackStateInput } from "../db/repositories/playbackRepository.js";
import type { LibraryRootsRepository } from "../db/repositories/libraryRootsRepository.js";
import type { WorksRepository } from "../db/repositories/worksRepository.js";
import { isAllowedKikoeruResourceUrl } from "../../shared/kikoeruProvider.js";
import type {
  LibraryMediaItem,
  LibraryRootSummary,
  LibrarySubtitleItem,
  LibraryWorkSummary,
  RememberKikoeruWorkPayload,
} from "../../shared/types.js";

interface CreatePlayerHandlersOptions {
  repository: Pick<PlaybackRepository, "get" | "save">;
  worksRepository?: Pick<
    WorksRepository,
    "rememberKikoeruWork" | "updateMediaFileDuration" | "updateLastPlayedAt"
  > & Partial<Pick<WorksRepository, "resolveKikoeruPlaybackPath" | "getPlaybackProgressMap">>;
  rootsRepository?: Pick<LibraryRootsRepository, "getById">;
}

export function createPlayerHandlers({ repository, worksRepository, rootsRepository }: CreatePlayerHandlersOptions) {
  return {
    getPlaybackState: (filePath: string) => repository.get(filePath),
    savePlaybackState: (payload: SavePlaybackStateInput) => {
      let filePath = payload.filePath;
      if (typeof payload.workId === "string" && payload.workId.startsWith("kikoeru:")) {
        if (typeof payload.relativePath !== "string" || !payload.relativePath) return { ok: false };
        const currentPath = worksRepository?.resolveKikoeruPlaybackPath?.(payload.workId, payload.relativePath);
        if (!currentPath) return { ok: false };
        // A route change can finish before the old player publishes its final position.
        filePath = currentPath;
      }
      repository.save({ filePath, positionMs: payload.positionMs, durationMs: payload.durationMs });
      if (payload.durationMs && payload.durationMs > 0) {
        worksRepository?.updateMediaFileDuration(filePath, payload.durationMs);
      }
      if (payload.positionMs > 0) {
        worksRepository?.updateLastPlayedAt(filePath);
      }
      if (typeof payload.workId === "string" && payload.workId.startsWith("kikoeru:") && worksRepository?.getPlaybackProgressMap) {
        const progress = worksRepository.getPlaybackProgressMap(payload.workId).get(payload.workId) ?? 0;
        return { ok: true, progress };
      }
      return { ok: true };
    },
    rememberKikoeruWork: (payload: unknown) => {
      if (!worksRepository || !rootsRepository) {
        throw new Error("Kikoeru 播放记录服务尚未就绪。");
      }
      const normalized = normalizeRememberKikoeruWorkPayload(payload, rootsRepository);
      const lastPlayedAt = worksRepository.rememberKikoeruWork(normalized.work, normalized.rootId);
      return { ok: true, lastPlayedAt };
    },
  };
}

export function normalizeRememberKikoeruWorkPayload(
  payload: unknown,
  rootsRepository: Pick<LibraryRootsRepository, "getById">,
): RememberKikoeruWorkPayload {
  if (!isRecord(payload)) {
    throw new Error("Kikoeru 播放记录参数无效。");
  }

  const rootId = readPositiveInteger(payload.rootId, "rootId");
  const root = rootsRepository.getById(rootId);
  if (!root || root.status === "removed") {
    throw new Error("Kikoeru 来源不存在或已被移除。");
  }
  if (root.type !== "kikoeru") {
    throw new Error("指定的资料来源不是 Kikoeru。");
  }

  return {
    rootId,
    work: normalizeKikoeruWork(payload.work, root),
  };
}

function normalizeKikoeruWork(value: unknown, root: LibraryRootSummary): LibraryWorkSummary {
  if (!isRecord(value) || value.sourceType !== "kikoeru") {
    throw new Error("只能记录 Kikoeru 作品。");
  }

  const expectedWorkPrefix = `kikoeru:${encodeURIComponent(`root-${root.id}`)}:`;
  const id = readRequiredString(value.id, "work.id", 1_024);
  if (!id.startsWith(expectedWorkPrefix) || id.length === expectedWorkPrefix.length) {
    throw new Error("Kikoeru 作品不属于指定的资料来源。");
  }
  if (value.workKind !== "folder") {
    throw new Error("Kikoeru 作品类型无效。");
  }

  const metadataJson = readMetadata(value.metadataJson);
  if (metadataJson?.provider !== "kikoeru") {
    throw new Error("Kikoeru 作品元数据无效。");
  }

  const mediaFiles = readMediaFiles(value.mediaFiles, root);
  if (!mediaFiles.some((file) => file.type === "audio" || file.type === "video")) {
    throw new Error("Kikoeru 作品尚未加载可播放媒体。");
  }
  const subtitleFiles = readSubtitleFiles(value.subtitleFiles, root);
  const rootPaths = readRootPaths(value.rootPaths, root);

  return {
    id,
    sourceType: "kikoeru",
    externalId: readNullableString(value.externalId, "work.externalId", 512),
    rjCode: readNullableString(value.rjCode, "work.rjCode", 32),
    workKind: "folder",
    language: readRequiredString(value.language, "work.language", 64),
    creator: readNullableString(value.creator, "work.creator", 1_000),
    title: readNullableString(value.title, "work.title", 4_000),
    coverPath: value.coverPath === null
      ? null
      : validateResourceUrl(readRequiredString(value.coverPath, "work.coverPath", 16_384), root, "work.coverPath"),
    rootPaths,
    audioCount: mediaFiles.filter((file) => file.type === "audio").length,
    imageCount: mediaFiles.filter((file) => file.type === "image").length,
    videoCount: mediaFiles.filter((file) => file.type === "video").length,
    hasSubtitles: subtitleFiles.length > 0,
    progress: readProgress(value.progress),
    lastPlayedAt: null,
    mediaFiles,
    subtitleFiles,
    metadataJson,
  };
}

function readMediaFiles(value: unknown, root: LibraryRootSummary): LibraryMediaItem[] {
  if (!Array.isArray(value) || value.length > 50_000) {
    throw new Error("Kikoeru 媒体列表无效。");
  }

  return value.map((item, index) => {
    if (!isRecord(item) || (item.type !== "audio" && item.type !== "video" && item.type !== "image")) {
      throw new Error(`Kikoeru 媒体项 ${index + 1} 类型无效。`);
    }
    const id = readOptionalScopedResourceId(item.id, root.id, "media", `mediaFiles[${index}].id`);
    const path = validateResourceUrl(
      readRequiredString(item.path, `mediaFiles[${index}].path`, 16_384),
      root,
      `mediaFiles[${index}].path`,
    );
    const url = validateResourceUrl(
      readRequiredString(item.url, `mediaFiles[${index}].url`, 16_384),
      root,
      `mediaFiles[${index}].url`,
    );
    const streamUrl = item.streamUrl == null
      ? null
      : validateResourceUrl(
          readRequiredString(item.streamUrl, `mediaFiles[${index}].streamUrl`, 16_384),
          root,
          `mediaFiles[${index}].streamUrl`,
        );

    return {
      ...(id ? { id } : {}),
      type: item.type,
      path,
      relativePath: readRequiredString(item.relativePath, `mediaFiles[${index}].relativePath`, 8_192),
      url,
      streamUrl,
      durationMs: readOptionalNonNegativeNumber(item.durationMs, `mediaFiles[${index}].durationMs`),
      sizeBytes: readOptionalNonNegativeNumber(item.sizeBytes, `mediaFiles[${index}].sizeBytes`) ?? undefined,
      matchedSubtitle: null,
    };
  });
}

function readSubtitleFiles(value: unknown, root: LibraryRootSummary): LibrarySubtitleItem[] {
  if (!Array.isArray(value) || value.length > 50_000) {
    throw new Error("Kikoeru 字幕列表无效。");
  }

  return value.map((item, index) => {
    if (!isRecord(item)) {
      throw new Error(`Kikoeru 字幕项 ${index + 1} 无效。`);
    }
    const id = readOptionalScopedResourceId(item.id, root.id, "subtitle", `subtitleFiles[${index}].id`);
    return {
      ...(id ? { id } : {}),
      path: validateResourceUrl(
        readRequiredString(item.path, `subtitleFiles[${index}].path`, 16_384),
        root,
        `subtitleFiles[${index}].path`,
      ),
      relativePath: readRequiredString(item.relativePath, `subtitleFiles[${index}].relativePath`, 8_192),
      url: validateResourceUrl(
        readRequiredString(item.url, `subtitleFiles[${index}].url`, 16_384),
        root,
        `subtitleFiles[${index}].url`,
      ),
    };
  });
}

function readOptionalScopedResourceId(
  value: unknown,
  rootId: number,
  kind: "media" | "subtitle",
  label: string,
): string | undefined {
  if (value === undefined) return undefined;
  const id = readRequiredString(value, label, 1_024);
  const prefix = `kikoeru:${encodeURIComponent(`root-${rootId}`)}:${kind}:`;
  if (!id.startsWith(prefix) || id.length === prefix.length) {
    throw new Error(`${label} 不属于指定的 Kikoeru 来源。`);
  }
  return id;
}

function readRootPaths(value: unknown, root: LibraryRootSummary): string[] {
  if (value === undefined) return [root.path];
  if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== "string") {
    throw new Error("Kikoeru 作品根路径无效。");
  }

  if (normalizeRootUrl(value[0]) !== normalizeRootUrl(root.path)) {
    throw new Error("Kikoeru 作品根路径与指定来源不匹配。");
  }
  return [root.path];
}

function validateResourceUrl(value: string, root: LibraryRootSummary, label: string): string {
  try {
    new URL(value);
    new URL(root.path);
  } catch {
    throw new Error(`${label} 不是有效的 URL。`);
  }
  if (!isAllowedKikoeruResourceUrl(root.path, value)) {
    throw new Error(`${label} 不属于指定的 Kikoeru 来源。`);
  }
  return value;
}

function normalizeRootUrl(value: string): string {
  try {
    return new URL(value).toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

function readMetadata(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  try {
    JSON.stringify(value);
  } catch {
    throw new Error("Kikoeru 作品元数据不可序列化。");
  }
  return value;
}

function readProgress(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error("Kikoeru 作品播放进度无效。");
  }
  return value;
}

function readPositiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} 必须是正整数。`);
  }
  return value;
}

function readRequiredString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim() || value.length > maxLength) {
    throw new Error(`${label} 无效。`);
  }
  return value;
}

function readNullableString(value: unknown, label: string, maxLength: number): string | null {
  if (value === null) return null;
  return readRequiredString(value, label, maxLength);
}

function readOptionalNonNegativeNumber(value: unknown, label: string): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} 必须是非负数。`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
