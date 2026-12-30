import type { QueryClient } from "@tanstack/react-query";
import type { KikoeruTrackResult } from "../../shared/kikoeru";

// Playback and the visible detail own their files independently. Bound unused
// remote directories (including quick play) and full work metadata separately.
export const mobileManifestGc = { gcTime: 20_000 };

function isDetail(key: readonly unknown[]) {
  return key[0] === "kikoeru" && (key[3] === "tracks" || key[3] === "work") && key[4] != null;
}

export function watchMobileManifests(client: QueryClient) {
  const cache = client.getQueryCache();
  let timer: number | undefined;
  const trim = (pressure: boolean) => {
    let slots = pressure ? 0 : 8;
    let metadataSlots = slots;
    let remaining = pressure ? 0 : 2048;
    const unused = cache.findAll({
      queryKey: ["kikoeru"],
      predicate: query => isDetail(query.queryKey) && !query.getObserversCount()
        && query.state.fetchStatus === "idle",
    });
    for (const query of unused.sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)) {
      if (query.queryKey[3] === "work") {
        if (metadataSlots) metadataSlots--;
        else cache.remove(query);
        continue;
      }
      const data = query.state.data as KikoeruTrackResult | undefined;
      const size = (data?.mediaFiles?.length ?? 0) + (data?.subtitleFiles?.length ?? 0);
      if (!slots || size > remaining) cache.remove(query);
      else { slots--; remaining -= size; }
    }
  };
  const unsubscribe = cache.subscribe(event => {
    if (timer !== undefined || (event.type !== "observerRemoved" && event.type !== "updated")) return;
    const query = event.query;
    if (!isDetail(query.queryKey) || query.getObserversCount()) return;
    // Allow a pending detail render to attach its observer first.
    timer = window.setTimeout(() => { timer = undefined; trim(false); }, 300);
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
