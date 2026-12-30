import type { WorkSummary } from "./types";

export interface NormalizedWorkMetadata {
  circle: string | null;
  voiceActors: string[];
  genres: string[];
}

export function normalizeWorkMetadata(work: WorkSummary): NormalizedWorkMetadata {
  const metadata = work.metadataJson;
  // Older edits only recorded localMetadataOverride. A local scan never
  // infers the creator, so an existing non-empty author can still be shown.
  const useLocalCreator = work.sourceType !== "kikoeru" && (metadata?.localCreatorOverride === true
    || (metadata?.localCreatorOverride === undefined && metadata?.localMetadataOverride === true));
  return {
    circle: (useLocalCreator && work.creator?.trim()) || firstString(metadata, ["circle", "maker", "brand"]) || null,
    voiceActors: getWorkVoiceActors(work),
    genres: firstStringArray(metadata, ["genres", "genre", "tags"]),
  };
}

export function getWorkVoiceActors(work: WorkSummary): string[] {
  const { voiceActors, voiceactors, vas } = work.metadataJson ?? {};
  const actors = [voiceActors, voiceactors, vas].find(Array.isArray) ?? [];
  return actors.flatMap(actor => {
    const name = typeof actor === "string" ? actor : actor?.name;
    return typeof name === "string" && name.trim() ? [name.trim()] : [];
  });
}

export function isWorkMetadataPending(work: WorkSummary): boolean {
  return work.sourceType !== "kikoeru" && Boolean(work.rjCode?.trim()) && work.metadataJson === null;
}

export function getWorkDisplayCode(work: WorkSummary): string | null {
  const metadata = work.metadataJson ?? {};
  const candidates = [work.rjCode, work.externalId, metadata.rjCode, metadata.rj_code, metadata.product_id, metadata.source_id];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && /^(?:RJ|BJ|VJ)\d{6,8}$/i.test(candidate.trim())) {
      return candidate.trim().toUpperCase();
    }
  }

  const fallback = work.rjCode?.trim() || work.externalId?.trim() || null;
  const sourceType = typeof metadata.source_type === "string" ? metadata.source_type.trim().toUpperCase() : "";
  const sourceId = metadata.source_id ?? metadata.product_id;
  const rawId = work.externalId ?? metadata.kikoeruWorkId ?? metadata.id;
  const digits = typeof rawId === "string" || typeof rawId === "number" ? String(rawId).trim() : "";
  // Legacy Kikoeru uses the numeric DLsite ID (without RJ or leading zeroes).
  // Apply its 6/8 digit display convention without changing persisted/request IDs.
  if (work.sourceType === "kikoeru" && (!sourceType || sourceType === "RJ")
    && !sourceId && /^\d{1,8}$/.test(digits) && Number(digits) > 0) {
    const id = Number(digits);
    return `RJ${String(id).padStart(id >= 1_000_000 ? 8 : 6, "0")}`;
  }
  return fallback;
}

export function getDlsiteProductPage(code: string | null, shop: "home" | "maniax" = "home"): string | null {
  const normalized = code?.trim().toUpperCase() ?? "";
  const acceptedCode = shop === "home" ? /^RJ\d{6,8}$/ : /^(?:RJ|BJ|VJ)\d{6,9}$/;
  return acceptedCode.test(normalized) ? `https://www.dlsite.com/${shop}/work/=/product_id/${normalized}.html` : null;
}

export function getWorkTiming(work: WorkSummary): { releaseDate: string | null; durationMs: number | null } {
  const metadata = work.metadataJson ?? {};
  const memo = metadata.memo && typeof metadata.memo === "object" && !Array.isArray(metadata.memo)
    ? metadata.memo as Record<string, unknown> : null;
  const durationMs = firstPositiveNumber(metadata.totalDurationMs, metadata.durationMs);
  const durationSeconds = firstPositiveNumber(memo?.totalDuration, memo?.duration, metadata.durationSeconds);
  const legacyDuration = firstPositiveNumber(metadata.duration);
  return {
    releaseDate: formatReleaseDate(metadata.release),
    durationMs: durationMs ?? (durationSeconds !== null ? durationSeconds * 1000
      : legacyDuration !== null ? (legacyDuration > 24 * 60 * 60 * 10 ? legacyDuration : legacyDuration * 1000) : null),
  };
}

export function formatWorkDuration(durationMs: number | null, compact = false): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs <= 0) return compact ? "--:--" : "未知";
  const totalSeconds = Math.round(durationMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (compact && hours === 0) return `${minutes}:${String(seconds).padStart(2, "0")}`;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatReleaseDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Preserve the source calendar date instead of shifting it to the local timezone.
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[T\s])/.exec(value.trim());
  if (!match) return null;
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year)
    || date.getUTCMonth() !== Number(month) - 1
    || date.getUTCDate() !== Number(day)) return null;
  return `${year}-${month!.padStart(2, "0")}-${day!.padStart(2, "0")}`;
}

function firstPositiveNumber(...values: unknown[]): number | null {
  for (const value of values) {
    const number = typeof value === "number" ? value
      : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
    if (Number.isFinite(number) && number > 0) return number;
  }
  return null;
}

function firstString(metadata: Record<string, unknown> | null, keys: string[]): string | null {
  if (!metadata) return null;

  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }

  return null;
}

function firstStringArray(metadata: Record<string, unknown> | null, keys: string[]): string[] {
  if (!metadata) return [];

  for (const key of keys) {
    const value = metadata[key];
    if (Array.isArray(value)) {
      return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    }
  }

  return [];
}
