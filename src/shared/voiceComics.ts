export const voiceComicEnabledSettingKey = "voiceComic.enabled";
export const voiceComicMetadataKey = "voiceComic.localOnlineMetadata";

export interface LocalComicRoot {
  id: number;
  name: string;
  path: string;
  imported: boolean;
  workCount: number;
}

export interface LocalComicIndex {
  roots: LocalComicRoot[];
  workCount: number;
}

export function isLocalComicId(id: string) {
  return id.startsWith("voice-comic:local:");
}

export interface VoiceComicPublicConfig {
  configured: boolean;
  sourceId: string | null;
  serviceUrl: string;
  hasToken: boolean;
}

export interface VoiceComicConnectionSettings {
  configured: boolean;
  needsSetup: boolean;
  serviceUrl: string;
  otherServiceUrls?: string[];
}

export interface VoiceComicDlsiteTag {
  original: string;
  label: string;
}

export interface VoiceComicRememberWorkInput {
  workId: string;
  mediaId: string;
}

export interface VoiceComicRememberWorkResult {
  lastPlayedAt: string;
}

export interface VoiceComicSetupInput {
  serviceUrl: string;
  token?: string;
  /** Only for a confirmed unreadable profile, with a newly entered credential. */
  recoverUnreadable?: true;
}

export type VoiceComicSetupResult = { connection: VoiceComicConnectionSettings } | { error: string };

export interface VoiceComicScanStatus {
  running: boolean;
  lastStartedAt: string | null;
  lastCompletedAt: string | null;
  lastError: string | null;
  emptyScan?: { id: string; workCount: number };
}

export function voiceComicEmptyScan(value: unknown): Pick<VoiceComicScanStatus, "emptyScan"> {
  if (!value || typeof value !== "object" || !("id" in value) || !("workCount" in value)) return {};
  const { id, workCount } = value;
  return typeof id === "string" && /^[a-f0-9]{32}$/.test(id)
    && typeof workCount === "number" && Number.isSafeInteger(workCount) && workCount > 0
    ? { emptyScan: { id, workCount } } : {};
}

export function voiceComicScanHeaders(confirmEmpty?: string): Record<string, string> {
  if (confirmEmpty === undefined) return {};
  if (!/^[a-f0-9]{32}$/.test(confirmEmpty)) throw new Error("请重新扫描后再确认。");
  return { "X-Kuma-Confirm-Empty": confirmEmpty };
}

export function voiceComicRevisionQuery(value: unknown): string {
  return typeof value === "string" && /^[a-f0-9]{24}$/.test(value) ? `?v=${value}` : "";
}

export interface VoiceComicScanResult {
  accepted: boolean;
  status: VoiceComicScanStatus;
}
