import { useEffect, useEffectEvent, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import type { WorkSummary } from "../components/types";
import { readPreference, rememberPreference } from "../uiPreferences";

const storageKey = "library.removedRecent.v1";
const saveError = "未能保存最近播放的更改，请重试。";

function readRemoved() {
  try {
    const ids: unknown = JSON.parse(readPreference(storageKey) ?? "[]");
    if (Array.isArray(ids)) return new Set<string>(ids.filter(id => typeof id === "string"));
  } catch { /* A damaged preference must not block the library. */ }
  return new Set<string>();
}

export function useRecentPlayback(works: WorkSummary[], active: boolean, playingId: string | undefined,
  entry: string | null, reportError: Dispatch<SetStateAction<string | null>>) {
  const [removed, setRemoved] = useState(readRemoved);
  const [editing, setEditing] = useState(false);
  const visible = useMemo(() => active && removed.size ? works.filter(work => !removed.has(work.id)) : works,
    [active, works, removed]);

  function save(next: Set<string>) {
    if (!rememberPreference(storageKey, JSON.stringify([...next]))) {
      reportError(saveError);
      return false;
    }
    setRemoved(next);
    reportError(current => current === saveError ? null : current);
    return true;
  }

  // Checkpoints also advance lastPlayedAt. Restore a removed card only on
  // a new play or resume, never when saving progress or editing the list.
  const onPlay = useEffectEvent((id: string) => {
    if (!removed.has(id)) return;
    const next = new Set(removed);
    next.delete(id);
    save(next);
  });
  useEffect(() => {
    if (playingId) onPlay(playingId);
  }, [playingId, entry]);

  useEffect(() => {
    if (!active || !visible.length) setEditing(false);
  }, [active, visible.length]);

  function remove(ids: ReadonlySet<string>) {
    if (ids.size && save(new Set([...removed, ...ids]))) setEditing(false);
  }

  return { works: visible, manager: active && visible.length ? { editing, setEditing, remove } : undefined };
}

export type RecentManager = NonNullable<ReturnType<typeof useRecentPlayback>["manager"]>;
