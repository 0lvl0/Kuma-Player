import type { QueueEdit } from "../shared/nativeAudio";
import type { PlayableMediaItem } from "./hooks/usePlaybackSession";

// An adjacent UI edit can be forwarded without comparing every row. A token
// (not a parent array) avoids retaining the previous versions of the queue.
type Items = PlayableMediaItem[];
const ids = new WeakMap<Items, object>();
const edits = new WeakMap<Items, { from: object; edit: QueueEdit }>();

export function noteQueueEdit(before: Items, after: Items, edit: QueueEdit) {
  let from = ids.get(before);
  if (!from) {
    from = {};
    ids.set(before, from);
  }
  edits.set(after, { from, edit });
}

export function adjacentEdit(before: Items, after: Items) {
  const change = edits.get(after);
  return change && change.from === ids.get(before) ? change.edit : undefined;
}
