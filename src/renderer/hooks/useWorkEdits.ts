import { useCallback, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import { api } from "../api/client";
import type { WorkSummary } from "../components/types";

export type WorkEdit = { stableId: string } & ({ title: string } | { creator: string });
export type EditField = "title" | "creator";
export type WorkDrafts = Partial<Record<EditField, { value: string; error?: string }>>;

// Older libraries used one combined override. Read it before setting the
// creator flag, whose presence distinguishes the newer per-field format.
export function keepsLocalTitle(metadata: WorkSummary["metadataJson"]) {
  return metadata?.localTitleOverride === true
    || (metadata?.localMetadataOverride === true && metadata.localCreatorOverride === undefined);
}

// Only change the edited fields. The directory, progress and other metadata
// may have changed while the write was in flight.
export function applyWorkEdit(work: WorkSummary, edit: WorkEdit): WorkSummary {
  if (work.id !== edit.stableId) return work;
  const metadataJson = {
    ...work.metadataJson, localMetadataOverride: true,
    ...("title" in edit || keepsLocalTitle(work.metadataJson) ? { localTitleOverride: true } : {}),
  };
  return "title" in edit
    ? { ...work, title: edit.title, metadataJson }
    : { ...work, creator: edit.creator, metadataJson: { ...metadataJson, localCreatorOverride: !!edit.creator } };
}

// Keep unsaved edits above the detail page so leaving it never loses a
// failed draft or starts a second writer for the same field.
export function useWorkEdits(commit: (edit: WorkEdit) => void) {
  const [drafts, setDrafts] = useState(new Map<string, WorkDrafts>());
  const writing = useRef(new Map<string, WorkEdit>());
  const setDraft = useCallback((id: string, field: EditField, draft?: WorkDrafts[EditField]) => {
    setDrafts(current => {
      const next = new Map(current);
      const work = { ...current.get(id), [field]: draft };
      if (work.title || work.creator) next.set(id, work);
      else next.delete(id);
      return next;
    });
  }, []);

  const save = useCallback(async (edit: WorkEdit) => {
    const id = edit.stableId;
    const field = "title" in edit ? "title" : "creator";
    const value = "title" in edit ? edit.title : edit.creator;
    const key = field + ":" + id;
    const queue = writing.current;
    const busy = queue.has(key);
    queue.set(key, edit);
    setDraft(id, field, { value });
    if (busy) return;

    // Keep only the latest queued choice. A late failure must not replace
    // a newer draft, but a confirmed write remains the fallback if it fails.
    while (queue.has(key)) {
      const current = queue.get(key)!;
      try {
        await api.invoke(channels.libraryUpdateWork, current);
      } catch (error) {
        if (queue.get(key) !== current) continue;
        queue.delete(key);
        const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
        setDraft(id, field, {
          value: "title" in current ? current.title : current.creator,
          error: message || "请稍后重试。",
        });
        return;
      }
      commit(current);
      if (queue.get(key) !== current) continue;
      queue.delete(key);
      setDraft(id, field);
    }
  }, [commit, setDraft]);

  return { drafts, save, discard: setDraft };
}
