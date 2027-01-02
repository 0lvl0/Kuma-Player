import { CheckCircle } from "@phosphor-icons/react";
import { createContext, useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { isOfflineWorkId, type OfflineMatch, type OfflineStore } from "../../shared/offline";
import "./offline-card-badge.css";

type Entry = { cached: boolean; listeners: Set<() => void> };

// Only mounted cards participate. Keep a single request in flight while the
// virtual grid scrolls, and drop queued cards as soon as they leave the grid.
function cardLookup(matches: NonNullable<OfflineStore["matches"]>) {
  const mounted = new Map<string, Entry>();
  const pending = new Map<string, Entry>();
  let busy = false;
  async function flush() {
    while (pending.size) {
      const batch = new Map<string, Entry>();
      for (const [id, entry] of pending) {
        pending.delete(id);
        batch.set(id, entry);
        if (batch.size === 256) break;
      }
      let rows: OfflineMatch[];
      try {
        rows = await matches([...batch.keys()]);
      } catch {
        // A failed lookup leaves this batch unmarked until refresh or remount.
        continue;
      }
      for (const { workId, id, fileCount } of rows) {
        const entry = batch.get(workId);
        if (!entry || mounted.get(workId) !== entry || !isOfflineWorkId(id) || fileCount <= 0) continue;
        entry.cached = true;
        entry.listeners.forEach(notify => notify());
      }
    }
    busy = false;
  }
  return {
    cached: (id: string) => mounted.get(id)?.cached === true,
    subscribe(id: string, notify: () => void) {
      let entry = mounted.get(id);
      if (!entry) {
        entry = { cached: false, listeners: new Set() };
        mounted.set(id, entry);
        pending.set(id, entry);
        if (!busy) {
          busy = true;
          window.setTimeout(flush, 24);
        }
      }
      entry.listeners.add(notify);
      return () => {
        entry.listeners.delete(notify);
        if (!entry.listeners.size) {
          mounted.delete(id);
          pending.delete(id);
        }
      };
    },
  };
}

const OfflineCards = createContext<ReturnType<typeof cardLookup> | null>(null);

export function OfflineCardProvider({ scope, children }: { scope: string; children: ReactNode }) {
  const matches = window.dlsitePlayer?.offline?.matches;
  // A source, account or cache revision gets a fresh lookup. Late replies
  // cannot populate a different account's cards, even if its IDs are reused.
  const lookup = useMemo(() => matches ? cardLookup(matches) : null, [scope, matches]);
  return <OfflineCards.Provider value={lookup}>{children}</OfflineCards.Provider>;
}

export function useOfflineCard(workId: string) {
  const lookup = useContext(OfflineCards);
  const subscribe = useCallback((notify: () => void) => {
    if (!lookup || !workId.startsWith("kikoeru:root-")) return () => {};
    return lookup.subscribe(workId, notify);
  }, [lookup, workId]);
  return useSyncExternalStore(subscribe, () => lookup?.cached(workId) ?? false);
}

export function OfflineCardBadge() {
  return <span className="offline-card-badge" aria-hidden="true">
    <CheckCircle size="1.1em" weight="fill" />有缓存
  </span>;
}
