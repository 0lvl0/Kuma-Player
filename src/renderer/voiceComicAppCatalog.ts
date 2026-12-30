import type { LibraryWorkSummary } from "../shared/types";
import type { VoiceComicVersion, VoiceComicWork } from "./components/VoiceComicLibraryView";
import { voiceComicWorkFromLibrary } from "./voiceComicCatalog";

export function isVoiceComicWork(work: Pick<LibraryWorkSummary, "id">): boolean {
  return work.id.startsWith("voice-comic:");
}

function indexedValue(value: unknown, id: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, id)
    ? (value as Record<string, unknown>)[id] : undefined;
}

function duration(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Resource URLs and scoped identities are supplied by the desktop connector. */
export function mapServerWorks(works: LibraryWorkSummary[]): {
  libraryWorks: LibraryWorkSummary[];
  displayWorks: VoiceComicWork[];
} {
  const libraryWorks: LibraryWorkSummary[] = [];
  const displayWorks: VoiceComicWork[] = [];
  const ids = new Set<string>();
  for (const work of works) {
    if (!isVoiceComicWork(work) || ids.has(work.id)) throw new Error("音声漫画作品身份无效，请重新连接漫画资料库。");
    ids.add(work.id);
    const fileIds = new Set<string>();
    const versions: VoiceComicVersion[] = [];
    for (const file of work.mediaFiles) {
      if (file.type !== "video") continue;
      if (!file.id || fileIds.has(file.id)) throw new Error("音声漫画视频版本身份无效，请刷新资料库。");
      fileIds.add(file.id);
      versions.push({
        id: file.id,
        title: file.relativePath || "视频版本",
        format: /\.([a-z0-9]+)$/i.exec(file.relativePath)?.[1].toUpperCase() ?? "视频",
        edition: indexedValue(work.metadataJson?.voiceComicEditions, file.id) === "translated" ? "translated" : "original",
        durationMs: duration(indexedValue(work.metadataJson?.voiceComicDurationsMs, file.id)) ?? duration(file.durationMs),
        mediaUrl: file.url,
      });
    }
    const display = voiceComicWorkFromLibrary(work, versions);
    displayWorks.push(display);
    libraryWorks.push(display.title === work.title ? work : { ...work, title: display.title });
  }
  return { libraryWorks, displayWorks };
}
