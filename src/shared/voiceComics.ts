export const voiceComicEnabledSettingKey = "voiceComic.enabled";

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
}

export type VoiceComicSetupResult = { connection: VoiceComicConnectionSettings } | { error: string };

export interface VoiceComicScanStatus {
  running: boolean;
  lastStartedAt: string | null;
  lastCompletedAt: string | null;
  lastError: string | null;
}

export interface VoiceComicScanResult {
  accepted: boolean;
  status: VoiceComicScanStatus;
}
