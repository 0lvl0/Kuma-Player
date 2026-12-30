import type { LibraryWorkSummary } from "../shared/types";
import type { VoiceComicVersion, VoiceComicWork } from "./components/VoiceComicLibraryView";
import { getWorkDisplayCode, getWorkTiming, normalizeWorkMetadata } from "./components/workMetadata";

const rjCodeOnly = /^RJ\d+$/i;

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function catalogTags(metadata: LibraryWorkSummary["metadataJson"]): string[] {
  const tags = new Map<string, string>();
  for (const field of ["genres", "genre", "tags"] as const) {
    const values = metadata?.[field];
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      const label = nonEmptyString(value) ?? (value && typeof value === "object" ? nonEmptyString(value.name) : null);
      if (!label) continue;
      const key = label.toLocaleLowerCase("zh-CN");
      if (!tags.has(key)) tags.set(key, label);
    }
  }
  return [...tags.values()];
}

export function voiceComicDisplayTitle(work: Pick<VoiceComicWork, "title" | "code">): string {
  const title = work.title.trim();
  if (title && !rjCodeOnly.test(title)) return title;
  return rjCodeOnly.test(work.code?.trim() ?? "") || rjCodeOnly.test(title)
    ? "作品名待获取" : "未命名作品";
}

/** 只适配展示数据；作品和版本的真实身份、版本分类均由调用方保留。 */
export function voiceComicWorkFromLibrary(work: LibraryWorkSummary, versions: VoiceComicVersion[]): VoiceComicWork {
  const metadata = work.metadataJson;
  const code = getWorkDisplayCode(work);
  const title = [metadata?.work_name, metadata?.title, work.title]
    .map(nonEmptyString).find((candidate) => candidate !== null && !rjCodeOnly.test(candidate));
  const normalized = normalizeWorkMetadata(work);
  const onlyDuration = versions.length === 1 ? versions[0].durationMs : null;
  return {
    id: work.id,
    title: title ?? voiceComicDisplayTitle({ title: work.title ?? "", code }),
    code,
    circle: normalized.circle ?? nonEmptyString(work.creator),
    coverUrl: work.coverPath,
    durationMs: getWorkTiming(work).durationMs ??
      (onlyDuration !== null && Number.isFinite(onlyDuration) && onlyDuration > 0 ? onlyDuration : null),
    addedAt: nonEmptyString(metadata?.created_at) ?? nonEmptyString(metadata?.updated_at) ?? "",
    tags: catalogTags(metadata),
    versions,
  };
}
