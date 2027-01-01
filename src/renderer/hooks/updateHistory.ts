import type { UpdateChannel, UpdateRelease } from "../../shared/rendererApi";
import { readPreference, rememberPreference } from "../uiPreferences";

// Only a presentation hint. Never persist an access code, URL, signature or an
// installable release here. Native checks supply all actionable information.
export type LastUpdate = { at: number; release: UpdateRelease | null; retained: boolean };

const storageKey = (channel: UpdateChannel) => "updates.lastResult." + channel;
export function lastUpdate(channel: UpdateChannel, owner: string): LastUpdate | undefined {
  try {
    const item = JSON.parse(readPreference(storageKey(channel)) ?? "null");
    if (!owner || item?.owner !== owner || !Number.isSafeInteger(item.at) || item.at <= 0 || item.at > Date.now()) return;
    const release = item.release;
    if (release === null) return { at: item.at, release: null, retained: false };
    if (typeof release?.version !== "string" || !/^\d+\.\d+\.\d+$/.test(release.version)
      || !Number.isSafeInteger(release.build) || release.build < 1 || typeof release.notes !== "string") return;
    return { at: item.at, retained: item.retained === true,
      release: { version: release.version, build: release.build, notes: release.notes } };
  } catch { return; }
}

export function rememberUpdate(channel: UpdateChannel, owner: string, { at, release, retained }: LastUpdate) {
  if (!owner) return;
  const summary = release && { version: release.version, build: release.build, notes: release.notes };
  rememberPreference(storageKey(channel), JSON.stringify({ owner, at, release: summary, retained }));
}
