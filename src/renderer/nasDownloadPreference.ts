const key = "nasDownload.enabled";

/** No preference yet: keep existing connections usable after an upgrade. */
export function readNasDownloadPreference(): boolean | null {
  try {
    const saved = localStorage.getItem(key);
    return saved === null ? null : saved === "true";
  } catch {
    return false;
  }
}

export function saveNasDownloadPreference(enabled: boolean) {
  localStorage.setItem(key, String(enabled));
}
