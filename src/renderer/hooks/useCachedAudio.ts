import { useEffect, useMemo, useState, type RefObject } from "react";
import { channels } from "../../main/ipc/channels";
import { MEDIA_CACHE_AUDIO_STATUS_BATCH_SIZE as batchSize, mediaPlaybackUrl } from "../../shared/mediaCache";
import type { LibraryMediaItem } from "../../shared/types";
import { api } from "../api/client";
import { watchPageVisibility } from "./watchPageVisibility";

const empty: ReadonlySet<LibraryMediaItem> = new Set();

export function useCachedAudio(workId: string, mediaFiles: LibraryMediaItem[], pane?: RefObject<HTMLElement | null>): ReadonlySet<LibraryMediaItem> {
  const supported = window.dlsitePlayer?.supportsMediaCache === true;
  const files = useMemo(() => {
    if (!supported || (window.dlsitePlayer?.isTauri && workId.startsWith("local:"))) return [];
    return mediaFiles.filter(file => file.type === "audio" && /^https?:\/\//i.test(mediaPlaybackUrl(file) ?? ""));
  }, [mediaFiles, supported, workId]);
  const [status, setStatus] = useState<{ files: LibraryMediaItem[]; cached: ReadonlySet<LibraryMediaItem> }>();

  useEffect(() => {
    if (!files.length) { setStatus(undefined); return; }
    let active = true;
    let dirty = true;
    let running = false;
    const visibility = watchPageVisibility(pane?.current ?? null, () => void refresh());

    // Bound outstanding IPC and temporary URL arrays, even for huge albums.
    // While hidden or during a burst of completions only one rerun is needed.
    async function refresh() {
      if (!active || running || !dirty || visibility.hidden()) return;
      running = true;
      dirty = false;
      const cached = new Set<LibraryMediaItem>();
      let offset = 0;
      const worker = async () => {
        while (active && offset < files.length && !visibility.hidden()) {
          const start = offset;
          offset += batchSize;
          const tracks = files.slice(start, offset).map(file => ({
            url: mediaPlaybackUrl(file)!, sizeBytes: file.sizeBytes,
          }));
          const indices = await api.invoke<number[]>(channels.mediaCacheAudioStatus, { workId, tracks });
          for (const index of indices) {
            if (Number.isInteger(index) && index >= 0 && index < tracks.length) cached.add(files[start + index]);
          }
        }
      };
      const jobs = [worker()];
      if (offset < files.length) jobs.push(worker());
      const results = await Promise.allSettled(jobs);
      running = false;
      if (!active) return;
      if (visibility.hidden()) {
        dirty = true;
        return;
      }
      if (dirty) { void refresh(); return; }
      const complete = results.every(job => job.status === "fulfilled");
      setStatus(previous => {
        if (previous?.files === files && (!complete || (previous.cached.size === cached.size &&
          [...cached].every(file => previous.cached.has(file))))) return previous;
        // An empty check is already represented by the initial state. Avoid
        // holding a second list of files and redrawing every uncached row.
        return complete && cached.size ? { files, cached } : undefined;
      });
    }

    const unsubscribe = api.on(channels.mediaCacheCompletenessChanged, () => {
      dirty = true;
      void refresh();
    });
    void refresh();
    return () => { active = false; visibility.dispose(); unsubscribe(); };
  }, [files, workId, pane]);

  return status?.files === files ? status.cached : empty;
}
