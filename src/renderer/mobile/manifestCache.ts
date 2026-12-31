import type { QueryClient } from "@tanstack/react-query";
import { channels } from "../../main/ipc/channels";
import type { KikoeruTrackResult } from "../../shared/kikoeru";

// Stale data may need a background check. It doesn't have to disappear
// from a still-authorized library just because the listener went elsewhere.
export const manifestRetention = { gcTime: Infinity };

function isDetail(key: readonly unknown[]) {
  if (key[0] === channels.libraryWorkFiles) return !!key[1];
  return key[0] === "kikoeru" && (key[3] === "tracks" || key[3] === "work") && key[4] != null;
}

type Directory = Pick<KikoeruTrackResult, "mediaFiles" | "subtitleFiles">;

function estimateBytes(directory: Directory) {
  let bytes = 0;
  for (const files of [directory.mediaFiles, directory.subtitleFiles]) {
    for (const row of files) {
      // Signed links and long folder names vary considerably in size.
      bytes += 384 + 2 * ((row.path?.length ?? 0) + (row.url?.length ?? 0)
        + (row.relativePath?.length ?? 0) + (row.id?.length ?? 0)
        + ("streamUrl" in row && typeof row.streamUrl === "string" ? row.streamUrl.length : 0));
    }
  }
  return bytes;
}

export function watchManifestCache(client: QueryClient, mobile: boolean) {
  const cache = client.getQueryCache();
  const visits = new WeakMap<object, number>();
  const sizes = new WeakMap<Directory, number>();
  const releaseWhenIdle = new WeakSet<object>();
  let timer: number | undefined;
  let access = 0;
  const trim = (pressure: boolean) => {
    let slots = mobile ? 8 : 16;
    let metadataSlots = slots;
    const smallBudget = mobile ? 2048 : 8192;
    let remaining = smallBudget;
    let bytesLeft = (mobile ? 24 : 64) * 1024 * 1024;
    // One large album may outlive its view without evicting every small one.
    let large = true;
    const unused = cache.findAll({
      predicate: query => isDetail(query.queryKey) && !query.getObserversCount(),
    });
    unused.sort((a, b) => (visits.get(b) ?? 0) - (visits.get(a) ?? 0)
      || b.state.dataUpdatedAt - a.state.dataUpdatedAt);
    for (const query of unused) {
      if (query.state.fetchStatus !== "idle") {
        if (pressure) releaseWhenIdle.add(query);
        continue;
      }
      if (pressure || releaseWhenIdle.has(query) || query.state.isInvalidated || !query.state.data) {
        cache.remove(query);
        continue;
      }
      if (query.queryKey[3] === "work") {
        if (metadataSlots) metadataSlots--;
        else cache.remove(query);
        continue;
      }
      const data = query.state.data as Directory;
      if (!Array.isArray(data.mediaFiles) || !Array.isArray(data.subtitleFiles)) {
        cache.remove(query);
        continue;
      }
      const size = data.mediaFiles.length + data.subtitleFiles.length;
      const oversized = size > smallBudget;
      if (oversized ? !large || size > smallBudget * 4 : !slots || size > remaining) {
        cache.remove(query);
        continue;
      }
      const bytes = sizes.get(data) ?? estimateBytes(data);
      sizes.set(data, bytes);
      if (bytes > bytesLeft) {
        cache.remove(query);
        continue;
      }
      bytesLeft -= bytes;
      if (oversized) large = false;
      else { slots--; remaining -= size; }
    }
  };
  const unsubscribe = cache.subscribe(event => {
    if (event.type === "observerAdded") releaseWhenIdle.delete(event.query);
    if (event.type !== "observerRemoved" && event.type !== "updated") return;
    const query = event.query;
    if (!isDetail(query.queryKey) || query.getObserversCount()) return;
    if (event.type === "observerRemoved" || event.action.type === "success") visits.set(query, ++access);
    // Allow a pending detail render to attach its observer first.
    timer ??= window.setTimeout(() => { timer = undefined; trim(false); }, 300);
  });
  const onSession = (event: Event) => {
    if ((event as CustomEvent).detail === "memory-warning") trim(true);
  };
  window.addEventListener("kuma:audio-session", onSession);
  return () => {
    window.clearTimeout(timer);
    window.removeEventListener("kuma:audio-session", onSession);
    unsubscribe();
  };
}
