import { type Dispatch, type SetStateAction, useEffect } from "react";
import type { VoiceComicDlsiteTag } from "../../shared/voiceComics";
import { voiceComicDisplayTitle } from "../voiceComicCatalog";
import type { VoiceComicLibraryViewProps, VoiceComicVersion, VoiceComicWork } from "./VoiceComicLibraryView";

type OfficialTags = Map<string, VoiceComicDlsiteTag[]>;
export const editionLabels: Record<VoiceComicVersion["edition"], string> = {
  translated: "汉化版",
  original: "日文原版",
};

export const tagKey = (tag: string) => tag.trim().toLocaleLowerCase("zh-CN");
export const productCode = (work: VoiceComicWork | undefined) => work?.code?.trim().toUpperCase() ?? null;

export function versionFileLabels(versions: VoiceComicVersion[]): string[] {
  let shared = "";
  for (const folder of versions[0]?.title.match(/[^\\/]*[\\/]/g) ?? []) {
    const next = shared + folder;
    if (!versions.every(({ title }) => title.startsWith(next))) break;
    shared = next;
  }
  const names = versions.map(({ title, format }) => {
    const file = title.slice(shared.length);
    const suffix = "." + format.toUpperCase();
    return file.length > suffix.length && file.toUpperCase().endsWith(suffix)
      ? file.slice(0, -suffix.length) : file;
  });
  // Some libraries repeat the entire file name as the last directory.
  // Keep different chapter paths distinct, and leave the actual titles intact.
  const originals = new Set(names);
  return names.map(name => {
    const parts = name.split(/[\\/]/);
    const stem = parts.at(-1);
    if (!stem || stem !== parts.at(-2)) return name;
    const shorter = name.slice(0, -stem.length - 1);
    return originals.has(shorter) ? name : shorter;
  });
}

export function pageLayout(path: string) {
  const marker = path.match(/(?:^|[\s_./\\-])(2up|1up|双页|单页)(?=$|[\s_./\\-])/i)?.[1];
  if (!marker) return null;
  return /^(2up|双页)$/i.test(marker) ? "双页" : "单页";
}

export function formatDuration(milliseconds: number | null): string | null {
  if (milliseconds === null || !Number.isFinite(milliseconds) || milliseconds <= 0) return null;
  const seconds = Math.floor(milliseconds / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`
    : `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

export function withComicTags(work: VoiceComicWork, officialTags: OfficialTags) {
  const title = voiceComicDisplayTitle(work);
  const official = officialTags.get(productCode(work) ?? "");
  if (!official?.length) return title === work.title ? work : { ...work, title };
  const tags = new Map(work.tags.map((tag) => [tagKey(tag), tag]));
  for (const tag of official) if (!tags.has(tagKey(tag.original))) tags.set(tagKey(tag.original), tag.original);
  return { ...work, title, tags: [...tags.values()] };
}

export function useOfficialComicTags(
  selectedCode: string | null, onLoadDlsiteTags: VoiceComicLibraryViewProps["onLoadDlsiteTags"],
  setOfficialTags: Dispatch<SetStateAction<OfficialTags>>,
) {
  useEffect(() => {
    if (!selectedCode || !onLoadDlsiteTags) return;
    let cancelled = false;
    void onLoadDlsiteTags(selectedCode).then((tags) => {
      if (cancelled || !Array.isArray(tags)) return;
      const valid = tags.flatMap((tag) => {
        const original = typeof tag?.original === "string" ? tag.original.trim() : "";
        const label = typeof tag?.label === "string" ? tag.label.trim() : "";
        return original && label ? [{ original, label }] : [];
      });
      if (valid.length) setOfficialTags(current => {
        const saved = current.get(selectedCode);
        if (saved?.length === valid.length && saved.every((tag, i) =>
          tag.original === valid[i].original && tag.label === valid[i].label)) return current;
        return new Map(current).set(selectedCode, valid);
      });
    }).catch(() => { /* Keep the catalog's original tags if DLsite is unavailable. */ });
    return () => { cancelled = true; };
  }, [selectedCode, onLoadDlsiteTags, setOfficialTags]);
}
