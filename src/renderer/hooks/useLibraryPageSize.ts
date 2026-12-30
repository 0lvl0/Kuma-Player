import { useSyncExternalStore } from "react";

const changed = "kuma-library-page-size";
const storageKey = "library.pageSize";
export const tauriDefaultPageSize = 40;

export function librarySizes() {
  return [12, 20, 40, 60];
}

export function readPageSize() {
  const fallback = window.dlsitePlayer?.isTauri ? tauriDefaultPageSize : 20;
  try {
    const size = Number(localStorage.getItem(storageKey));
    return librarySizes().includes(size) ? size : fallback;
  } catch {
    return fallback;
  }
}

export function savePageSize(size: string) {
  localStorage.setItem(storageKey, size);
  window.dispatchEvent(new Event(changed));
}

function subscribe(listener: () => void) {
  window.addEventListener(changed, listener);
  return () => window.removeEventListener(changed, listener);
}

export function useLibraryPageSize() {
  return useSyncExternalStore(subscribe, readPageSize);
}
